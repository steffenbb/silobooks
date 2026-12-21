import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.DATA_DIR = (await import('node:fs')).mkdtempSync('/tmp/bhe-');
const { db } = await import('../src/db.ts');
const { updateDerived, collapseVersions, resetRelated } = await import('../src/works.ts');
const { browse, versionsOf, search, indexBook, getBook } = await import('../src/catalog.ts');
const { storeEbook, splitTitle, languageName, seriesFromDetail, resetAudioIndex, ebookId, isEbookId, rematchEbooks, applyDetail } = await import('../src/ebooks.ts');
const { sameAuthor } = await import('../src/works.ts');

function audio(id: string, title: string, author: string, series: string | null = null, subtitle: string | null = null) {
  db.prepare(
    `INSERT INTO books (id, library_id, title, subtitle, author, series, genres, language, added_at, first_seen_at, last_seen_at)
     VALUES (?, '34', ?, ?, ?, ?, '[]', 'English', ?, ?, ?)`,
  ).run(id, title, subtitle, author, series, Date.now(), Date.now(), Date.now());
  updateDerived({ id, title, subtitle, author, series });
  indexBook(id);
}

audio('a-dogman5', 'Dog Man: Lord of the Fleas', 'Dav Pilkey', 'Dog Man #5');
audio('a-dogman6', 'Dog Man: Brawl of the Wild', 'Dav Pilkey', 'Dog Man #6');
audio('a-whom', 'Whom Gods Destroy', 'Vincent B. Davis II');
audio('a-paper', 'The Paper Palace', 'Miranda Cowley Heller', null, 'A Novel');
resetAudioIndex();

const e = (content_id: string, title: string, authors: string[], extra: Record<string, unknown> = {}) => ({ content_id, title, authors, original_language: 'en', poster_url: `https://img.example/${content_id}/w300.x.webp`, added_at: '2026-12-16T03:52:34.610Z', ...extra });

test('titles, series and languages are read the Silo way', () => {
  assert.deepEqual(splitTitle('Dog Man: Lord of the Fleas: From the Creator of Captain Underpants (Dog Man #5)'), {
    title: 'Dog Man: Lord of the Fleas: From the Creator of Captain Underpants',
    series: 'Dog Man #5',
  });
  assert.deepEqual(splitTitle('Whom Gods Destroy'), { title: 'Whom Gods Destroy', series: null });
  assert.equal(languageName('en'), 'English');
  assert.equal(languageName('da'), 'Danish');
  assert.equal(seriesFromDetail('3', { ebook: { series: { name: 'The Sertorius Scrolls', entries: [{ content_id: '2', series_index: 3 }, { content_id: '3', series_index: 4 }] } } }), 'The Sertorius Scrolls #4');
  assert.ok(isEbookId(ebookId('42')));
});

test('an e-book of an audiobook becomes one of its versions', () => {
  const now = Date.now();
  // Series place, despite a marketing subtitle.
  storeEbook('31', e('1', 'Dog Man: Lord of the Fleas: From the Creator of Captain Underpants (Dog Man #5)', ['Dav Pilkey']), null, now);
  // Same title by the same author.
  storeEbook('31', e('2', 'Whom Gods Destroy', ['Vincent B. Davis II']), { ebook: { series: { name: 'The Sertorius Scrolls', entries: [{ content_id: '2', series_index: 4 }] } } }, now);
  // Title with a subtitle the audiobook keeps apart.
  storeEbook('31', e('3', 'The Paper Palace: A Novel', ['Miranda Cowley Heller']), null, now);
  assert.deepEqual(versionsOf('a-dogman5').versions.map((v) => v.id).sort(), ['a-dogman5', 'eb-1']);
  assert.deepEqual(versionsOf('eb-2').versions.map((v) => v.id).sort(), ['a-whom', 'eb-2']);
  assert.deepEqual(versionsOf('a-paper').versions.map((v) => v.id).sort(), ['a-paper', 'eb-3']);
  assert.equal(versionsOf('eb-1').versions.find((v) => v.id === 'eb-1')!.format, 'ebook');
});

