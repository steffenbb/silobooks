/**
 * What BookHyggeren asks TrackHyggeren for, on a reader's behalf: their friends there,
 * book recommendations between friends, scores, books they finished before this app,
 * and (nightly, for everyone) the films and series made from books and the authors who
 * are TMDB people. TrackHyggeren keeps friends and recommendations; we only relay.
 */
import { Hono } from 'hono';
import { config } from './config.ts';
import { db, kvGet, kvSet } from './db.ts';
import { getBook, search } from './catalog.ts';
import { errText, logger } from './log.ts';
import { thFetch } from './th.ts';
import { bookPayload } from './trackhyggeren.ts';
import { authorKeys } from './works.ts';
import { sleep } from './util.ts';
import type { Session } from './abs.ts';

const log = logger('th-bridge');
const enabled = () => !!(config.trackhyggerenUrl && config.trackhyggerenSecret);

/** The name TrackHyggeren knows the reader by. */
function siloName(s: Session) {
  const r = db.prepare('SELECT username, login_name FROM known_readers WHERE abs_user_id = ?').get(s.absUserId) as { username: string; login_name: string | null } | undefined;
  return r?.username ?? s.username;
}

async function thJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await thFetch(path, { ...init, timeoutMs: 15_000, headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) } });
  if (!res.ok) throw Object.assign(new Error(`TrackHyggeren ${path.split('?')[0]}: HTTP ${res.status}`), { status: res.status });
  return (await res.json()) as T;
}

/** Short memory per reader, so moving between screens does not ask TrackHyggeren every time. */
const memo = new Map<string, { at: number; v: unknown }>();
async function remember<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.v as T;
  const v = await load();
  memo.set(key, { at: Date.now(), v });
  if (memo.size > 2000) memo.delete(memo.keys().next().value!);
  return v;
}
const forget = (prefix: string) => {
  for (const k of memo.keys()) if (k.startsWith(prefix)) memo.delete(k);
};

/** One of our books for a book TrackHyggeren names: by our id when it came from us, else by title and author. */
function ourBook(b: { id?: string | null; title: string; author?: string | null }) {
  if (b.id) {
    const card = getBook(b.id);
    if (card) return card;
  }
  const q = `${b.title} ${(b.author ?? '').split(',')[0]}`.trim();
  const hit = search(q, 3).results[0];
  if (!hit) return null;
  // Only a real match: the title must agree (search is forgiving)
  const norm = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return norm(hit.title).startsWith(norm(b.title).slice(0, 24)) || norm(b.title).startsWith(norm(hit.title).slice(0, 24)) ? getBook(hit.id) : null;
}

/** The id TrackHyggeren files a book under (an e-book under its audiobook, as progress does). */
const reportId = (id: string) => (bookPayload(id) as { id: string } | null)?.id ?? id;

// ---------------- routes (signed-in readers) ----------------

export const bridge = new Hono<{ Variables: { session: Session } }>();

bridge.use('*', async (c, next) => {
  if (!enabled()) return c.json({ error: 'TrackHyggeren not connected' }, 503);
  try {
    await next();
  } catch (e) {
    log.warn(`${c.req.path}: ${errText(e)}`);
    return c.json({ error: 'trackhyggeren' }, (e as { status?: number }).status === 404 ? 404 : 502);
  }
});

interface Friend {
  id: number;
  name: string;
  avatar: string | null;
  has_book_app: boolean;
}

bridge.get('/friends', async (c) => {
  const s = c.get('session');
  const name = siloName(s);
  const r = await remember(`friends:${s.absUserId}`, 300_000, () => thJson<{ friends: Friend[] }>(`/bridge/books/friends?user=${encodeURIComponent(name)}`));
  return c.json(r);
});

bridge.post('/books/:id/recommend', async (c) => {
  const s = c.get('session');
  const body = await c.req.json<{ to?: number[]; note?: string }>().catch(() => ({}) as { to?: number[]; note?: string });
  const book = bookPayload(c.req.param('id'));
  const to = (body.to ?? []).filter((x) => Number.isInteger(x)).slice(0, 20);
  if (!book || !to.length) return c.json({ error: 'bad request' }, 400);
  const note = (body.note ?? '').trim().slice(0, 200);
  let sent = 0;
  let already = 0;
  for (const id of to) {
    const res = await thFetch('/bridge/books/recommend', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ silo_username: siloName(s), to_user_id: id, book, note }),
      timeoutMs: 15_000,
    });
    if (res.ok) sent++;
    else if (res.status === 409) already++;
    else throw Object.assign(new Error(`recommend: HTTP ${res.status}`), { status: res.status });
  }
  return c.json({ sent, already });
});

interface Rec {
  id: number;
  from: { id: number; name: string };
  note: string | null;
  created_at: number;
  book: { id: string | null; title: string; author: string | null; isbn: string | null };
}

