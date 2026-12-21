import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.DATA_DIR = (await import('node:fs')).mkdtempSync('/tmp/bha-');
process.env.ABS_URL = 'https://abs.test';
const { db } = await import('../src/db.ts');
const { seal } = await import('../src/crypto.ts');
const { absFetch, loadSession } = await import('../src/abs.ts');

test('parallel requests share one token refresh and nobody is logged out', async () => {
  db.prepare(
    `INSERT INTO sessions (id, abs_user_id, username, access_token, refresh_token, default_library_id, created_at, last_seen_at)
     VALUES ('s1', 'u1', 'reader', ?, ?, NULL, 0, 0)`,
  ).run(seal('old'), seal('r1'));
  let valid = 'old';
  let refreshes = 0;
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    await new Promise((r) => setTimeout(r, 5));
    if (url.endsWith('/auth/refresh')) {
      const rt = (init?.headers as Record<string, string>)['x-refresh-token'];
      // Refresh tokens rotate: the old one works once.
      if (rt !== `r${refreshes + 1}`) return new Response('no', { status: 401 });
      refreshes++;
      valid = `new${refreshes}`;
      return Response.json({ user: { accessToken: valid, refreshToken: `r${refreshes + 1}` } });
    }
    const auth = (init?.headers as Record<string, string>).Authorization;
    return auth === `Bearer ${valid}` ? Response.json({ ok: true }) : new Response('expired', { status: 401 });
  }) as typeof fetch;
  try {
    valid = 'expired';
    // Five requests, each with its own copy of the session, as the server loads it per request.
    const results = await Promise.all([0, 1, 2, 3, 4].map(async (i) => {
      if (i >= 3) await new Promise((r) => setTimeout(r, 40)); // late ones arrive after the refresh finished
      return (await absFetch(loadSession('s1')!, '/api/me')).status;
    }));
    assert.deepEqual(results, [200, 200, 200, 200, 200]);
    assert.equal(refreshes, 1);
  } finally {
    globalThis.fetch = real;
  }
});
