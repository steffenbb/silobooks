import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.DATA_DIR = (await import('node:fs')).mkdtempSync('/tmp/bhfc-');
const { db } = await import('../src/db.ts');
const free = await import('../src/freeshelf.ts');

const tracks = JSON.stringify([
  { title: 'Kapitel 1', url: 'tts://audio/x/000.mp3', duration: 600 },
  { title: 'Kapitel 2', url: 'tts://audio/x/001.mp3', duration: 400 },
]);
db.prepare(
  `INSERT INTO free_books (id, source, title, author, reader, description, cover_url, page_url, license, duration, tracks, updated_at, removed_at)
   VALUES ('ai:gutenberg:1', 'ai', 'Niels Lyhne', 'J.P. Jacobsen', 'AI-stemme', 'En roman', NULL, '', 'Fri', 1000, ?, 1, NULL)`,
).run(tracks);

test('a place in a free book is a fraction of all its tracks', () => {
  const f = free.freeFraction('ai:gutenberg:1', 1, 100)!;
  assert.equal(f.at, 700);
  assert.equal(f.fraction, 0.7);
  assert.equal(free.freeFraction('nope', 0, 0), null);
});

test('free books you are listening to are in Continue until you take them off', () => {
  db.prepare('INSERT INTO free_progress (abs_user_id, book_id, track, position, finished, updated_at) VALUES (?, ?, ?, ?, 0, ?)').run('u1', 'ai:gutenberg:1', 0, 300, 1000);
  let list = free.freeListening('u1');
  assert.equal(list.length, 1);
  assert.equal(list[0]!.progress, 0.3);
  assert.equal(list[0]!.book.coverUrl, null);
  db.prepare('INSERT INTO continue_hidden (abs_user_id, book_id, hidden_at) VALUES (?, ?, ?)').run('u1', 'ai:gutenberg:1', 2000);
  assert.equal(free.freeListening('u1').length, 0);
  // Listening on brings it back
  db.prepare('UPDATE free_progress SET updated_at = 3000').run();
  list = free.freeListening('u1');
  assert.equal(list.length, 1);
});

test('a cover found for a free book is served from here', () => {
  db.prepare('INSERT INTO free_meta (book_id, year, cover_url, subjects, author_bio, author_url, looked_at) VALUES (?, 1880, ?, ?, ?, NULL, 1)').run(
    'ai:gutenberg:1',
    'https://covers.openlibrary.org/b/id/1-L.jpg',
    JSON.stringify(['Kærlighed']),
    'Dansk forfatter.',
  );
  const b = free.getFree('ai:gutenberg:1')!;
  assert.equal(b.coverUrl, '/api/free/cover/ai%3Agutenberg%3A1');
  assert.equal(b.year, 1880);
  assert.deepEqual(b.subjects, ['Kærlighed']);
  assert.equal(b.authorBio, 'Dansk forfatter.');
  assert.equal(free.freeCoverSource('ai:gutenberg:1'), 'https://covers.openlibrary.org/b/id/1-L.jpg');
});