bridge.get('/recommendations', async (c) => {
  const s = c.get('session');
  const r = await remember(`recs:${s.absUserId}`, 120_000, () => thJson<{ items: Rec[] }>(`/bridge/books/recommendations?user=${encodeURIComponent(siloName(s))}`));
  const items = r.items
    .map((x) => ({ id: x.id, from: x.from, note: x.note, created_at: x.created_at, book: ourBook(x.book) }))
    .filter((x) => x.book);
  return c.json({ items });
});

bridge.post('/recommendations/:id/dismiss', async (c) => {
  const s = c.get('session');
  await thJson(`/bridge/books/recommendations/${encodeURIComponent(c.req.param('id'))}/dismiss`, { method: 'POST', body: JSON.stringify({ silo_username: siloName(s) }) });
  forget(`recs:${s.absUserId}`);
  return c.json({ ok: true });
});

/** Your score for a book (0–10) and your friends'. Yours is kept here too, so it shows at once. */
bridge.get('/books/:id/ratings', async (c) => {
  const s = c.get('session');
  const id = c.req.param('id');
  const mine = db.prepare('SELECT score FROM th_ratings WHERE abs_user_id = ? AND book_id = ?').get(s.absUserId, id) as { score: number | null } | undefined;
  const rid = reportId(id);
  const r = await remember(`ratings:${s.absUserId}:${rid}`, 300_000, () =>
    thJson<{ ratings: Record<string, { mine: number | null; friends: { name: string; score: number }[] }> }>(
      `/bridge/books/ratings?user=${encodeURIComponent(siloName(s))}&book_ids=${encodeURIComponent(rid)}`,
    ),
  ).catch(() => ({ ratings: {} as Record<string, { mine: number | null; friends: { name: string; score: number }[] }> }));
  const there = r.ratings[rid];
  return c.json({ mine: mine?.score ?? there?.mine ?? null, friends: there?.friends ?? [] });
});

/** Books finished in TrackHyggeren, also before this app existed: as our books where we have them. */
export async function finishedElsewhere(s: Session) {
  return remember(`finished:${s.absUserId}`, 6 * 3600_000, async () => {
    const r = await thJson<{ items: { book_id: string | null; title: string; author: string | null; isbn: string | null; finished_at: number }[] }>(
      `/bridge/books/finished?user=${encodeURIComponent(siloName(s))}`,
    );
    const out: { book: NonNullable<ReturnType<typeof getBook>>; finished_at: number }[] = [];
    const seen = new Set<string>();
    for (const x of r.items.slice(0, 1000)) {
      const b = ourBook({ id: x.book_id, title: x.title, author: x.author });
      if (b && !seen.has(b.id)) {
        seen.add(b.id);
        out.push({ book: b, finished_at: x.finished_at });
      }
    }
    return out;
  });
}

bridge.get('/finished', async (c) => c.json({ items: await finishedElsewhere(c.get('session')) }));

/** The people this reader follows in TrackHyggeren (actors, directors), if they use it. */
bridge.get('/people', async (c) => {
  const s = c.get('session');
  const name = encodeURIComponent(siloName(s));
  const r = await remember(`people:${s.absUserId}`, 600_000, async () => {
    const a = await thJson<{ active: boolean; follows: number }>(`/bridge/people/active?user=${name}`);
    if (!a.active || !a.follows) return { active: a.active, people: [] };
    const p = await thJson<{ people: { tmdb_id: number; name: string; image: string | null; department: string; url: string }[] }>(`/bridge/people/follows?user=${name}`);
    return { active: true, people: p.people };
  });
  return c.json(r);
});

// ---------------- public, from our own tables ----------------

/** Films and series made from this book (TrackHyggeren's matches, kept here nightly). */
export function adaptationsOf(bookId: string) {
  const wk = (db.prepare('SELECT work_key FROM books WHERE id = ?').get(bookId) as { work_key: string | null } | undefined)?.work_key;
  if (!wk) return [];
  return db
    .prepare('SELECT tmdb_id, kind, title, year, poster, in_silo, url FROM adaptations WHERE work_key = ? AND confidence >= 0.8 ORDER BY in_silo DESC, year ASC')
    .all(wk) as { tmdb_id: number; kind: string; title: string; year: number | null; poster: string | null; in_silo: number; url: string | null }[];
}

/** The TMDB person page in TrackHyggeren for an author or narrator, when they are one. */
export function personLink(name: string) {
  for (const k of authorKeys(name)) {
    const r = db.prepare('SELECT name, tmdb_id, image, url FROM people_links WHERE name_key = ?').get(k) as { name: string; tmdb_id: number; image: string | null; url: string | null } | undefined;
    if (r) return r;
  }
  return null;
}

// ---------------- ratings out ----------------

