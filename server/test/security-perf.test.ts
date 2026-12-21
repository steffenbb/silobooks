import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'bh-secperf-'));
process.env.DATA_DIR = dir;
process.env.ABS_URL = 'https://abs.example.test';
process.env.SESSION_SECRET = 'test-secret-0123456789abcdef0123456789abcdef';

const { db } = await import('../src/db.ts');
const { browse, getBooks } = await import('../src/catalog.ts');
const { subscribe } = await import('../src/push.ts');
const { sweepCovers } = await import('../src/covers.ts');

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('browse clamps negative limits instead of returning unlimited rows', () => {
  const ins = db.prepare(
    `INSERT INTO books (id, library_id, title, author, genres, format, added_at, updated_at, first_seen_at, last_seen_at, popularity, work_key)
     VALUES (?, 'lib1', ?, 'Author A', '["Fiction"]', 'audio', ?, ?, ?, ?, ?, ?)`,
  );
  for (let i = 1; i <= 5; i++) {
    ins.run(`b${i}`, `Book ${i}`, i * 1000, i * 1000, i * 1000, i * 1000, i, `wk-${i}`);
  }
  const page = browse({ limit: -1, offset: -5 });
  assert.equal(page.results.length, 1);

  const batch = getBooks(['b1', 'b3', 'b5', 'missing']);
  assert.equal(batch.size, 3);
  assert.equal(batch.get('b3')?.title, 'Book 3');
});

test('push subscribe caps subscriptions per user at 20', () => {
  for (let i = 1; i <= 25; i++) {
    subscribe('u-cap', { endpoint: `https://push.example.test/sub/${i}`, keys: { p256dh: 'k', auth: 'a' } }, 'da');
  }
  const count = (db.prepare('SELECT count(*) AS n FROM push_subs WHERE abs_user_id = ?').get('u-cap') as { n: number }).n;
  assert.equal(count, 20);
});

test('sweepCovers runs asynchronously without throwing on empty dir', async () => {
  await assert.doesNotReject(() => sweepCovers());
});
