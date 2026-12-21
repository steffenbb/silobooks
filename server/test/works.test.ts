import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.DATA_DIR ??= (await import('node:fs')).mkdtempSync('/tmp/bhw-');
const { workKey, parseSeries } = await import('../src/works.ts');

const k = (title: string, author = 'A. Author', subtitle: string | null = null, series: string | null = null) => workKey({ title, subtitle, author, series });

test('versions of one book share a key', () => {
  assert.equal(k('Dark Moon'), k('Dark Moon (Dramatized Adaptation)'));
  assert.equal(k('The Paper Palace: A Novel'), k('The Paper Palace'));
  assert.equal(k('RETURN'), k('Return'));
  assert.equal(k('To All Characters I’ve Killed Before'), k("To All Characters I've Killed Before"));
  assert.equal(k('Platform Decay [Dramatized Adaptation]', 'Martha Wells'), k('Platform Decay', 'Martha Wells, Someone Else'));
});

test('a series number groups editions, parts and languages', () => {
  const st = 'The Stormlight Archive #2';
  assert.equal(k('Words of Radiance (1 of 5) [Dramatized Adaptation]', 'Brandon Sanderson', null, st), k('Words of Radiance', 'Brandon Sanderson', null, st));
  assert.equal(k('Harry Potter og De Vises Sten', 'J.K. Rowling', null, 'Harry Potter #1'), k("Harry Potter and the Philosopher's Stone", 'J.K. Rowling', null, 'Harry Potter #1'));
  assert.notEqual(k('Words of Radiance', 'Brandon Sanderson', null, st), k('Oathbringer', 'Brandon Sanderson', null, 'The Stormlight Archive #3'));
  assert.equal(k('Edgedancer: From the Stormlight Archive', 'Brandon Sanderson', null, 'The Stormlight Archive #2.5'), k('Edgedancer', 'Brandon Sanderson', null, 'The Stormlight Archive #2.5'));
  assert.equal(k('Elantris, 1 of 3', 'Brandon Sanderson', null, 'Elantris #1'), k("Elantris: Tenth Anniversary Author's Definitive Edition (1 of 2) (Dramatized Adaptation)", 'Brandon Sanderson', null, 'Elantris #1'));
  // Wrong series numbers in the source data must not merge different books.
  assert.notEqual(k('The Life of Franklin D. Roosevelt', 'Percy Bennington', null, 'History in #30'), k('The Life of Dwight D. Eisenhower', 'Percy Bennington', null, 'History in #30'));
  assert.notEqual(k('Tank Battles: Famous Battles, Book 1', 'Ryan Jenkins', null, 'World War #2'), k("Waffen SS Soldier Stories: Eyewitness Accounts", 'Ryan Jenkins', null, 'World War #2'));
});

test('different books do not', () => {
  assert.notEqual(k('Sun and Serpent (1 of 2) [Dramatized Adaptation]'), k('Sun and Serpent (2 of 2) (Dramatized Adaptation)'));
  assert.notEqual(k('Famous Five', 'Enid Blyton', 'Five on a Treasure Island'), k('Famous Five', 'Enid Blyton', 'Five Go Adventuring Again'));
  assert.notEqual(k('Dune', 'Frank Herbert', null, 'Dune #1'), k('Dune', 'Frank Herbert', null, 'Dune #2'));
  assert.notEqual(k('Dune', 'Frank Herbert'), k('Dune', 'Brian Herbert'));
  assert.equal(k('3'), null);
});

test('series names and numbers', () => {
  assert.deepEqual(parseSeries('Robert Langdon Series #3'), [{ name: 'Robert Langdon Series', seq: 3, label: '3' }]);
  assert.deepEqual(parseSeries('Gael Song Series #2.5'), [{ name: 'Gael Song Series', seq: 2.5, label: '2.5' }]);
  assert.deepEqual(parseSeries('1001 Dark Nights'), [{ name: '1001 Dark Nights', seq: null, label: null }]);
  assert.deepEqual(
    parseSeries('The Stormlight Archive #4, Cosmere #12').map((s) => [s.name, s.seq]),
    [['The Stormlight Archive', 4], ['Cosmere', 12]],
  );
  assert.deepEqual(parseSeries(null), []);
});

test('lists show one card for a book Silo files under different series', async () => {
  const { collapseVersions } = await import('../src/works.ts');
  const cards = [
    { id: 'a', title: 'Harry Potter and the Chamber of Secrets', author: 'J.K. Rowling', workKey: 's|wizarding world|2|j k rowling|harry potter' },
    { id: 'b', title: 'Harry Potter and the Chamber of Secrets, Book 2', author: 'J. K. Rowling', workKey: 's|harry potter|2|j k rowling|harry potter' },
    { id: 'c', title: 'Harry Potter and the Deathly Hallows (Full-Cast Edition)', author: 'J.K. Rowling', workKey: 'x1' },
    { id: 'd', title: 'Harry Potter and the Deathly Hallows, Book 7', author: 'J.K. Rowling', workKey: 'x2' },
    { id: 'e', title: 'Dune (1 of 2)', author: 'Frank Herbert', workKey: 'y1' },
    { id: 'f', title: 'Dune (2 of 2)', author: 'Frank Herbert', workKey: 'y2' },
    { id: 'g', title: 'Harry Potter and the Chamber of Secrets', author: 'Someone Else', workKey: 'z' },
  ];
  assert.deepEqual(collapseVersions(cards).map((c) => c.id), ['a', 'c', 'e', 'f', 'g']);
});
