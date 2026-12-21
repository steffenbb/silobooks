import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.DATA_DIR = (await import('node:fs')).mkdtempSync('/tmp/bhss-');
const { db } = await import('../src/db.ts');
const ss = await import('../src/siloSession.ts');

// A fake Silo: login, refresh (rotating), profiles, logout
let n = 0;
const calls: string[] = [];
let refreshOk = true;
globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
  const path = String(url).replace(/^.*\/api\/v2/, '');
  calls.push(`${init.method ?? 'GET'} ${path}`);
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (path === '/auth/login') {
    const b = JSON.parse(String(init.body));
    return b.password === 'right' ? json(200, { access_token: `a${++n}`, refresh_token: `r${n}`, expires_in: 900, user: {} }) : json(401, {});
  }
  if (path === '/auth/refresh') return refreshOk ? json(200, { access_token: `a${++n}`, refresh_token: `r${n}`, expires_in: 900 }) : json(401, {});
  if (path === '/profiles') return json(200, { items: [{ id: 'kid' }, { id: 7, is_primary: true }] });
  if (path === '/auth/logout') return new Response(null, { status: 204 });
  return json(404, {});
}) as typeof fetch;

test('a wrong password opens nothing', async () => {
  assert.deepEqual(await ss.connectSilo('u1', 'reader', 'wrong'), { ok: false, error: 'invalid' });
  assert.equal(ss.hasSiloSession('u1'), false);
});

test('a session is kept sealed and acts as the primary profile', async () => {
  assert.deepEqual(await ss.connectSilo('u1', 'reader', 'right'), { ok: true });
  const row = db.prepare('SELECT * FROM silo_sessions').get() as { refresh_token: string; access_token: string };
  assert.ok(!row.refresh_token.includes('r1') && !row.access_token.includes('a1'));
  const k = await ss.sessionKey('u1');
  assert.equal(k?.apiKey, 'a1');
  assert.equal(k?.profileId, '7');
  // The TrackHyggeren key's profile wins
  assert.equal((await ss.sessionKey('u1', 'p9'))?.profileId, 'p9');
});

test('an expired access token is renewed once, with the rotated refresh token', async () => {
  db.prepare('UPDATE silo_sessions SET access_until = 0').run();
  const [a, b] = await Promise.all([ss.sessionKey('u1'), ss.sessionKey('u1')]);
  assert.equal(a?.apiKey, 'a2');
  assert.equal(b?.apiKey, 'a2');
  assert.equal(calls.filter((c) => c === 'POST /auth/refresh').length, 1);
});

test('a session Silo ended is forgotten; signing in again signs the old one out', async () => {
  refreshOk = false;
  assert.equal(await ss.sessionKey('u1', null, true), null);
  assert.equal(ss.hasSiloSession('u1'), false);
  refreshOk = true;
  await ss.connectSilo('u1', 'reader', 'right');
  calls.length = 0;
  await ss.connectSilo('u1', 'reader', 'right');
  assert.ok(calls.includes('POST /auth/logout'));
  await ss.disconnectSilo('u1');
  assert.equal(ss.hasSiloSession('u1'), false);
});