test('an e-book without an audiobook is a title of its own, and vague titles are not merged', () => {
  const now = Date.now();
  storeEbook('31', e('4', 'Cat Kid Comic Club', ['Dav Pilkey']), null, now);
  storeEbook('31', e('5', 'Dog Man: The Untold Story', ['Dav Pilkey']), null, now); // "Dog Man" alone matches two audiobooks
  assert.deepEqual(versionsOf('eb-4').versions.map((v) => v.id), ['eb-4']);
  assert.deepEqual(versionsOf('eb-5').versions.map((v) => v.id), ['eb-5']);
});

test('lists show the audiobook as the face of a work, e-books on their own, and filter by format', () => {
  const all = browse({ sort: 'title', limit: 100 }).results.map((c) => c.id);
  assert.ok(all.includes('a-dogman5') && !all.includes('eb-1'), 'audiobook is the face');
  assert.ok(all.includes('eb-4'), 'standalone e-book listed');
  const ebooks = browse({ sort: 'title', format: 'ebook', limit: 100 }).results.map((c) => c.id);
  assert.ok(ebooks.includes('eb-1') && !ebooks.includes('a-dogman5'));
  const prefer = collapseVersions([{ id: 'eb-1', workKey: 'w', format: 'ebook' }, { id: 'a', workKey: 'w', format: 'audio' }]);
  assert.equal(prefer[0]!.id, 'a');
  assert.ok(search('Cat Kid').results.some((c) => c.id === 'eb-4'));
});

test('a later pass keeps fields and covers fresh', () => {
  storeEbook('31', e('4', 'Cat Kid Comic Club', ['Dav Pilkey'], { poster_url: 'https://img.example/4/w300.new.webp' }), null, Date.now());
  assert.equal((db.prepare('SELECT cover_url FROM books WHERE id = ?').get('eb-4') as { cover_url: string }).cover_url, 'https://img.example/4/w300.new.webp');
  assert.equal((db.prepare("SELECT count(*) n FROM books WHERE format = 'ebook'").get() as { n: number }).n, 5);
});

test('authors meet across formats, however each credit is spelled', async () => {
  assert.ok(sameAuthor('J.K. Rowling', 'J. K. Rowling'));
  assert.ok(sameAuthor('Jussi Adler-Olsen', 'Jussi Adler Olsen'));
  assert.ok(sameAuthor('Dav Pilkey, Jose Garibaldi', 'Dav Pilkey'));
  assert.ok(sameAuthor('Søren Kierkegaard', 'Soren Kierkegaard'));
  assert.ok(!sameAuthor('Lars Larsen', 'Ib Larsen'));
  audio('a-hp1', "Harry Potter and the Philosopher's Stone", 'J.K. Rowling', 'Harry Potter #1');
  const now = Date.now();
  storeEbook('31', e('20', "Harry Potter og De Vises Sten (Harry Potter #1)", ['J. K. Rowling']), null, now);
  // An e-book stored before its audiobook arrived joins it on the next pass.
  storeEbook('31', e('21', 'A Later Audiobook', ['Jo Nesbø']), null, now);
  assert.deepEqual(versionsOf('eb-21').versions.map((v) => v.id), ['eb-21']);
  audio('a-later', 'A Later Audiobook', 'Jo Nesbo');
  db.prepare("UPDATE books SET popularity = 3 WHERE id = 'a-later'").run();
  await rematchEbooks();
  assert.deepEqual(versionsOf('eb-20').versions.map((v) => v.id).sort(), ['a-hp1', 'eb-20']);
  assert.deepEqual(versionsOf('a-later').versions.map((v) => v.id).sort(), ['a-later', 'eb-21']);
  assert.equal((db.prepare("SELECT popularity FROM books WHERE id = 'eb-21'").get() as { popularity: number }).popularity, 3);
  // Author pages list both formats.
  const byAuthor = browse({ author: 'J.K. Rowling', limit: 50 }).results.map((c) => c.id);
  assert.ok(byAuthor.includes('a-hp1'));
  const ebOnly = browse({ author: 'Dav Pilkey', format: 'ebook', limit: 50 }).results.map((c) => c.id);
  assert.ok(ebOnly.includes('eb-4'));
});

