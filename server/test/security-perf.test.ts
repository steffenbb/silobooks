import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Hono } from 'hono';
import sharp from 'sharp';

const dir = mkdtempSync(join(tmpdir(), 'bh-secperf-'));
process.env.DATA_DIR = dir;
process.env.ABS_URL = 'https://abs.example.test';
process.env.SESSION_SECRET = 'test-secret-0123456789abcdef0123456789abcdef';

const { db } = await import('../src/db.ts');
const { browse, getBooks } = await import('../src/catalog.ts');
const { subscribe } = await import('../src/push.ts');
const { cover, sweepCovers } = await import('../src/covers.ts');
const { RateLimiter, clientIp, rateLimit } = await import('../src/ratelimit.ts');
const { APP_CSP, isSafePushEndpoint, sameSite, sanitizeProxyHeaders, securityHeaders } = await import('../src/security.ts');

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
    subscribe('u-cap', { endpoint: `https://fcm.googleapis.com/fcm/send/${i}`, keys: { p256dh: 'k', auth: 'a' } }, 'da');
  }
  const count = (db.prepare('SELECT count(*) AS n FROM push_subs WHERE abs_user_id = ?').get('u-cap') as { n: number }).n;
  assert.equal(count, 20);
});

test('sweepCovers runs asynchronously without throwing on empty dir', async () => {
  await assert.doesNotReject(() => sweepCovers());
});

test('RateLimiter enforces limits, computes Retry-After, resets after window, and caps maxEntries', () => {
  let now = 1_000_000;
  const rl = new RateLimiter({ max: 2, windowMs: 10_000, maxEntries: 3, pruneIntervalMs: 0, now: () => now });

  assert.equal(rl.check('ip-1').ok, true);
  assert.equal(rl.check('ip-1').remaining, 0);

  const blocked = rl.check('ip-1');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.retryAfterSec, 10);

  // Halfway through the window, Retry-After decreases accordingly.
  now += 4_200;
  assert.equal(rl.check('ip-1').retryAfterSec, 6);

  // Other keys remain unaffected.
  assert.equal(rl.check('ip-2').ok, true);
  assert.equal(rl.check('ip-3').ok, true);
  assert.equal(rl.size, 3);

  // Adding a 4th key respects maxEntries cap (evicts oldest).
  assert.equal(rl.check('ip-4').ok, true);
  assert.equal(rl.size, 3);

  // Advancing past the window resets counters and lets prune() clear expired entries.
  now += 15_000;
  assert.equal(rl.prune(), 3);
  assert.equal(rl.size, 0);
  assert.equal(rl.check('ip-1').ok, true);
});

