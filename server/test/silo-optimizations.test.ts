import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';

const dir = mkdtempSync(join(tmpdir(), 'sb-opt-'));
process.env.DATA_DIR = dir;
process.env.ABS_URL = 'https://abs.example.test';
process.env.SESSION_SECRET = 'test-secret-0123456789abcdef0123456789abcdef';
process.env.LANTERN_TRACK_URL = 'https://track.example.test';
process.env.LANTERN_TRACK_BOOK_SECRET = 'test-bridge-secret';

const { db, kvSet } = await import('../src/db.ts');
const { seal } = await import('../src/crypto.ts');
const { parseRetryAfterMs } = await import('../src/util.ts');
const { resetSiloLimiter, siloCooldownUntil, siloFetch } = await import('../src/silo.ts');
type SiloKey = import('../src/silo.ts').SiloKey;
const {
  absCooldownUntil,
  absFetch,
  absFileFetch,
  clearMeCache,
  clearRedirectCache,
  getMe,
  invalidateMeCache,
  isBucketedAbsRequest,
  loadSession,
  redirectCacheSize,
  resetAbsLimiter,
} = await import('../src/abs.ts');
const {
  fillDetails,
  libraries,
  QUICK_EVERY_IDLE,
  QUICK_EVERY_WS,
  quickIntervalMs,
  resetLibrariesCache,
} = await import('../src/ebooks.ts');
const { workPlace } = await import('../src/reading.ts');
const { cover, MASTER_WIDTH } = await import('../src/covers.ts');
const { fetchMissing, getBook, removalCheckDue } = await import('../src/catalog.ts');

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function seedSession(id = 'sess-1', userId = 'user-1', username = 'reader1') {
  db.prepare(
    `INSERT OR REPLACE INTO sessions (id, abs_user_id, username, access_token, refresh_token, default_library_id, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, 'lib1', 0, 0)`,
  ).run(id, userId, username, seal('tok-1'), seal('ref-1'));
  return loadSession(id)!;
}

const testKey: SiloKey = { url: 'https://silo.example.test', apiKey: 'k-1', profileId: 'prof-1' };

test('parseRetryAfterMs handles delta-seconds, HTTP-date, clamping (5..300s), and 60s default', () => {
  assert.equal(parseRetryAfterMs(null), 60_000);
  assert.equal(parseRetryAfterMs(''), 60_000);
  assert.equal(parseRetryAfterMs('not-a-date'), 60_000);
  assert.equal(parseRetryAfterMs('1'), 5_000);
  assert.equal(parseRetryAfterMs('0'), 5_000);
  assert.equal(parseRetryAfterMs('42'), 42_000);
  assert.equal(parseRetryAfterMs('999'), 300_000);
  const futureDate = new Date(Date.now() + 25_000).toUTCString();
  const parsed = parseRetryAfterMs(futureDate);
  assert.ok(parsed >= 23_000 && parsed <= 26_000, `expected ~25000ms, got ${parsed}`);
});

test('siloFetch honors 429 Retry-After cooldown for background calls without starving interactive lane', async () => {
  resetSiloLimiter();
  const realFetch = globalThis.fetch;
  let calls = 0;
  let mode: '429' | 'ok' = '429';
  globalThis.fetch = (async () => {
    calls++;
    if (mode === '429') return new Response('slow down', { status: 429, headers: { 'Retry-After': '12' } });
    return Response.json({ ok: true });
  }) as typeof fetch;

  try {
    const first = await siloFetch(testKey, '/catalog', { lane: 'background' });
    assert.equal(first.status, 429);
    const remaining = siloCooldownUntil() - Date.now();
    assert.ok(remaining >= 10_000 && remaining <= 13_000, `expected ~12s cooldown, got ${remaining}ms`);

    // Interactive lane is NOT paused by background 429 cooldown.
    mode = 'ok';
    const interactive = await siloFetch(testKey, '/ebooks/1/progress', { lane: 'interactive' });
    assert.equal(interactive.status, 200);
    assert.equal(calls, 2);

    // Background lane pauses during cooldown and respects AbortSignal without calling fetch.
    await assert.rejects(
      () => siloFetch(testKey, '/catalog', { lane: 'background', signal: AbortSignal.timeout(40) }),
      (e: unknown) => e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError'),
    );
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = realFetch;
    resetSiloLimiter();
  }
});