test('Danish e-books count as Danish editions', () => {
  storeEbook('31', e('30', 'Kongens Fald', ['Johannes V. Jensen'], { original_language: 'da' }), null, Date.now());
  assert.ok(browse({ danish: true, limit: 50 }).results.some((c) => c.id === 'eb-30'));
});

test('details are wanted only where they help, and a series place joins an e-book to its audiobook', async () => {
  const now = Date.now();
  storeEbook('31', e('90', 'Lord of the Fleas', ['Dav Pilkey']), null, now); // no series in the listing
  storeEbook('31', e('91', 'Some Unrelated Book', ['Nobody We Know']), null, now);
  storeEbook('31', e('92', 'En dansk bog', ['Nobody We Know'], { original_language: 'da' }), null, now);
  db.prepare("UPDATE books SET detail_at = NULL, detail_want = NULL WHERE id IN ('eb-90', 'eb-91', 'eb-92')").run();
  await rematchEbooks();
  const want = (id: string) => (db.prepare('SELECT detail_want w FROM books WHERE id = ?').get(id) as { w: number | null }).w;
  assert.equal(want('eb-90'), 1); // an author we have audiobooks by
  assert.equal(want('eb-91'), null);
  assert.equal(want('eb-92'), 1); // Danish
  // The title alone already finds "Dog Man: Lord of the Fleas"; the details then confirm it
  assert.deepEqual(versionsOf('eb-90').versions.map((v) => v.id).sort(), ['a-dogman5', 'eb-1', 'eb-90']);
  applyDetail('eb-90', { ebook: { publisher: 'Scholastic', series: { name: 'Dog Man', entries: [{ content_id: '90', series_index: 5 }] } } });
  assert.deepEqual(versionsOf('eb-90').versions.map((v) => v.id).sort(), ['a-dogman5', 'eb-1', 'eb-90']);
  const row = db.prepare('SELECT publisher, series_name, detail_at FROM books WHERE id = ?').get('eb-90') as { publisher: string; series_name: string; detail_at: number };
  assert.equal(row.publisher, 'Scholastic');
  assert.equal(row.series_name, 'Dog Man');
  assert.ok(row.detail_at);
});

test('Harry Potter e-books join their audiobooks, however Silo files either side', () => {
  const now = Date.now();
  // Audiobooks as Silo has them: "Book n" in the title, editions filed under other series or none, a Danish title
  audio('hp1-a', "Harry Potter and the Philosopher's Stone, Book 1", 'J.K. Rowling', 'Harry Potter #1');
  audio('hp1-b', "Harry Potter and the Philosopher's Stone, Book 1", 'J.K. Rowling', 'Harry Potter #1');
  audio('hp7-a', 'Harry Potter and the Deathly Hallows, Book 7', 'J.K. Rowling', 'Harry Potter #7');
  audio('hp7-b', 'Harry Potter and the Deathly Hallows, Book 7', 'J.K. Rowling', 'Harry Potter #7');
  audio('hp7-fc', 'Harry Potter and the Deathly Hallows (Full-Cast Edition)', 'J.K. Rowling');
  audio('hp2-ww', 'Harry Potter and the Chamber of Secrets', 'J.K. Rowling', 'Wizarding World #2');
  db.prepare("INSERT INTO danish (book_id, status, title, checked_at) VALUES ('hp2-ww', 'found', 'Harry Potter og Hemmelighedernes Kammer', 1)").run();
  resetAudioIndex();
  storeEbook('31', e('hp1', "Harry Potter and the Philosopher's Stone", ['J. K. Rowling']), null, now);
  storeEbook('31', e('hp7', 'Harry Potter and the Deathly Hallows', ['Rowling, J.K.']), null, now);
  storeEbook('31', e('hp2da', 'Harry Potter og Hemmelighedernes Kammer', ['J.K. Rowling']), null, now);
  storeEbook('31', e('hp3', 'Harry Potter and the Prisoner of Azkaban', ['J.K. Rowling']), null, now); // no audiobook here
  assert.ok(versionsOf('eb-hp1').versions.some((v) => v.id === 'hp1-a'));
  // The biggest of the two audiobook works for book 7
  assert.ok(versionsOf('eb-hp7').versions.some((v) => v.id === 'hp7-a'));
  assert.ok(versionsOf('eb-hp2da').versions.some((v) => v.id === 'hp2-ww'));
  assert.deepEqual(versionsOf('eb-hp3').versions.map((v) => v.id), ['eb-hp3']);
  // The full-cast edition filed without its series still lists the other recordings and the e-book
  const fc = versionsOf('hp7-fc').versions.map((v) => v.id);
  assert.ok(fc.includes('hp7-a') && fc.includes('eb-hp7'), fc.join());
  // and its card in a list says it comes as an e-book too
  resetRelated();
  const card = collapseVersions([getBook('hp7-fc')!]).at(0)!;
  assert.deepEqual(card.formats, ['audio', 'ebook']);
  assert.ok(card.versions >= 4, String(card.versions));
});

