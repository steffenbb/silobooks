/**
 * Push wiring end to end against web-push itself: VAPID keys are made and stored,
 * the payload is encrypted for the subscription, and the request carries the
 * VAPID auth, TTL and urgency we ask for. Only the network (node:https) is mocked.
 * Push services answering 404/410 make us forget the device; other errors don't.
 * Run with --experimental-test-module-mocks (see package.json).
 */
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'bh-push-'));
process.env.DATA_DIR = dir;
process.env.ABS_URL = 'https://abs.example.test';
process.env.VAPID_SUBJECT = 'https://books.example.test';

type Sent = { options: { hostname: string; path: string; method: string; headers: Record<string, string | number> }; body: Buffer };
const sent: Sent[] = [];
let answer = 201;

/** A stand-in for https.request: records what web-push sends and answers with `answer`. */
function request(options: Sent['options'], onResponse: (res: EventEmitter & { statusCode: number; headers: object }) => void) {
  const req = new EventEmitter() as EventEmitter & { write: (b: Buffer) => void; end: () => void; destroy: (e?: Error) => void };
  const chunks: Buffer[] = [];
  req.write = (b) => void chunks.push(Buffer.from(b));
  req.destroy = (e) => void (e && req.emit('error', e));
  req.end = () => {
    sent.push({ options, body: Buffer.concat(chunks) });
    const res = Object.assign(new EventEmitter(), { statusCode: answer, headers: {} });
    setImmediate(() => {
      onResponse(res);
      res.emit('end');
    });
  };
  return req;
}
// Keep the rest of node:https (web-push's proxy agent imports Agent); only request is faked.
const { default: _d, ...realHttps } = await import('node:https');
mock.module('node:https', { defaultExport: { ...https, request }, namedExports: { ...realHttps, request } });

const { db, kvGet } = await import('../src/db.ts');
const push = await import('../src/push.ts');

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const b64url = (b: Buffer) => b.toString('base64url');
function device(endpoint: string) {
  const ecdh = createECDH('prime256v1');
  return { endpoint, keys: { p256dh: b64url(ecdh.generateKeys()), auth: b64url(randomBytes(16)) } };
}
const subs = (user: string) => (db.prepare('SELECT count(*) n FROM push_subs WHERE abs_user_id = ?').get(user) as { n: number }).n;
const msg = (lang: 'da' | 'en') => ({ title: lang === 'en' ? 'New book' : 'Ny bog', body: 'Title', url: '/book/1', tag: 'follows' });

test('VAPID keys are made once and the private key is stored sealed', () => {
  const pub = push.publicKey();
  assert.match(pub, /^[A-Za-z0-9_-]{87}$/, 'uncompressed P-256 public key, base64url');
  assert.equal(push.publicKey(), pub, 'stable');
  const stored = JSON.parse(kvGet('push.vapid')!) as { publicKey: string; privateKey: string };
  assert.equal(stored.publicKey, pub);
  assert.doesNotMatch(stored.privateKey, /^[A-Za-z0-9_-]{43}$/, 'private key not stored in the clear');
});

test('sendTo sends an encrypted, VAPID-signed push with our TTL and urgency', async () => {
  push.subscribe('reader-1', device('https://fcm.googleapis.com/fcm/send/abc'), 'en');
  sent.length = 0;
  answer = 201;
  assert.equal(await push.sendTo('reader-1', msg), 1);
  assert.equal(sent.length, 1);
  const { options, body } = sent[0]!;
  assert.equal(options.method, 'POST');
  assert.equal(options.hostname, 'fcm.googleapis.com');
  assert.equal(options.path, '/fcm/send/abc');
  const h = options.headers;
  assert.equal(String(h.TTL), String(24 * 3600));
  assert.equal(h.Urgency, 'low');
  assert.equal(h['Content-Encoding'], 'aes128gcm');
  assert.match(String(h.Authorization), new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${push.publicKey()}$`));
  const jwt = JSON.parse(Buffer.from(String(h.Authorization).split('.')[1]!, 'base64url').toString()) as { aud: string; sub: string };
  assert.equal(jwt.aud, 'https://fcm.googleapis.com');
  assert.equal(jwt.sub, 'https://books.example.test');
  assert.ok(body.length > 0, 'encrypted payload');
  assert.ok(!body.includes(Buffer.from('New book')), 'payload is not sent in the clear');
});

test('a gone device (410/404) is forgotten; other failures keep it', async () => {
  push.subscribe('reader-2', device('https://updates.push.services.mozilla.com/wpush/v2/gone'), 'da');
  answer = 500;
  assert.equal(await push.sendTo('reader-2', msg), 0);
  assert.equal(subs('reader-2'), 1, 'kept after a server error');
  answer = 410;
  assert.equal(await push.sendTo('reader-2', msg), 0);
  assert.equal(subs('reader-2'), 0, 'forgotten after 410');
  push.subscribe('reader-2', device('https://web.push.apple.com/gone-too'), 'da');
  answer = 404;
  await push.sendTo('reader-2', msg);
  assert.equal(subs('reader-2'), 0, 'forgotten after 404');
});
