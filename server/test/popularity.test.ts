import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.DATA_DIR ??= mkdtempSync(join(tmpdir(), 'bhp-'));
const { titleKey, surnames, score, buildIndex, matchIn } = await import('../src/popularity.ts');

test('title keys drop edition noise', () => {
  assert.equal(titleKey('Harry Potter and the Half-Blood Prince'), titleKey('Harry Potter and the Half-Blood Prince, Book 6'));
  assert.equal(titleKey('The Two Towers'), titleKey('Two Towers'));
  assert.equal(titleKey('Atomic Habits: An Easy & Proven Way to Build Good Habits', true), titleKey('Atomic Habits'));
  assert.notEqual(titleKey('Dune'), titleKey('Dune Messiah'));
});

test('matching prefers the whole title and refuses ambiguous main titles', () => {
  const idx = buildIndex([
    { id: 'dune', title: 'Dune', author: 'Frank Herbert' },
    { id: 'corrino', title: 'Dune: House Corrino', author: 'Brian Herbert, Kevin J. Anderson' },
    { id: 'atreides', title: 'Dune: House Atreides', author: 'Brian Herbert, Kevin J. Anderson' },
    { id: 'habits', title: 'Atomic Habits: An Easy & Proven Way to Build Good Habits & Break Bad Ones', author: 'James Clear' },
    { id: 'dac', title: "The Dungeon Anarchist's Cookbook", author: 'Matt Dinniman' },
  ]);
  assert.deepEqual(matchIn(idx, 'Dune', ['Frank Herbert']), ['dune']);
  assert.deepEqual(matchIn(idx, 'Atomic Habits', ['James Clear']), ['habits']);
  assert.deepEqual(matchIn(idx, "The Dungeon Anarchist's Cookbook: Dungeon Crawler Carl, Book 3 (Unabridged)", 'Matt Dinniman'), ['dac']);
  // Without the plain "Dune", its popularity must not spread over the "Dune: House …" books.
  const noDune = buildIndex([
    { id: 'corrino', title: 'Dune: House Corrino', author: 'Brian Herbert' },
    { id: 'atreides', title: 'Dune: House Atreides', author: 'Brian Herbert' },
  ]);
  assert.deepEqual(matchIn(noDune, 'Dune', ['Frank Herbert']), []);
  assert.deepEqual(matchIn(idx, 'Dune', ['Somebody Else']), []);
});

test('surnames of everyone credited', () => {
  assert.deepEqual([...surnames('Neil Strauss - contributor & Kevin Hart')].sort(), ['hart', 'strauss']);
  assert.deepEqual([...surnames(['J. K. Rowling'])], ['rowling']);
  assert.deepEqual([...surnames('Kevin Hart, Neil Strauss')].sort(), ['hart', 'strauss']);
  assert.deepEqual([...surnames('Martin Luther King Jr.')], ['king']);
  assert.equal(surnames(null).size, 0);
});

test('score grows with every signal', () => {
  assert.equal(score({}), 0);
  const rated = score({ audible_ratings: 319_000 });
  assert.ok(rated > 5 && rated < 6);
  assert.ok(score({ audible_ratings: 319_000, ol_readers: 25_000 }) > rated);
  assert.ok(score({ apple_dk_rank: 1 }) > score({ apple_dk_rank: 100 }));
  assert.ok(score({ trending_rank: 1 }) > 0);
});
