import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.DATA_DIR = (await import('node:fs')).mkdtempSync('/tmp/bhs-');
const { db } = await import('../src/db.ts');
const { updateDerived } = await import('../src/works.ts');
const { indexBook, fillTags, browse } = await import('../src/catalog.ts');
const social = await import('../src/social.ts');
const { queueProgress } = await import('../src/trackhyggeren.ts');

function audio(id: string, title: string, author: string, narrator: string | null, series: string | null, addedAt: number) {
  db.prepare(
    `INSERT INTO books (id, library_id, title, author, narrator, series, genres, language, added_at, first_seen_at, last_seen_at)
     VALUES (?, '34', ?, ?, ?, ?, '["Fantasy"]', 'English', ?, ?, ?)`,
  ).run(id, title, author, narrator, series, addedAt, addedAt, addedAt);
  updateDerived({ id, title, subtitle: null, author, series });
  indexBook(id);
}

const now = Date.now();
audio('x1', 'The Old One', 'Ursula K. Le Guin', 'Some Reader', 'Earthsea #1', now - 90 * 86400_000);
await fillTags();

test('following finds new books by name, however the credit is spelled', () => {
  social.follow('u1', 'author', 'Ursula K. Le Guin', true);
  social.follow('u1', 'narrator', 'Some Reader', true);
  social.follow('u1', 'series', 'Earthsea', true);
  assert.equal(social.isFollowing('u1', 'author', 'Ursula K. Le Guin'), true);
  assert.equal(social.followedNew('u1').length, 0); // x1 is older than a month
  db.prepare('UPDATE follows SET seen_at = ?').run(now - 1000);
  audio('x2', 'The New One', 'Ursula K Le Guin', null, null, now);
  audio('x3', 'Read by them', 'Someone Else', 'Some Reader', null, now);
  audio('x4', 'Earthsea Two', 'Ursula K. Le Guin', null, 'Earthsea #2', now);
  const got = social.followedNew('u1').map((b) => b.id).sort();
  assert.deepEqual(got, ['x2', 'x3', 'x4']);
  assert.deepEqual(browse({ narrator: 'Some Reader' }).results.map((b) => b.id).sort(), ['x1', 'x3']);
  assert.ok(social.followedNew('u1').every((b) => b.fresh));
  social.markFollowsSeen('u1');
  assert.ok(social.followedNew('u1').every((b) => !b.fresh));
  social.follow('u1', 'author', 'Ursula K. Le Guin', false);
  assert.equal(social.isFollowing('u1', 'author', 'Ursula K. Le Guin'), false);
});

test('the wish list goes to TrackHyggeren as Planned, and starting a book takes it off', () => {
  social.setWish('u1', 'x1', true);
  assert.equal(social.inWishlist('u1', 'x1'), true);
  assert.deepEqual(social.wishlist('u1').map((b) => b.id), ['x1']);
  const plan = db.prepare('SELECT planned, sent_at FROM th_plan WHERE abs_user_id = ? AND book_id = ?').get('u1', 'x1') as { planned: number; sent_at: number | null };
  assert.equal(plan.planned, 1);
  assert.equal(plan.sent_at, null);
  queueProgress('u1', 'x1', { progress: 0.1, isFinished: false, currentTime: 60 });
  assert.equal(social.inWishlist('u1', 'x1'), false);
});