/** Scores go out with the book's progress, on the same item in TrackHyggeren. */
export function queueRating(userId: string, bookId: string, score: number | null) {
  db.prepare(
    `INSERT INTO th_ratings (abs_user_id, book_id, score, updated_at, sent_at) VALUES (?, ?, ?, ?, NULL)
     ON CONFLICT(abs_user_id, book_id) DO UPDATE SET score = excluded.score, updated_at = excluded.updated_at, sent_at = NULL`,
  ).run(userId, bookId, score, Date.now());
  for (const k of memo.keys()) if (k.startsWith(`ratings:${userId}:`)) memo.delete(k);
}

async function flushRatings() {
  const rows = db
    .prepare(
      `SELECT r.abs_user_id, r.book_id, r.score, r.updated_at, t.progress, t.finished, coalesce(u.username, s.username) username
       FROM th_ratings r LEFT JOIN th_sync t USING (abs_user_id, book_id)
       LEFT JOIN known_readers u USING (abs_user_id)
       LEFT JOIN (SELECT abs_user_id, max(username) username FROM sessions GROUP BY abs_user_id) s USING (abs_user_id)
       WHERE r.sent_at IS NULL LIMIT 50`,
    )
    .all() as { abs_user_id: string; book_id: string; score: number | null; updated_at: number; progress: number | null; finished: number | null; username: string | null }[];
  for (const r of rows) {
    const book = bookPayload(r.book_id);
    const done = () => db.prepare('UPDATE th_ratings SET sent_at = ? WHERE abs_user_id = ? AND book_id = ? AND updated_at = ?').run(Date.now(), r.abs_user_id, r.book_id, r.updated_at);
    if (!r.username || !book) {
      done();
      continue;
    }
    const res = await thFetch('/bridge/books/progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ silo_username: r.username, book, progress: r.progress ?? 1, finished: r.finished == null ? true : !!r.finished, rating: r.score, updated_at: r.updated_at }),
      timeoutMs: 30_000,
    }).catch((e: unknown) => e as Error);
    if (res instanceof Error || (!res.ok && res.status >= 500)) {
      log.warn(`rating for ${r.book_id}: ${res instanceof Error ? errText(res) : `HTTP ${res.status}`}`);
      return; // try again next round
    }
    if (!res.ok) log.warn(`TrackHyggeren refused rating for ${r.book_id}: HTTP ${res.status}`);
    done();
  }
}

// ---------------- nightly pulls ----------------

// TrackHyggeren pages by an opaque cursor ("<µs>:<id>"): passed back as is, kept between runs.
async function pullAdaptations(full = false) {
  // A full pass from the start once a day: rows TrackHyggeren drops (a match it no longer
  // believes) are not in its change feed, so whatever a full pass does not see goes.
  let since = full ? '0' : (kvGet('th.adaptations.since') ?? '0');
  const seen = new Set<string>();
  let complete = false;
  const put = db.prepare(
    `INSERT INTO adaptations (work_key, tmdb_id, kind, title, year, poster, in_silo, url, confidence, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(work_key, tmdb_id, kind) DO UPDATE SET title = excluded.title, year = excluded.year, poster = excluded.poster,
       in_silo = excluded.in_silo, url = excluded.url, confidence = excluded.confidence, updated_at = excluded.updated_at`,
  );
  let n = 0;
  for (let page = 0; page < 500; page++) {
    const r = await thJson<{ rows: { work_key: string; tmdb_id: number; kind: string; title: string; year: number | null; poster: string | null; in_silo: boolean; url: string | null; confidence: number; updated_at: number }[]; next_since: string | number | null }>(
      `/bridge/books/adaptations?since=${encodeURIComponent(since)}&limit=2000`,
    );
    db.exec('BEGIN');
    for (const x of r.rows) {
      put.run(x.work_key, x.tmdb_id, x.kind, x.title, x.year ?? null, x.poster ?? null, x.in_silo ? 1 : 0, x.url ?? null, x.confidence, x.updated_at ?? Date.now());
      seen.add(`${x.work_key}|${x.tmdb_id}|${x.kind}`);
    }
    db.exec('COMMIT');
    n += r.rows.length;
    if (r.next_since == null || String(r.next_since) === since) {
      complete = true;
      break;
    }
    since = String(r.next_since);
    kvSet('th.adaptations.since', since);
    await sleep(200);
  }
  let removed = 0;
  if (full && complete && seen.size) {
    const all = db.prepare('SELECT work_key, tmdb_id, kind FROM adaptations').all() as { work_key: string; tmdb_id: number; kind: string }[];
    const del = db.prepare('DELETE FROM adaptations WHERE work_key = ? AND tmdb_id = ? AND kind = ?');
    db.exec('BEGIN');
    for (const a of all) if (!seen.has(`${a.work_key}|${a.tmdb_id}|${a.kind}`)) {
      del.run(a.work_key, a.tmdb_id, a.kind);
      removed++;
    }
    db.exec('COMMIT');
    kvSet('th.adaptations.fullAt', String(Date.now()));
  }
  if (n || removed) log.info(`adaptations: ${n} rows${full ? ' (full pass)' : ''}${removed ? `, ${removed} dropped` : ''}`);
  return n;
}