test('abs.ts buckets POST /api/items/batch/get and honors shared 429 Retry-After cooldown', async () => {
  resetAbsLimiter();
  assert.equal(isBucketedAbsRequest('/api/items/batch/get', 'POST'), true);
  assert.equal(isBucketedAbsRequest('/api/libraries/lib1/items?limit=500', 'GET'), true);
  assert.equal(isBucketedAbsRequest('/api/session/s1/sync', 'POST'), false);

  const s = seedSession('sess-rl', 'u-rl', 'rluser');
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response('rate limited', { status: 429, headers: { 'Retry-After': '10' } });
  }) as typeof fetch;

  try {
    const r = await absFetch(s, '/api/items/batch/get', { method: 'POST', body: JSON.stringify({ libraryItemIds: ['a'] }) });
    assert.equal(r.status, 429);
    const remaining = absCooldownUntil() - Date.now();
    assert.ok(remaining >= 8_500 && remaining <= 11_000, `expected ~10s cooldown, got ${remaining}ms`);

    // Subsequent bucketed/background call waits on shared cooldown (aborts cleanly here without hitting fetch).
    await assert.rejects(
      () => absFetch(s, '/api/libraries', { signal: AbortSignal.timeout(40) }),
      (e: unknown) => e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError'),
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = realFetch;
    resetAbsLimiter();
  }
});

test('getMe caches per-user for 20s, deduplicates in-flight calls, and invalidates immediately on writes', async () => {
  clearMeCache();
  resetAbsLimiter();
  const s1 = seedSession('sess-me1', 'u-me1', 'me1');
  const s2 = seedSession('sess-me2', 'u-me2', 'me2');
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (input: string | URL) => {
    calls++;
    await new Promise((r) => setTimeout(r, 15));
    return Response.json({ mediaProgress: [{ libraryItemId: `item-${calls}`, currentTime: 10, duration: 100, progress: 0.1, isFinished: false, lastUpdate: Date.now() }], bookmarks: [], url: String(input) });
  }) as typeof fetch;

  try {
    // Concurrent calls for the same user share one upstream request.
    const [a, b] = await Promise.all([getMe(s1), getMe(s1)]);
    assert.equal(calls, 1);
    assert.equal(a.mediaProgress?.[0]?.libraryItemId, 'item-1');
    assert.equal(b.mediaProgress?.[0]?.libraryItemId, 'item-1');

    // Subsequent call within 20s hits cache.
    const c = await getMe(s1);
    assert.equal(calls, 1);
    assert.equal(c.mediaProgress?.[0]?.libraryItemId, 'item-1');

    // Different user has its own cache entry.
    await getMe(s2);
    assert.equal(calls, 2);

    // Invalidating user 1 forces a fresh fetch without affecting user 2.
    invalidateMeCache(s1.absUserId);
    const d = await getMe(s1);
    assert.equal(calls, 3);
    assert.equal(d.mediaProgress?.[0]?.libraryItemId, 'item-3');
    await getMe(s2);
    assert.equal(calls, 3);
  } finally {
    globalThis.fetch = realFetch;
    clearMeCache();
  }
});

