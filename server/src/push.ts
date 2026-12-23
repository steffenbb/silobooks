// Push notifications: "a new book by someone you follow", sent to each device a reader
// turned them on for, also when the app is closed. Keys (VAPID) are made once and kept
// in the database, the private one sealed like the stored Silo tokens.

// web-push 4 is an ES module with named exports only (no default export).
import { generateVAPIDKeys, sendNotification, setVapidDetails, WebPushError } from 'web-push';
import { config } from './config.ts';
import { db, kvGet, kvSet } from './db.ts';
import { seal, open } from './crypto.ts';
import { followedNew } from './social.ts';
import { errText, logger } from './log.ts';
import { sleep } from './util.ts';

const log = logger('push');

function keys(): { publicKey: string; privateKey: string } {
  const stored = kvGet('push.vapid');
  if (stored) {
    const k = JSON.parse(stored) as { publicKey: string; privateKey: string };
    return { publicKey: k.publicKey, privateKey: open(k.privateKey) };
  }
  const k = generateVAPIDKeys();
  kvSet('push.vapid', JSON.stringify({ publicKey: k.publicKey, privateKey: seal(k.privateKey) }));
  return k;
}

let ready = false;
function setup() {
  if (ready) return;
  const k = keys();
  // The contact Push services see: the app's own address, nobody's personal details.
  setVapidDetails(config.vapidSubject, k.publicKey, k.privateKey);
  ready = true;
}

export function publicKey(): string {
  return keys().publicKey;
}

export interface PushSub {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export function subscribe(userId: string, sub: PushSub, lang: string) {
  db.prepare(
    `INSERT INTO push_subs (endpoint, abs_user_id, p256dh, auth, lang, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET abs_user_id = excluded.abs_user_id, p256dh = excluded.p256dh, auth = excluded.auth, lang = excluded.lang`,
  ).run(sub.endpoint, userId, sub.keys.p256dh, sub.keys.auth, lang === 'en' ? 'en' : 'da', Date.now());
  // Keep at most 20 devices per reader (oldest pruned) to prevent amplification abuse.
  db.prepare(
    `DELETE FROM push_subs WHERE abs_user_id = ? AND endpoint NOT IN (
       SELECT endpoint FROM push_subs WHERE abs_user_id = ? ORDER BY created_at DESC LIMIT 20
     )`,
  ).run(userId, userId);
  // From now on: books added before this are not news.
  db.prepare('INSERT OR IGNORE INTO push_state (abs_user_id, follows_at) VALUES (?, ?)').run(userId, Date.now());
}

export function unsubscribe(endpoint: string) {
  db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(endpoint);
}

export function isSubscribed(userId: string, endpoint: string) {
  return !!db.prepare('SELECT 1 FROM push_subs WHERE abs_user_id = ? AND endpoint = ?').get(userId, endpoint);
}

type Msg = { title: string; body: string; url: string; tag: string; image?: string };

/** Send to every device of a reader. Devices the push service no longer knows are forgotten. */
export async function sendTo(userId: string, msg: (lang: 'da' | 'en') => Msg): Promise<number> {
  setup();
  const subs = db.prepare('SELECT endpoint, p256dh, auth, lang FROM push_subs WHERE abs_user_id = ?').all(userId) as { endpoint: string; p256dh: string; auth: string; lang: 'da' | 'en' }[];
  let sent = 0;
  for (const s of subs) {
    try {
      await sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(msg(s.lang)), { TTL: 24 * 3600, urgency: 'low' });
      sent++;
    } catch (e) {
      const code = e instanceof WebPushError ? e.statusCode : undefined;
      if (code === 404 || code === 410) unsubscribe(s.endpoint);
      else log.warn(`push failed (${code ?? '?'}): ${errText(e)}`);
    }
  }
  return sent;
}

const T = {
  da: { one: (name: string) => `Ny bog fra ${name}`, many: (n: number) => `${n} nye bøger fra dem, du følger`, open: 'Se dem i Mine bøger' },
  en: { one: (name: string) => `New book from ${name}`, many: (n: number) => `${n} new books from people you follow`, open: 'See them in My books' },
};

/** New books by authors, series and narrators people follow, since they were last told. */
async function tellAboutFollows() {
  const users = db.prepare('SELECT DISTINCT s.abs_user_id u, coalesce(p.follows_at, 0) at FROM push_subs s LEFT JOIN push_state p ON p.abs_user_id = s.abs_user_id').all() as { u: string; at: number }[];
  for (const { u, at } of users) {
    const fresh = followedNew(u, 20).filter((b) => (b.addedAt ?? 0) > at);
    if (!fresh.length) continue;
    const first = fresh[0]!;
    const sent = await sendTo(u, (lang) =>
      fresh.length === 1
        ? { title: T[lang].one(first.because.name), body: first.title, url: `/book/${encodeURIComponent(first.id)}`, tag: 'follows', image: `/api/cover/${encodeURIComponent(first.id)}?w=480` }
        : { title: T[lang].many(fresh.length), body: fresh.slice(0, 3).map((b) => b.title).join(' · '), url: '/library?tab=follows', tag: 'follows' },
    );
    db.prepare('INSERT INTO push_state (abs_user_id, follows_at) VALUES (?, ?) ON CONFLICT(abs_user_id) DO UPDATE SET follows_at = excluded.follows_at').run(u, Date.now());
    if (sent) log.info(`told a reader about ${fresh.length} new book(s) from follows`);
  }
}

export function startPushJob() {
  void (async () => {
    await sleep(3 * 60_000);
    for (;;) {
      await tellAboutFollows().catch((e) => log.warn(`follows push: ${errText(e)}`));
      await sleep(30 * 60_000);
    }
  })();
}