test('bracketed series notes, one-word titles and series-only subtitles still match', () => {
  const now = Date.now();
  audio('apoc-a', 'Apocalypse', 'Kyle West');
  audio('sage-a', 'Sage and Spirited: Wakeman Grimoire, Book 2', 'Viola Grace');
  audio('ke-1', 'Killing Eve: Medusa', 'Luke Jennings');
  audio('hud-a', 'Hudson', 'Samantha Skye');
  resetAudioIndex();
  storeEbook('31', e('apoc', 'Apocalypse (The Wasteland Chronicles Book 1)', ['West, Kyle']), null, now);
  storeEbook('31', e('sage', 'Sage and Spirited', ['Viola Grace']), null, now);
  storeEbook('31', e('ke', 'Killing Eve', ['Luke Jennings']), null, now); // a different book
  storeEbook('31', e('hud', 'Hudson: A Small Town Billionaire Romance', ['Samantha Skye']), null, now);
  assert.ok(versionsOf('eb-apoc').versions.some((v) => v.id === 'apoc-a'));
  assert.ok(versionsOf('eb-sage').versions.some((v) => v.id === 'sage-a'));
  assert.deepEqual(versionsOf('eb-ke').versions.map((v) => v.id), ['eb-ke']);
  assert.ok(versionsOf('eb-hud').versions.some((v) => v.id === 'hud-a'));
});

test('e-books that drop or add the series name join the audiobook', () => {
  const now = Date.now();
  audio('ss-2', 'Moonlight Falls on Seven Sisters', 'M L Bullock', 'Seven Sisters #2');
  audio('ss-3', 'Shadows Stir at Seven Sisters', 'M L Bullock', 'Seven Sisters #3');
  audio('wf-1', 'Wayfarers: The Long Way to a Small, Angry Planet', 'Becky Chambers', 'Wayfarers #1');
  resetAudioIndex();
  storeEbook('31', e('ss2', 'Seven Sisters 02-Moonlight Falls on Seven Sisters', ['Bullock, M L']), null, now);
  storeEbook('31', e('ss9', 'Seven Sisters 09-Something Else Entirely', ['Bullock, M L']), null, now);
  storeEbook('31', e('wf1', 'The Long Way to a Small, Angry Planet', ['Becky Chambers']), null, now);
  assert.ok(versionsOf('eb-ss2').versions.some((v) => v.id === 'ss-2'));
  assert.deepEqual(versionsOf('eb-ss9').versions.map((v) => v.id), ['eb-ss9']);
  assert.ok(versionsOf('eb-wf1').versions.some((v) => v.id === 'wf-1'));
});