test('absFileFetch caches 302 signed URLs per (user, path), falls back on 401/403/410, and blocks unsafe redirects', async () => {
  clearRedirectCache();
  resetAbsLimiter();
  const s = seedSession('sess-file', 'u-file', 'fileuser');
  const realFetch = globalThis.fetch;
  let absHits = 0;
  let cdnHits = 0;
  let signedVersion = 1;
  let expireFirst = false;

  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://abs.example.test/api/items/bad/file/1')) {
      return new Response(null, { status: 302, headers: { location: 'https://evil.other.org/audio.m4b' } });
    }
    if (url.startsWith('https://abs.example.test/api/items/book1/file/1')) {
      absHits++;
      return new Response(null, { status: 302, headers: { location: `https://dl.example.test/signed-v${signedVersion}.m4b` } });
    }
    if (url.startsWith('https://dl.example.test/')) {
      cdnHits++;
      if (expireFirst && url.includes('signed-v1')) {
        return new Response('expired', { status: 403 });
      }
      const range = (init?.headers as Record<string, string>)?.range ?? '';
      return new Response(`chunk:${url}:${range}`, { status: 206 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;

  try {
    // 1. First Range request hits ABS (302) + signed host (206) and caches signed URL.
    const r1 = await absFileFetch(s, '/api/items/book1/file/1', 'GET', { range: 'bytes=0-1023' });
    assert.ok('res' in r1);
    assert.equal(r1.res.status, 206);
    assert.equal(await r1.res.text(), 'chunk:https://dl.example.test/signed-v1.m4b:bytes=0-1023');
    assert.equal(absHits, 1);
    assert.equal(cdnHits, 1);
    assert.equal(redirectCacheSize(), 1);

    // 2. Second Range request jumps straight to signed host without touching ABS.
    const r2 = await absFileFetch(s, '/api/items/book1/file/1', 'GET', { range: 'bytes=1024-2047' });
    assert.ok('res' in r2);
    assert.equal(await r2.res.text(), 'chunk:https://dl.example.test/signed-v1.m4b:bytes=1024-2047');
    assert.equal(absHits, 1);
    assert.equal(cdnHits, 2);

    // 3. If signed host returns 403 (expired), fall back to absFetch and cache the new signed URL.
    expireFirst = true;
    signedVersion = 2;
    const r3 = await absFileFetch(s, '/api/items/book1/file/1', 'GET', { range: 'bytes=2048-3071' });
    assert.ok('res' in r3);
    assert.equal(r3.res.status, 206);
    assert.equal(await r3.res.text(), 'chunk:https://dl.example.test/signed-v2.m4b:bytes=2048-3071');
    assert.equal(absHits, 2);

    // 4. Subsequent request uses the refreshed signed-v2 URL directly.
    const r4 = await absFileFetch(s, '/api/items/book1/file/1', 'GET', { range: 'bytes=3072-4095' });
    assert.ok('res' in r4);
    assert.equal(await r4.res.text(), 'chunk:https://dl.example.test/signed-v2.m4b:bytes=3072-4095');
    assert.equal(absHits, 2);

    // 5. Cross-site redirect is rejected as badRedirect.
    const bad = await absFileFetch(s, '/api/items/bad/file/1', 'GET', {});
    assert.ok('badRedirect' in bad);
  } finally {
    globalThis.fetch = realFetch;
    clearRedirectCache();
  }
});

test('ebooks.ts caches /user/libraries for 12h, backs off polling intervals, and caps fillDetails to 100 at concurrency 2', async () => {
  resetLibrariesCache();
  resetSiloLimiter({ bgRate: 10_000, bgBurst: 1000 });
  assert.equal(quickIntervalMs(true), QUICK_EVERY_WS);
  assert.equal(QUICK_EVERY_WS, 15 * 60_000);
  assert.equal(quickIntervalMs(false), QUICK_EVERY_IDLE);
  assert.equal(QUICK_EVERY_IDLE, 5 * 60_000);

  const realFetch = globalThis.fetch;
  let libCalls = 0;
  let detailCalls = 0;
  let inflight = 0;
  let maxInflight = 0;

  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/user/libraries')) {
      libCalls++;
      return Response.json({ items: [{ id: 'l1', name: 'E-books', type: 'ebooks' }, { id: 'l2', name: 'Audio', type: 'audiobooks' }] });
    }
    if (url.includes('/catalog/items/')) {
      detailCalls++;
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      await new Promise((r) => setTimeout(r, 2));
      inflight--;
      return Response.json({ ebook: { publisher: 'Pub' } });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;

  try {
    // Libraries cached per profile for 12h.
    const l1 = await libraries(testKey);
    const l2 = await libraries(testKey);
    assert.deepEqual(l1, [{ id: 'l1', name: 'E-books' }]);
    assert.deepEqual(l2, l1);
    assert.equal(libCalls, 1);

    // Different profile fetches separately.
    await libraries({ ...testKey, profileId: 'prof-2' });
    assert.equal(libCalls, 2);

    // Queue 130 ebooks wanting details: one fillDetails cycle caps at 100 items and concurrency 2.
    const ins = db.prepare(
      `INSERT INTO books (id, library_id, title, author, genres, format, added_at, updated_at, first_seen_at, last_seen_at, detail_want)
       VALUES (?, 'silo:l1', ?, 'Author', '[]', 'ebook', 1, 1, 1, 1, 1)`,
    );
    for (let i = 0; i < 130; i++) ins.run(`eb-cap-${i}`, `Ebook ${i}`);

    const done = await fillDetails(testKey);
    assert.equal(done, 100);
    assert.equal(detailCalls, 100);
    assert.ok(maxInflight <= 2, `expected concurrency <= 2, saw ${maxInflight}`);

    const remaining = (db.prepare("SELECT count(*) n FROM books WHERE id LIKE 'eb-cap-%' AND detail_at IS NULL").get() as { n: number }).n;
    assert.equal(remaining, 30);
  } finally {
    globalThis.fetch = realFetch;
    resetLibrariesCache();
    resetSiloLimiter();
  }
});

test('workPlace skips ABS /api/me for ?for=audio, skips self for ?for=ebook, and caps live Silo v2 queries', async () => {
  clearMeCache();
  resetSiloLimiter();
  const s = seedSession('sess-wp', 'u-wp', 'wpuser');

  // Create one work with 1 audiobook + 10 e-book editions.
  const ins = db.prepare(
    `INSERT INTO books (id, library_id, title, author, genres, format, added_at, updated_at, first_seen_at, last_seen_at, work_key)
     VALUES (?, 'lib1', 'Shared Work', 'Author W', '[]', ?, ?, ?, ?, ?, 'wk-shared')`,
  );
  ins.run('aud-wp-1', 'audio', 1000, 1000, 1000, 1000);
  for (let i = 0; i < 10; i++) {
    ins.run(`eb-wp-${i}`, 'ebook', 2000 + i, 2000 + i, 2000 + i, 2000 + i);
  }

  const realFetch = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    fetched.push(url);
    if (url.includes('/bridge/books/silo-key')) {
      return Response.json({ connected: true, silo_url: 'https://silo.example.test', api_key: 'k-wp', profile_id: 'p-wp' });
    }
    if (url.endsWith('/api/me')) {
      return Response.json({
        mediaProgress: [{ libraryItemId: 'aud-wp-1', currentTime: 600, duration: 1200, progress: 0.5, isFinished: false, lastUpdate: 5000 }],
      });
    }
    if (url.includes('/ebooks/') && url.endsWith('/progress')) {
      return Response.json({ progress: null });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;

  try {
    // 1. for=audio with 10 ebooks and NO local ebook_progress: 0 ABS /api/me calls, at most 2 Silo v2 progress calls.
    await workPlace(s, 'aud-wp-1', 'audio');
    assert.equal(fetched.filter((u) => u.endsWith('/api/me')).length, 0);
    assert.equal(fetched.filter((u) => u.includes('/ebooks/')).length, 2);

    // 2. Seed local ebook_progress for one edition (eb-wp-7): live query hits ONLY eb-wp-7.
    fetched.length = 0;
    db.prepare(
      `INSERT INTO ebook_progress (abs_user_id, book_id, file_id, location, progress, updated_at)
       VALUES (?, 'eb-wp-7', 'f1', 'cfi1', 0.4, 6000)`,
    ).run(s.absUserId);

    const wpAudio = await workPlace(s, 'aud-wp-1', 'audio');
    assert.equal(wpAudio?.id, 'eb-wp-7');
    assert.equal(fetched.filter((u) => u.endsWith('/api/me')).length, 0);
    const ebCalls = fetched.filter((u) => u.includes('/ebooks/'));
    assert.equal(ebCalls.length, 1);
    assert.ok(ebCalls[0]!.includes('/ebooks/wp-7/progress'));

    // 3. for=ebook on eb-wp-7: skips re-fetching eb-wp-7 live, uses cached/live ABS /api/me, checks at most 2 other ebooks (since none of the others have local progress).
    fetched.length = 0;
    const wpEbook = await workPlace(s, 'eb-wp-7', 'ebook');
    assert.equal(wpEbook?.id, 'eb-wp-7'); // local mirror (updatedAt 6000) beats audio (5000)
    assert.equal(fetched.filter((u) => u.endsWith('/api/me')).length, 1);
    assert.equal(fetched.filter((u) => u.includes('/ebooks/wp-7/progress')).length, 0);
    assert.ok(fetched.filter((u) => u.includes('/ebooks/')).length <= 2);
  } finally {
    globalThis.fetch = realFetch;
    clearMeCache();
    resetSiloLimiter();
  }
});

test('covers.ts saves 800px master on fresh fetch and resizes smaller widths locally without hitting upstream', async () => {
  const png = await sharp({ create: { width: 900, height: 1200, channels: 3, background: { r: 60, g: 90, b: 140 } } }).png().toBuffer();
  let loads = 0;
  let gates = 0;
  const load = async () => {
    loads++;
    return new Response(new Uint8Array(png), { status: 200 });
  };
  const gate = () => {
    gates++;
    return null;
  };

  // 1. Requesting 160px fetches once and saves BOTH 800px master and 160px variant.
  const c160 = await cover('master-cov-1', 160, load, gate);
  assert.ok(Buffer.isBuffer(c160));
  assert.equal(loads, 1);
  assert.equal(gates, 1);
  assert.equal((await sharp(c160).metadata()).width, 160);
  const masterPath = join(dir, 'covers', '-1', `master-cov-1-${MASTER_WIDTH}.webp`);
  assert.ok(existsSync(masterPath), '800px master should be saved on disk');

  // 2. Requesting 320px and 480px resizes locally from the 800px master without calling load() or beforeFetch().
  const c320 = await cover('master-cov-1', 320, load, () => new Response(null, { status: 429 }));
  const c480 = await cover('master-cov-1', 480, load, () => new Response(null, { status: 429 }));
  assert.ok(Buffer.isBuffer(c320));
  assert.ok(Buffer.isBuffer(c480));
  assert.equal(loads, 1);
  assert.equal((await sharp(c320).metadata()).width, 320);
  assert.equal((await sharp(c480).metadata()).width, 480);

  // 3. Concurrent cold requests for different widths share a single upstream fetch.
  const [p160, p480] = await Promise.all([cover('master-cov-2', 160, load, gate), cover('master-cov-2', 480, load, gate)]);
  assert.ok(Buffer.isBuffer(p160));
  assert.ok(Buffer.isBuffer(p480));
  assert.equal(loads, 2);
});

test('fetchMissing batches into one POST /api/items/batch/get and removalCheckDue respects 12h check and syncCatalog windows', async () => {
  resetAbsLimiter();
  const s = seedSession('sess-cat', 'u-cat', 'catuser');
  const realFetch = globalThis.fetch;
  const requests: { url: string; method: string; body?: string }[] = [];

  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    requests.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });
    if (url.endsWith('/api/items/batch/get') && method === 'POST') {
      return Response.json({
        libraryItems: [
          {
            id: 'miss-1',
            libraryId: 'lib1',
            media: { metadata: { title: 'Missing One', authors: [{ name: 'Auth One' }], narrators: ['Narr One'] } },
          },
          {
            id: 'miss-2',
            libraryId: 'lib1',
            media: { metadata: { title: 'Missing Two', authorName: 'Auth Two' } },
          },
        ],
      });
    }
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch;

  try {
    await fetchMissing(s, ['miss-1', 'miss-2', 'eb-skip-me']);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.method, 'POST');
    assert.ok(requests[0]!.url.endsWith('/api/items/batch/get'));
    assert.deepEqual(JSON.parse(requests[0]!.body!), { libraryItemIds: ['miss-1', 'miss-2'] });
    assert.equal(getBook('miss-1')?.title, 'Missing One');
    assert.equal(getBook('miss-1')?.author, 'Auth One');
    assert.equal(getBook('miss-2')?.title, 'Missing Two');
  } finally {
    globalThis.fetch = realFetch;
  }

  // removalCheckDue: skips within 12h of last check or last syncCatalog, runs once both are >= 12h old.
  const now = 2_000_000_000_000;
  kvSet('catalog.removalCheck', String(now - 13 * 3600_000));
  kvSet('catalog.lastSync', JSON.stringify({ at: now - 13 * 3600_000 }));
  assert.equal(removalCheckDue(now), true);

  // Skip if syncCatalog ran 6 hours ago.
  kvSet('catalog.lastSync', JSON.stringify({ at: now - 6 * 3600_000 }));
  assert.equal(removalCheckDue(now), false);

  // Skip if removalCheck ran 6 hours ago even if syncCatalog is old.
  kvSet('catalog.lastSync', JSON.stringify({ at: now - 20 * 3600_000 }));
  kvSet('catalog.removalCheck', String(now - 6 * 3600_000));
  assert.equal(removalCheckDue(now), false);
});