test('rateLimit Hono middleware returns 429 with Retry-After and extracts client IP cleanly', async () => {
  let now = 5_000_000;
  const rl = new RateLimiter({ max: 2, windowMs: 60_000, pruneIntervalMs: 0, now: () => now });
  const app = new Hono();
  app.post('/limited', rateLimit(rl, clientIp), (c) => c.json({ ok: true, ip: clientIp(c) }));

  // X-Forwarded-For uses the first IP entry.
  const r1 = await app.request('/limited', { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.5, 10.0.0.1' } });
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { ok: true, ip: '203.0.113.5' });

  const r2 = await app.request('/limited', { method: 'POST', headers: { 'x-real-ip': '203.0.113.5' } });
  assert.equal(r2.status, 200);

  // 3rd request from the same IP is rate limited with 429 + Retry-After.
  now += 15_000;
  const r3 = await app.request('/limited', { method: 'POST', headers: { 'x-real-ip': '203.0.113.5' } });
  assert.equal(r3.status, 429);
  assert.equal(r3.headers.get('retry-after'), '45');
  assert.deepEqual(await r3.json(), { error: 'rate_limited', retryAfter: 45 });

  // Fallback IP 'local' works when no proxy headers exist.
  const rLocal = await app.request('/limited', { method: 'POST' });
  assert.equal(rLocal.status, 200);
  assert.deepEqual(await rLocal.json(), { ok: true, ip: 'local' });

  // After window expires, the previously blocked IP succeeds again.
  now += 46_000;
  const r4 = await app.request('/limited', { method: 'POST', headers: { 'x-real-ip': '203.0.113.5' } });
  assert.equal(r4.status, 200);
});

test('securityHeaders sets app-wide CSP & HSTS without overwriting stricter proxy sandbox CSP', async () => {
  const app = new Hono();
  app.use('*', securityHeaders());
  app.get('/page', (c) => c.html('<h1>hi</h1>'));
  app.get('/api/proxy', () => {
    const headers = new Headers({ 'content-type': 'text/html' });
    sanitizeProxyHeaders(headers);
    return new Response('<b>x</b>', { status: 200, headers });
  });

  // Plain HTTP app response: gets APP_CSP + X-Frame-Options, no HSTS.
  const httpRes = await app.request('http://books.example.com/page');
  assert.equal(httpRes.headers.get('content-security-policy'), APP_CSP);
  assert.equal(httpRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(httpRes.headers.get('referrer-policy'), 'same-origin');
  assert.equal(httpRes.headers.get('x-frame-options'), 'DENY');
  assert.equal(httpRes.headers.get('strict-transport-security'), null);

  // HTTPS via X-Forwarded-Proto gets HSTS.
  const fwdHttps = await app.request('http://books.example.com/page', { headers: { 'x-forwarded-proto': 'https' } });
  assert.equal(fwdHttps.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');

  // Direct https:// URL gets HSTS.
  const directHttps = await app.request('https://books.example.com/page');
  assert.equal(directHttps.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');

  // Sandboxed proxy response retains its stricter CSP.
  const proxyRes = await app.request('https://books.example.com/api/proxy');
  assert.equal(proxyRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(proxyRes.headers.get('content-type'), 'application/octet-stream');
  assert.equal(proxyRes.headers.get('x-frame-options'), null);
});

test('sameSite handles multi-label public suffixes strictly while matching same-site subdomains', () => {
  // Normal registrable domains match across subdomains.
  assert.equal(sameSite('app.example.com', 'api.example.com'), true);
  assert.equal(sameSite('ab.x.xyz', 'dl.x.xyz'), true);
  assert.equal(sameSite('APP.Example.COM.', 'api.example.com'), true);

  // Distinct sites on multi-label public suffixes MUST NOT match.
  assert.equal(sameSite('a.fly.dev', 'b.fly.dev'), false);
  assert.equal(sameSite('a.co.uk', 'b.co.uk'), false);
  assert.equal(sameSite('a.org.uk', 'b.org.uk'), false);
  assert.equal(sameSite('a.com.au', 'b.com.au'), false);
  assert.equal(sameSite('a.vercel.app', 'b.vercel.app'), false);
  assert.equal(sameSite('a.netlify.app', 'b.netlify.app'), false);
  assert.equal(sameSite('a.github.io', 'b.github.io'), false);
  assert.equal(sameSite('a.pages.dev', 'b.pages.dev'), false);
  assert.equal(sameSite('a.workers.dev', 'b.workers.dev'), false);
  assert.equal(sameSite('a.herokuapp.com', 'b.herokuapp.com'), false);
  assert.equal(sameSite('a.railway.app', 'b.railway.app'), false);
  assert.equal(sameSite('a.up.railway.app', 'b.up.railway.app'), false);
  assert.equal(sameSite('a.duckdns.org', 'b.duckdns.org'), false);
  assert.equal(sameSite('a.ts.net', 'b.ts.net'), false);

  // Subdomains of the same tenant under a multi-label public suffix DO match.
  assert.equal(sameSite('cdn.shop.co.uk', 'www.shop.co.uk'), true);
  assert.equal(sameSite('dl.myapp.fly.dev', 'ab.myapp.fly.dev'), true);
  assert.equal(sameSite('dl.myapp.up.railway.app', 'ab.myapp.up.railway.app'), true);

  // Bare public suffixes, IPs, and localhost never match.
  assert.equal(sameSite('fly.dev', 'a.fly.dev'), false);
  assert.equal(sameSite('co.uk', 'co.uk'), false);
  assert.equal(sameSite('up.railway.app', 'up.railway.app'), false);
  assert.equal(sameSite('1.2.3.4', '5.6.3.4'), false);
  assert.equal(sameSite('localhost', 'localhost'), false);
});

test('isSafePushEndpoint allows known push vendors and PUSH_ALLOWED_HOSTS while rejecting arbitrary/private hosts', () => {
  const prev = process.env.PUSH_ALLOWED_HOSTS;
  delete process.env.PUSH_ALLOWED_HOSTS;
  try {
    // Known Web Push vendors
    assert.equal(isSafePushEndpoint('https://fcm.googleapis.com/fcm/send/abc'), true);
    assert.equal(isSafePushEndpoint('https://android.googleapis.com/gcm/send/abc'), true);
    assert.equal(isSafePushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/abc'), true);
    assert.equal(isSafePushEndpoint('https://eu.push.services.mozilla.com/wpush/v2/abc'), true);
    assert.equal(isSafePushEndpoint('https://web.push.apple.com/Q123'), true);
    assert.equal(isSafePushEndpoint('https://wns2-bl2p.notify.windows.com/w/?token=xyz'), true);

    // Reject arbitrary domains, lookalikes, and bare suffix domains
    assert.equal(isSafePushEndpoint('https://evil.example.com/push'), false);
    assert.equal(isSafePushEndpoint('https://evilpush.apple.com/push'), false);
    assert.equal(isSafePushEndpoint('https://push.apple.com/push'), false);
    assert.equal(isSafePushEndpoint('https://notify.windows.com/push'), false);

    // Reject non-HTTPS, non-443 ports, credentials, and private/loopback/local hosts
    assert.equal(isSafePushEndpoint('http://fcm.googleapis.com/fcm/send/abc'), false);
    assert.equal(isSafePushEndpoint('https://fcm.googleapis.com:8443/fcm/send/abc'), false);
    assert.equal(isSafePushEndpoint('https://user:pass@fcm.googleapis.com/fcm/send/abc'), false);
    assert.equal(isSafePushEndpoint('https://127.0.0.1/push'), false);
    assert.equal(isSafePushEndpoint('https://169.254.169.254/latest/meta-data/'), false);
    assert.equal(isSafePushEndpoint('https://[::1]/push'), false);
    assert.equal(isSafePushEndpoint('https://localhost/push'), false);
    assert.equal(isSafePushEndpoint('https://push.internal/push'), false);

    // PUSH_ALLOWED_HOSTS opt-in supports exact hosts and wildcard/dot suffixes
    process.env.PUSH_ALLOWED_HOSTS = 'push.custom.example, *.push.corp.example, .relay.myorg.example, localhost, 127.0.0.1';
    assert.equal(isSafePushEndpoint('https://push.custom.example/sub/1'), true);
    assert.equal(isSafePushEndpoint('https://eu.push.corp.example/sub/1'), true);
    assert.equal(isSafePushEndpoint('https://push.corp.example/sub/1'), false);
    assert.equal(isSafePushEndpoint('https://edge.relay.myorg.example/sub/1'), true);
    assert.equal(isSafePushEndpoint('https://other.example.com/sub/1'), false);
    // Local/IP hosts remain blocked even if configured in PUSH_ALLOWED_HOSTS
    assert.equal(isSafePushEndpoint('https://localhost/sub/1'), false);
    assert.equal(isSafePushEndpoint('https://127.0.0.1/sub/1'), false);
  } finally {
    if (prev === undefined) delete process.env.PUSH_ALLOWED_HOSTS;
    else process.env.PUSH_ALLOWED_HOSTS = prev;
  }
});

test('cover beforeFetch rate-limits cache misses while cached hits remain unlimited', async () => {
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 20, g: 40, b: 80 } } }).png().toBuffer();
  let loads = 0;
  let gateCalls = 0;

  // 1. Blocked cache miss returns 429 without calling upstream load().
  const blocked = await cover(
    'rl-cover-1',
    160,
    async () => {
      loads++;
      return new Response(new Uint8Array(png), { status: 200 });
    },
    () => {
      gateCalls++;
      return new Response(null, { status: 429, headers: { 'retry-after': '12' } });
    },
  );
  assert.ok(blocked instanceof Response);
  assert.equal(blocked.status, 429);
  assert.equal(loads, 0);
  assert.equal(gateCalls, 1);

  // 2. Allowed cache miss fetches and caches to disk.
  const first = await cover(
    'rl-cover-1',
    160,
    async () => {
      loads++;
      return new Response(new Uint8Array(png), { status: 200 });
    },
    () => {
      gateCalls++;
      return null;
    },
  );
  assert.ok(Buffer.isBuffer(first));
  assert.equal(loads, 1);
  assert.equal(gateCalls, 2);

  // 3. Subsequent cached hit bypasses beforeFetch and load completely.
  const cached = await cover(
    'rl-cover-1',
    160,
    async () => {
      loads++;
      return new Response(new Uint8Array(png), { status: 200 });
    },
    () => {
      gateCalls++;
      return new Response(null, { status: 429 });
    },
  );
  assert.ok(Buffer.isBuffer(cached));
  assert.equal(loads, 1);
  assert.equal(gateCalls, 2);
});