async function pullPeople() {
  let since = kvGet('th.people.since') ?? '0';
  const put = db.prepare(
    `INSERT INTO people_links (name_key, name, tmdb_id, image, url, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(name_key) DO UPDATE SET name = excluded.name, tmdb_id = excluded.tmdb_id, image = excluded.image, url = excluded.url, updated_at = excluded.updated_at`,
  );
  let n = 0;
  for (let page = 0; page < 200; page++) {
    const r = await thJson<{ people: { name: string; tmdb_id: number; image: string | null; url: string }[]; next_since: string | number | null }>(`/bridge/people/authors?since=${encodeURIComponent(since)}`);
    db.exec('BEGIN');
    for (const p of r.people) {
      const key = authorKeys(p.name)[0];
      if (key) put.run(key, p.name, p.tmdb_id, p.image ?? null, p.url ?? null, Date.now());
    }
    db.exec('COMMIT');
    n += r.people.length;
    if (r.next_since == null || String(r.next_since) === since) break;
    since = String(r.next_since);
    kvSet('th.people.since', since);
  }
  if (n) log.info(`people links: ${n}`);
  return n;
}

/**
 * Once after each start: is every TrackHyggeren endpoint we use there? Asked for one reader
 * (the e-book sync account); only status codes and counts are logged, never what came back.
 */
async function selfCheck() {
  const r = db.prepare('SELECT username FROM known_readers ORDER BY seen_at DESC LIMIT 1').get() as { username: string } | undefined;
  const who = config.ebookSyncUser || r?.username;
  if (!who) return;
  const u = encodeURIComponent(who);
  const paths: [string, string][] = [
    ['friends', `/bridge/books/friends?user=${u}`],
    ['recommendations', `/bridge/books/recommendations?user=${u}`],
    ['finished', `/bridge/books/finished?user=${u}`],
    ['ratings', `/bridge/books/ratings?user=${u}&book_ids=none`],
    ['people.active', `/bridge/people/active?user=${u}`],
    ['people.follows', `/bridge/people/follows?user=${u}`],
    ['adaptations', '/bridge/books/adaptations?since=0&limit=1'],
    ['authors', '/bridge/people/authors?since=0'],
  ];
  const out: string[] = [];
  for (const [name, path] of paths) {
    try {
      const res = await thFetch(path, { timeoutMs: 15_000 });
      let n = '';
      if (res.ok) {
        const j = (await res.json()) as Record<string, unknown>;
        const list = Object.values(j).find(Array.isArray) as unknown[] | undefined;
        n = list ? ` (${list.length})` : '';
      }
      out.push(`${name} ${res.status}${n}`);
    } catch (e) {
      out.push(`${name} ${errText(e)}`);
    }
  }
  log.info(`TrackHyggeren check: ${out.join(', ')}`);
}

/** TrackHyggeren rebuilds its matches nightly at 04:23 Danish time; by 04:45 the night's changes are in.
 *  Returns the most recent 04:45 Copenhagen time as epoch ms. */
function lastRebuild(now = Date.now()): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Copenhagen', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(now)).map((p) => [p.type, p.value]),
  );
  const sinceMidnight = (Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second)) * 1000;
  let ago = sinceMidnight - (4 * 3600 + 45 * 60) * 1000;
  if (ago < 0) ago += 24 * 3600_000;
  return now - ago;
}

export function startBridgeJob() {
  if (!enabled() || process.env.JOB_TH_BRIDGE === '0') return;
  (async () => {
    await sleep(90_000);
    let lastPull = 0;
    let checked = false;
    for (;;) {
      await flushRatings().catch((e) => log.warn(`ratings: ${errText(e)}`));
      if (!checked) {
        checked = true;
        await selfCheck().catch((e) => log.warn(`check: ${errText(e)}`));
      }
      const full = Number(kvGet('th.adaptations.fullAt') ?? 0) < lastRebuild();
      if (full || Date.now() - lastPull > 6 * 3600_000) {
        lastPull = Date.now();
        // Not there yet on TrackHyggeren's side: a 404 is quiet, it is asked again later.
        await pullAdaptations(full).catch((e) => (e as { status?: number }).status === 404 || log.warn(`adaptations: ${errText(e)}`));
        await pullPeople().catch((e) => (e as { status?: number }).status === 404 || log.warn(`people: ${errText(e)}`));
      }
      await sleep(60_000);
    }
  })();
}
