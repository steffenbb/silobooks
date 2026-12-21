import { recommend } from './recommend.ts';
import { createHash } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { publicKey, subscribe, unsubscribe, isSubscribed, sendTo, startPushJob, type PushSub } from './push.ts';
import { compress } from 'hono/compress';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { profileCpu } from './profile.ts';
import { isMood, MOODS, moodsOf, moodStatus, startMoodJob } from './moods.ts';
import { integration, setHealth } from './integration.ts';
import { bridge, finishedElsewhere, adaptationsOf, personLink, queueRating, startBridgeJob } from './thBridge.ts';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.ts';
import { db, tx } from './db.ts';
import { seal, newId } from './crypto.ts';
import { errText, logger } from './log.ts';
import { connectSilo, disconnectSilo, hasSiloSession } from './siloSession.ts';
import { siloKeyFor } from './silo.ts';
import { cover, startCoverSweep } from './covers.ts';
import { absFetch, absJson, absLogin, AbsAuthError, loadSession, serviceSession, type Session } from './abs.ts';
import { fetchMissing, browse, catalogCount, fillTags, catalogStatus, genres, getBook, getBooks, search, seriesBooks, nextInSeries, personSummary, startCatalogJob, syncCatalog, versionsOf, resolvePreferred, popularList, verifyBooks, startRemovalCheckJob, alternativesTo, type PopularList, type Sort } from './catalog.ts';
import { popularityStatus, startPopularityJob } from './popularity.ts';
import { backfillWorks, preferences, setPreference } from './works.ts';
import { bumpPriority, enrichBook, enrichStatus, getEnrichment, startEnrichJob } from './enrich.ts';
import { danishStatus, getDanish, lookupDanish, startDanishJob } from './danish.ts';
import { AUDIO_HOSTS, freeCoverSource, freeFraction, freeListening, getFree, listFree, startFreeShelfJob } from './freeshelf.ts';
import { stream as ttsStream } from './tts/gcp.ts';
import { startTtsJob, ttsStatus } from './tts/pipeline.ts';
import { ebookStatus, isEbookId, startEbookJob } from './ebooks.ts';
import { deleteAnnotation, ebookFile, ebookInfo, listAnnotations, markEbookFinished, saveAnnotation, finishedReading, ReadingError, readingNow, saveEbookPlace, workPlace } from './reading.ts';
import { queueProgress, startTrackhyggerenJob, trackhyggerenStatus } from './trackhyggeren.ts';

import { FOLLOW_KINDS, follow, followedNew, follows, inWishlist, isFollowing, markFollowsSeen, setWish, wishlist, type FollowKind } from './social.ts';

const log = logger('http');
const COOKIE = 'bh_sid';
const SESSION_DAYS = 180;

function clampInt(raw: string | undefined, fallback: number, min: number, max: number) {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(Math.trunc(n), max));
}

function isLocalOrIpHost(hostname: string) {
  const h = hostname.toLowerCase();
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) ||
    h.startsWith('[') ||
    h.includes(':')
  );
}

function isSafePushEndpoint(raw: string) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return false;
    if (u.port && u.port !== '443') return false;
    return !isLocalOrIpHost(u.hostname);
  } catch {
    return false;
  }
}

function sanitizeProxyHeaders(out: Headers) {
  const ct = (out.get('content-type') ?? '').toLowerCase();
  if (/(?:text\/html|image\/svg|xhtml|text\/xml|application\/xml|javascript)/.test(ct)) {
    out.set('content-type', 'application/octet-stream');
    out.set('content-disposition', 'attachment');
  }
  out.set('content-security-policy', "default-src 'none'; sandbox");
}

type Env = { Variables: { session: Session } };
const app = new Hono<Env>();

app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'same-origin');
  if (!c.req.path.startsWith('/api/')) c.header('X-Frame-Options', 'DENY');
});

// Bound request payload sizes to prevent memory exhaustion DoS.
app.use('/api/auth/*', bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 'payload_too_large' }, 413) }));
app.use('/api/integration/*', bodyLimit({ maxSize: 2 * 1024 * 1024, onError: (c) => c.json({ error: 'payload_too_large' }, 413) }));
app.use('/api/*', bodyLimit({ maxSize: 1024 * 1024, onError: (c) => c.json({ error: 'payload_too_large' }, 413) }));

// How long the server sits busy before it can answer (background jobs run on the same thread).
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();
const ms = (ns: number) => Math.round(ns / 1e6);
setInterval(() => {
  const p99 = ms(loop.percentile(99));
  if (p99 > 150) log.warn(`event loop busy: p50 ${ms(loop.percentile(50))} ms, p99 ${p99} ms, max ${ms(loop.max)} ms (last 5 min)`);
  // Busy for long stretches: find out with what (at most once an hour).
  if (p99 > 500) void profileCpu(45, `p99 ${p99} ms`);
  loop.reset();
}, 5 * 60_000).unref();

app.get('/healthz', (c) => c.json({ ok: true, loop: { p50: ms(loop.percentile(50)), p99: ms(loop.percentile(99)), max: ms(loop.max) } }));

// JSON and the page itself go out gzipped (audio, covers and ranges are left alone by the filter);
// the built files have their own Brotli/gzip copies, served by serveStatic below.
app.use('/api/*', compress({ encoding: 'gzip', threshold: 1400 }));

// ---------------- auth ----------------

app.post('/api/auth/login', async (c) => {
  const { username, password } = await c.req.json<{ username?: string; password?: string }>().catch(() => ({}) as Record<string, string>);
  if (!username || !password) return c.json({ error: 'missing' }, 400);
  const r = await absLogin(username.trim(), password);
  if ('error' in r) return c.json({ error: r.error }, r.status === 429 ? 429 : 401);
  const id = newId();
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (id, abs_user_id, username, access_token, refresh_token, default_library_id, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, r.user.id, r.user.username, seal(r.user.accessToken), r.user.refreshToken ? seal(r.user.refreshToken) : null, r.userDefaultLibraryId ?? null, now, now);
  db.prepare(
    `INSERT INTO known_readers (abs_user_id, username, seen_at, login_name) VALUES (?, ?, ?, ?)
     ON CONFLICT(abs_user_id) DO UPDATE SET username = excluded.username, seen_at = excluded.seen_at, login_name = excluded.login_name`,
  ).run(r.user.id, r.user.username, now, username.trim());
  setCookie(c, COOKIE, id, { httpOnly: true, secure: config.secureCookies, sameSite: 'Lax', path: '/', maxAge: SESSION_DAYS * 86400 });
  log.info(`login ${r.user.username}`);
  // The same Silo login opens e-book files, which Silo keys may not: keep a session (never the password)
  void siloKeyFor(r.user.username)
    .catch(() => null)
    .then((k) => connectSilo(r.user.id, username.trim(), password, k?.profileId))
    .catch((e) => log.warn(`Silo session for ${r.user.username}: ${errText(e)}`));
  return c.json({ user: { id: r.user.id, username: r.user.username }, defaultLibraryId: r.userDefaultLibraryId ?? null });
});

function currentSession(c: Context): Session | null {
  const id = getCookie(c, COOKIE);
  if (!id) return null;
  const s = loadSession(id);
  if (s) db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ? AND last_seen_at < ?').run(Date.now(), id, Date.now() - 60_000);
  return s;
}

app.post('/api/auth/logout', async (c) => {
  const s = currentSession(c);
  if (s) {
    await absFetch(s, '/logout', { method: 'POST' }).catch(() => undefined);
    db.prepare('DELETE FROM sessions WHERE id = ?').run(s.id);
    // Signed out everywhere here: sign out of the Silo session for e-books too
    if (!db.prepare('SELECT 1 FROM sessions WHERE abs_user_id = ?').get(s.absUserId)) await disconnectSilo(s.absUserId).catch(() => undefined);
  }
  deleteCookie(c, COOKIE, { path: '/' });
  return c.json({ ok: true });
});

// TrackHyggeren, server to server (its own shared-secret check)
app.route('/api/integration', integration);

app.use('/api/*', async (c, next) => {
  if (c.req.path.startsWith('/api/integration/')) return next();
  if (c.req.path.startsWith('/api/auth/login') || c.req.path === '/api/cover' || c.req.path.startsWith('/api/cover/') || c.req.path.startsWith('/api/free/cover/')) return next();
  const s = currentSession(c);
  if (!s) return c.json({ error: 'unauthenticated' }, 401);
  c.set('session', s);
  await next(); // an expired Silo login (AbsAuthError) is answered in app.onError
});

app.get('/api/auth/me', (c) => {
  const s = c.get('session');
  return c.json({ user: { id: s.absUserId, username: s.username }, defaultLibraryId: s.defaultLibraryId });
});

// ---------------- Silo (ABS) relay ----------------

const PASS_REQ = ['range', 'if-range', 'if-none-match', 'if-modified-since', 'content-type', 'accept'];
const PASS_RES = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'cache-control', 'content-disposition'];
const BLOCKED = /^\/(api\/(users|backups|notifications|tasks|logger|settings|cache|filesystem|tools|watcher|emails|custom-metadata-providers|auth-settings)|auth\/|login|logout|init)/i;

/**
 * Copy upstream headers. fetch() transparently decompresses gzip/br bodies, so an upstream
 * Content-Length then describes the compressed size: forwarding it truncates the response.
 */
function copyHeaders(res: Response, out: Headers, names: string[]) {
  const encoded = !!res.headers.get('content-encoding');
  for (const h of names) {
    if (encoded && h === 'content-length') continue;
    const v = res.headers.get(h);
    if (v) out.set(h, v);
  }
}

/** True when both hosts share the same registrable domain (last two labels), e.g. ab.x.xyz / dl.x.xyz. */
function sameSite(a: string, b: string) {
  const base = (h: string) => h.split('.').slice(-2).join('.');
  return base(a) === base(b);
}

/** Your listening places and bookmarks, without the rest of Silo's (large) user record. */
app.get('/api/me/lite', async (c) => {
  const s = c.get('session');
  type P = { id?: string; libraryItemId: string; episodeId?: string | null; currentTime: number; duration: number; progress: number; isFinished: boolean; lastUpdate: number; startedAt?: number; finishedAt?: number | null; hideFromContinueListening?: boolean };
  const me = await absJson<{ mediaProgress?: P[]; bookmarks?: { libraryItemId: string; time: number; title: string; createdAt: number }[] }>(s, '/api/me');
  c.header('cache-control', 'no-store');
  return c.json({
    mediaProgress: (me.mediaProgress ?? [])
      .filter((p) => !p.episodeId)
      .map((p) => ({ id: p.id, libraryItemId: p.libraryItemId, currentTime: p.currentTime, duration: p.duration, progress: p.progress, isFinished: p.isFinished, lastUpdate: p.lastUpdate, startedAt: p.startedAt, finishedAt: p.finishedAt ?? null, hideFromContinueListening: p.hideFromContinueListening || undefined })),
    bookmarks: me.bookmarks ?? [],
  });
});

app.all('/api/abs/*', async (c) => {
  const s = c.get('session');
  const url = new URL(c.req.url);
  const rawPathname = url.pathname.replace(/^\/api\/abs/, '').replace(/\/{2,}/g, '/') || '/';
  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(rawPathname).replace(/\/{2,}/g, '/');
  } catch {
    return c.json({ error: 'bad path' }, 400);
  }
  if (/(^|\/)\.\.(\/|$)/.test(rawPathname) || /(^|\/)\.\.(\/|$)/.test(decodedPathname)) return c.json({ error: 'bad path' }, 400);
  if (BLOCKED.test(rawPathname) || BLOCKED.test(decodedPathname)) return c.json({ error: 'not allowed' }, 403);
  const path = rawPathname + url.search;
  const method = c.req.method;
  const headers: Record<string, string> = {};
  for (const h of PASS_REQ) {
    const v = c.req.header(h);
    if (v) headers[h] = v;
  }
  let body: string | null = null;
  if (!['GET', 'HEAD'].includes(method)) body = await c.req.text();

  hookRequest(s, method, path, body);

  let res = await absFetch(s, path, { method, headers, body, signal: c.req.raw.signal });
  // Silo answers audio requests with a redirect to its download host (signed URL, no CORS).
  // Follow redirects manually (up to 5 hops), re-validating https + sameSite on every hop.
  if (res.status >= 300 && res.status < 400 && res.headers.get('location') && /^\/api\/items\/[^/]+\/file\//.test(path)) {
    const absHost = new URL(config.absUrl).hostname;
    const fh: Record<string, string> = { 'User-Agent': config.userAgent };
    for (const h of ['range', 'if-range']) {
      const v = c.req.header(h);
      if (v) fh[h] = v;
    }
    let currentUrl = new URL(config.absUrl);
    for (let hop = 0; hop < 5 && res.status >= 300 && res.status < 400 && res.headers.get('location'); hop++) {
      const target = new URL(res.headers.get('location')!, currentUrl);
      if (target.protocol !== 'https:' || isLocalOrIpHost(target.hostname) || !sameSite(target.hostname, absHost)) {
        return c.json({ error: 'bad redirect' }, 502);
      }
      currentUrl = target;
      res = await fetch(target, { method: method === 'HEAD' ? 'HEAD' : 'GET', headers: fh, redirect: 'manual', signal: c.req.raw.signal });
    }
  }
  const out = new Headers();
  copyHeaders(res, out, PASS_RES);
  sanitizeProxyHeaders(out);
  if (/^\/api\/items\/[^/]+\/(file|cover)|^\/public\/session/.test(path)) out.set('cache-control', 'private, max-age=3600');
  else out.set('cache-control', 'no-store');
  return new Response(method === 'HEAD' ? null : res.body, { status: res.status, headers: out });
});

/** Observe playback/progress calls so background jobs know what matters and TrackHyggeren stays in sync. */
function hookRequest(s: Session, method: string, path: string, body: string | null) {
  try {
    const p = path.split('?')[0]!;
    let m: RegExpExecArray | null;
    if (method === 'GET' && (m = /^\/api\/items\/([^/]+)$/.exec(p))) bumpPriority(m[1]!, 50);
    else if (method === 'POST' && (m = /^\/api\/items\/([^/]+)\/play$/.exec(p))) bumpPriority(m[1]!, 100);
    else if (method === 'PATCH' && (m = /^\/api\/me\/progress\/([^/]+)$/.exec(p)) && body) {
      const j = JSON.parse(body) as { progress?: number; isFinished?: boolean; currentTime?: number };
      queueProgress(s.absUserId, m[1]!, { progress: j.progress ?? 0, isFinished: !!j.isFinished, currentTime: j.currentTime ?? 0 });
    } else if (method === 'POST' && /^\/api\/session\/local(-all)?$/.test(p) && body) {
      const j = JSON.parse(body) as { sessions?: LocalSession[] } & LocalSession;
      for (const ls of j.sessions ?? [j]) {
        if (ls.libraryItemId && ls.duration) queueProgress(s.absUserId, ls.libraryItemId, { progress: (ls.currentTime ?? 0) / ls.duration, isFinished: false, currentTime: ls.currentTime ?? 0 });
      }
    }
  } catch {
    /* never block the relay */
  }
}
interface LocalSession {
  libraryItemId?: string;
  currentTime?: number;
  duration?: number;
}

/** The client reports progress after each sync so TrackHyggeren can follow along. */
/** What the app saw on the device (for example which way a download went), for the log. */
app.post('/api/diag', async (c) => {
  const s = c.get('session');
  const j = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  const field = (k: string, n = 160) => String(j[k] ?? '').replace(/[\r\n]+/g, ' ').slice(0, n);
  log.info(`[diag] ${s.username} ${field('event', 30)}: ${field('path', 30)} (${field('detail')}) notifications=${field('notifications', 20)} ua=${field('ua', 200)}`);
  return c.json({ ok: true });
});

app.post('/api/progress-hook', async (c) => {
  const s = c.get('session');
  const j = await c.req.json<{ bookId?: string; progress?: number; isFinished?: boolean; currentTime?: number }>().catch(() => null);
  if (!j) return c.json({ error: 'bad-request' }, 400);
  if (j.bookId) queueProgress(s.absUserId, j.bookId, { progress: Number(j.progress) || 0, isFinished: !!j.isFinished, currentTime: Number(j.currentTime) || 0 });
  return c.json({ ok: true });
});

// Covers are public on Silo: resized once, kept on disk, and cached hard by browsers.
app.get('/api/cover/:id', async (c) => {
  const id = c.req.param('id');
  if (!/^[\w-]+$/.test(id)) return c.text('bad id', 400);
  const w = clampInt(c.req.query('w'), 400, 1, 1200);
  let ttl = 604800;
  let load: () => Promise<Response>;
  if (isEbookId(id)) {
    // Silo's e-book posters are short-lived signed URLs, refreshed by every e-book pass
    const row = db.prepare('SELECT cover_url FROM books WHERE id = ?').get(id) as { cover_url: string | null } | undefined;
    if (!row?.cover_url) return c.body(null, 404);
    const original = row.cover_url;
    const url = w > 300 ? original.replace('/w300.', '/w500.') : original;
    ttl = 86400;
    load = async () => {
      const res = await fetch(url, { headers: { 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(20_000) });
      return !res.ok && url !== original ? fetch(original, { headers: { 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(20_000) }) : res;
    };
  } else load = () => fetch(`${config.absUrl}/api/items/${id}/cover?width=${w}&format=webp`, { headers: { 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(20_000) });
  const out = await cover(id, w, load).catch((e) => {
    log.warn(`cover ${id}: ${errText(e)}`);
    return null;
  });
  if (out instanceof Response) return c.body(null, out.status === 404 || out.status === 403 ? 404 : 502);
  if (!out) return c.body(null, 502);
  return c.body(new Uint8Array(out), 200, { 'content-type': 'image/webp', 'cache-control': `public, max-age=${ttl}, stale-while-revalidate=2592000` });
});

// ---------------- local catalogue ----------------

app.get('/api/catalog/search', (c) => {
  const q = c.req.query('q') ?? '';
  const format = c.req.query('format');
  return c.json(search(q, clampInt(c.req.query('limit'), 30, 1, 100), clampInt(c.req.query('offset'), 0, 0, 100_000), c.get('session').absUserId, format === 'audio' || format === 'ebook' ? format : undefined));
});

app.get('/api/catalog/browse', (c) =>
  c.json(
    browse({
      sort: (c.req.query('sort') as Sort) || 'popular',
      format: c.req.query('format') === 'ebook' ? 'ebook' : c.req.query('format') === 'audio' ? 'audio' : undefined,
      genre: c.req.query('genre') || undefined,
      language: c.req.query('language') || undefined,
      author: c.req.query('author') || undefined,
      narrator: c.req.query('narrator') || undefined,
      series: c.req.query('series') || undefined,
      tags: (c.req.query('tags') ?? '').split(',').filter(isMood),
      danish: c.req.query('danish') === '1',
      known: c.req.query('known') === '1',
      limit: clampInt(c.req.query('limit'), 40, 1, 200),
      offset: clampInt(c.req.query('offset'), 0, 0, 100_000),
      userId: c.get('session').absUserId,
    }),
  ),
);

app.get('/api/popular/:list', (c) =>
  c.json(
    popularList(c.req.param('list') as PopularList, {
      genre: c.req.query('genre') || undefined,
      limit: clampInt(c.req.query('limit'), 30, 1, 100),
      offset: clampInt(c.req.query('offset'), 0, 0, 100_000),
      userId: c.get('session').absUserId,
    }),
  ),
);

app.get('/api/series', (c) => c.json(seriesBooks(c.req.query('name') ?? '', c.get('session').absUserId)));

// The app calls this when Silo no longer has a book it listed.
app.post('/api/books/:id/verify', async (c) => {
  const id = c.req.param('id');
  const removed = await verifyBooks(c.get('session'), [id]).catch(() => [] as string[]);
  const gone = removed.includes(id) || !!getBook(id)?.removed;
  return c.json({ removed: gone, alternatives: gone ? alternativesTo(id) : [] });
});

app.get('/api/people', (c) => {
  const kind = c.req.query('kind');
  const name = c.req.query('name') ?? '';
  if ((kind !== 'author' && kind !== 'narrator' && kind !== 'series') || !name) return c.json({ error: 'bad request' }, 400);
  return c.json(personSummary(kind, name));
});
app.post('/api/recommendations', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { finished?: unknown; reading?: unknown };
  const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 40) : []);
  c.header('cache-control', 'no-store');
  // Books finished on TrackHyggeren are left out, if it answers quickly (it is remembered for hours after).
  const elsewhere = await Promise.race([finishedElsewhere(c.get('session')).catch(() => []), new Promise<[]>((r) => setTimeout(() => r([]), 1500))]);
  return c.json(
    recommend({ finished: ids(body.finished), reading: ids(body.reading), userId: c.get('session').absUserId, exclude: elsewhere.map((x) => ({ id: x.book.id, workKey: x.book.workKey })) }),
  );
});
app.get('/api/books/:id/next', (c) => c.json({ next: nextInSeries(c.req.param('id'), c.get('session').absUserId) }));
app.get('/api/books/:id/versions', (c) => {
  const v = versionsOf(c.req.param('id'));
  const preferred = v.workKey ? (preferences(c.get('session').absUserId).get(v.workKey) ?? null) : null;
  return c.json({ ...v, preferred });
});

// ---------------- e-books ----------------

const readingError = (c: Context, e: unknown) => {
  if (e instanceof ReadingError) return c.json({ error: e.code }, e.status as 400);
  throw e;
};

app.get('/api/ebooks/reading', (c) => c.json({ items: readingNow(c.get('session'), clampInt(c.req.query('limit'), 20, 1, 200)) }));
app.get('/api/ebooks/finished', (c) => c.json({ items: finishedReading(c.get('session')) }));

/** Catalogue cards for many books at once (the library's lists), instead of one request each. */
app.post('/api/books/cards', async (c) => {
  const { ids } = await c.req.json<{ ids?: unknown }>().catch(() => ({ ids: [] }));
  const cards: Record<string, ReturnType<typeof getBook>> = {};
  const wanted = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string' && /^[\w-]+$/.test(x)).slice(0, 500) : [];
  const found = getBooks(wanted);
  const missing: string[] = [];
  for (const id of wanted) {
    const b = found.get(id);
    if (b) cards[id] = b;
    else if (!isEbookId(id)) missing.push(id);
  }
  if (missing.length) {
    await fetchMissing(c.get('session'), missing);
    const fetched = getBooks(missing);
    for (const id of missing) {
      const b = fetched.get(id);
      if (b) cards[id] = b;
    }
  }
  return c.json({ cards });
});

// The reader's own Silo login, for opening e-book files (Silo keys may not).
/** The name the reader signs in with, when we have seen it (the session's own name is a display name). */
const loginNameOf = (userId: string) =>
  (db.prepare('SELECT login_name FROM known_readers WHERE abs_user_id = ?').get(userId) as { login_name: string | null } | undefined)?.login_name ?? null;
app.get('/api/silo/session', (c) => {
  const s = c.get('session');
  return c.json({ connected: hasSiloSession(s.absUserId), loginName: loginNameOf(s.absUserId) ?? s.username });
});
app.post('/api/silo/session', async (c) => {
  const s = c.get('session');
  const { password, username } = await c.req.json<{ password?: string; username?: string }>().catch(() => ({}) as Record<string, string>);
  if (!password) return c.json({ error: 'missing' }, 400);
  const login = username?.trim() || loginNameOf(s.absUserId) || s.username;
  const k = await siloKeyFor(s.username).catch(() => null);
  const r = await connectSilo(s.absUserId, login, password, k?.profileId);
  if (r.ok && username?.trim()) db.prepare('UPDATE known_readers SET login_name = ? WHERE abs_user_id = ?').run(login, s.absUserId);
  // Never 401 here: the app reads 401 as "signed out of BookHyggeren"
  return r.ok ? c.json({ connected: true }) : c.json({ error: r.error }, r.error === 'invalid' ? 422 : r.error === 'rate-limited' ? 429 : 502);
});
app.delete('/api/silo/session', async (c) => {
  await disconnectSilo(c.get('session').absUserId);
  return c.json({ connected: false });
});

app.get('/api/ebooks/:id', async (c) => {
  try {
    return c.json(await ebookInfo(c.get('session'), c.req.param('id')));
  } catch (e) {
    return readingError(c, e);
  }
});

app.get('/api/ebooks/:id/files/:fileId', async (c) => {
  try {
    return await ebookFile(c.get('session'), c.req.param('id'), c.req.param('fileId'), c.req.raw.headers);
  } catch (e) {
    return readingError(c, e);
  }
});

app.get('/api/ebooks/:id/annotations', async (c) => {
  try {
    return c.json({ items: await listAnnotations(c.get('session'), c.req.param('id')) });
  } catch (e) {
    return readingError(c, e);
  }
});
app.post('/api/ebooks/:id/annotations', async (c) => {
  const b = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!b || typeof b.id !== 'string') return c.json({ error: 'bad-request' }, 400);
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  try {
    return c.json(
      await saveAnnotation(c.get('session'), c.req.param('id'), {
        id: b.id,
        kind: str(b.kind) as 'bookmark' | 'highlight' | 'note' | undefined,
        location: str(b.location),
        cfiRange: str(b.cfiRange),
        text: str(b.text),
        note: str(b.note),
        color: str(b.color),
        label: str(b.label),
        progress: typeof b.progress === 'number' ? b.progress : null,
      }),
    );
  } catch (e) {
    return readingError(c, e);
  }
});
app.delete('/api/ebooks/:id/annotations/:aid', async (c) => {
  try {
    return c.json(await deleteAnnotation(c.get('session'), c.req.param('id'), c.req.param('aid'), c.req.query('etag')));
  } catch (e) {
    return readingError(c, e);
  }
});

// ---------------- taking books off "Continue" ----------------

/** Hidden until the reader plays or reads on (any newer progress brings it back). */
app.put('/api/continue/hidden/:id{.+}', (c) => {
  const s = c.get('session');
  db.prepare('INSERT INTO continue_hidden (abs_user_id, book_id, hidden_at) VALUES (?, ?, ?) ON CONFLICT(abs_user_id, book_id) DO UPDATE SET hidden_at = excluded.hidden_at').run(s.absUserId, c.req.param('id'), Date.now());
  return c.json({ hidden: true });
});
app.delete('/api/continue/hidden/:id{.+}', (c) => {
  const s = c.get('session');
  db.prepare('DELETE FROM continue_hidden WHERE abs_user_id = ? AND book_id = ?').run(s.absUserId, c.req.param('id'));
  return c.json({ hidden: false });
});
app.get('/api/continue/hidden', (c) => {
  const rows = db.prepare('SELECT book_id, hidden_at FROM continue_hidden WHERE abs_user_id = ?').all(c.get('session').absUserId) as { book_id: string; hidden_at: number }[];
  return c.json({ hidden: Object.fromEntries(rows.map((r) => [r.book_id, r.hidden_at])) });
});

// ---------------- follows and wish list ----------------

const followKind = (k: unknown): FollowKind | null => (FOLLOW_KINDS.includes(k as FollowKind) ? (k as FollowKind) : null);

app.get('/api/follows', (c) => {
  const u = c.get('session').absUserId;
  const kind = followKind(c.req.query('kind'));
  const name = c.req.query('name');
  if (kind && name) return c.json({ following: isFollowing(u, kind, name) });
  return c.json({ follows: follows(u) });
});
app.put('/api/follows', async (c) => {
  const b = await c.req.json<{ kind?: string; name?: string }>().catch(() => ({}) as { kind?: string; name?: string });
  const kind = followKind(b.kind);
  if (!kind || !b.name?.trim()) return c.json({ error: 'bad-request' }, 400);
  follow(c.get('session').absUserId, kind, b.name.trim().slice(0, 200), true);
  return c.json({ following: true });
});
app.delete('/api/follows', (c) => {
  const kind = followKind(c.req.query('kind'));
  const name = c.req.query('name');
  if (!kind || !name) return c.json({ error: 'bad-request' }, 400);
  follow(c.get('session').absUserId, kind, name, false);
  return c.json({ following: false });
});
// ---------------- push notifications ----------------

app.get('/api/push/key', (c) => c.json({ key: publicKey() }));
app.post('/api/push/subscribe', async (c) => {
  const b = await c.req.json<{ subscription?: PushSub; lang?: string }>().catch(() => ({}) as { subscription?: PushSub; lang?: string });
  const sub = b.subscription;
  if (!sub || typeof sub.endpoint !== 'string' || !isSafePushEndpoint(sub.endpoint) || typeof sub.keys?.p256dh !== 'string' || typeof sub.keys?.auth !== 'string') return c.json({ error: 'bad-request' }, 400);
  subscribe(c.get('session').absUserId, sub, b.lang ?? 'da');
  return c.json({ ok: true });
});
app.post('/api/push/unsubscribe', async (c) => {
  const b = await c.req.json<{ endpoint?: string }>().catch(() => ({}) as { endpoint?: string });
  if (typeof b.endpoint === 'string' && isSubscribed(c.get('session').absUserId, b.endpoint)) unsubscribe(b.endpoint);
  return c.json({ ok: true });
});
app.post('/api/push/status', async (c) => {
  const b = await c.req.json<{ endpoint?: string }>().catch(() => ({}) as { endpoint?: string });
  return c.json({ subscribed: typeof b.endpoint === 'string' && isSubscribed(c.get('session').absUserId, b.endpoint) });
});
/** A test message to your own devices, from Settings. */
app.post('/api/push/test', async (c) => {
  const n = await sendTo(c.get('session').absUserId, (lang) => ({
    title: 'BookHyggeren',
    body: lang === 'da' ? 'Notifikationer virker. Du får besked om nye bøger fra dem, du følger.' : 'Notifications work. You will hear about new books from people you follow.',
    url: '/settings',
    tag: 'test',
  }));
  return c.json({ sent: n });
});

app.get('/api/follows/new', (c) => {
  const u = c.get('session').absUserId;
  return c.json({ results: followedNew(u, clampInt(c.req.query('limit'), 30, 1, 60)) });
});
app.post('/api/follows/seen', (c) => {
  markFollowsSeen(c.get('session').absUserId);
  return c.json({ ok: true });
});

app.get('/api/wishlist', (c) => c.json({ results: wishlist(c.get('session').absUserId) }));
app.get('/api/wishlist/:id', (c) => c.json({ wanted: inWishlist(c.get('session').absUserId, c.req.param('id')) }));
app.put('/api/wishlist/:id', (c) => {
  const id = c.req.param('id');
  if (!getBook(id)) return c.json({ error: 'not-found' }, 404);
  setWish(c.get('session').absUserId, id, true);
  return c.json({ wanted: true });
});
app.delete('/api/wishlist/:id', (c) => {
  setWish(c.get('session').absUserId, c.req.param('id'), false);
  return c.json({ wanted: false });
});

/** A reader could not open a file: what it saw (format, sizes, error), so the cause shows in the log. No content. */
let problemsLogged = 0;
app.post('/api/ebooks/:id/problem', async (c) => {
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  const clean = (v: unknown) => String(v ?? '').replace(/[^\w .:/+;=,()'"#-]/g, '').slice(0, 160);
  if (problemsLogged++ < 500)
    log.warn(`reader could not open ${clean(c.req.param('id'))}: stage=${clean(b.stage)} format=${clean(b.format)} sniff=${clean(b.sniff)} type=${clean(b.contentType)} status=${clean(b.status)} bytes=${clean(b.bytes)} error=${clean(b.error)} ua=${clean(c.req.header('user-agent')).slice(0, 80)}`);
  return c.json({ ok: true });
});

app.put('/api/ebooks/:id/finished', async (c) => {
  const b = await c.req.json<{ finished?: boolean }>().catch(() => ({}) as { finished?: boolean });
  try {
    return c.json(await markEbookFinished(c.get('session'), c.req.param('id'), b.finished !== false));
  } catch (e) {
    return readingError(c, e);
  }
});

app.put('/api/ebooks/:id/progress', async (c) => {
  const body = await c.req.json<{ fileId?: string; location?: string; progress?: number; at?: number }>().catch(() => ({}) as { fileId?: string; location?: string; progress?: number; at?: number });
  if (typeof body.fileId !== 'string' || typeof body.location !== 'string' || !body.location || typeof body.progress !== 'number') return c.json({ error: 'bad-request' }, 400);
  try {
    return c.json(await saveEbookPlace(c.get('session'), c.req.param('id'), { fileId: body.fileId, location: body.location, progress: body.progress, at: body.at }));
  } catch (e) {
    return readingError(c, e);
  }
});

/** The newest place in any version of the book (audiobook or e-book), to continue from when switching. */
app.get('/api/books/:id/place', async (c) => c.json({ place: await workPlace(c.get('session'), c.req.param('id')) }));

app.post('/api/works/resolve', async (c) => {
  const { ids } = await c.req.json<{ ids?: string[] }>().catch(() => ({ ids: [] as string[] }));
  const list = Array.isArray(ids) ? ids.filter((x) => typeof x === 'string').slice(0, 200) : [];
  const keys: Record<string, string> = {};
  if (list.length) {
    const rows = db
      .prepare(`SELECT id, work_key FROM books WHERE id IN (${list.map(() => '?').join(',')}) AND work_key IS NOT NULL`)
      .all(...list) as { id: string; work_key: string }[];
    for (const r of rows) keys[r.id] = r.work_key;
  }
  // keys: the work of each book, so the app shows one card per work when you both listen and read.
  return c.json({ map: resolvePreferred(list, c.get('session').absUserId, keys), keys });
});

app.put('/api/books/:id/preferred', (c) => {
  const id = c.req.param('id');
  const v = versionsOf(id);
  if (!v.workKey) return c.json({ error: 'not found' }, 404);
  setPreference(c.get('session').absUserId, v.workKey, id);
  return c.json({ ok: true });
});

// ---------------- reading and free listening time ----------------

/** Add time spent reading (kind "read") or listening to a free book ("free") on a day (the reader's own date). */
app.post('/api/activity', async (c) => {
  const b = await c.req.json<{ kind?: string; day?: string; seconds?: number }>().catch(() => ({}) as { kind?: string; day?: string; seconds?: number });
  const kind = b.kind === 'read' || b.kind === 'free' ? b.kind : null;
  const day = typeof b.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.day) ? b.day : null;
  const sec = Math.round(Number(b.seconds));
  if (!kind || !day || !(sec > 0)) return c.json({ error: 'bad request' }, 400);
  db.prepare(
    `INSERT INTO activity_days (abs_user_id, day, kind, seconds) VALUES (?, ?, ?, ?)
     ON CONFLICT(abs_user_id, day, kind) DO UPDATE SET seconds = min(86400, seconds + excluded.seconds)`,
  ).run(c.get('session').absUserId, day, kind, Math.min(sec, 900));
  return c.json({ ok: true });
});
/** Silo's own listening per day, as the app reads it: kept here so TrackHyggeren's stats and Wrapped can count it. */
app.post('/api/activity/listen', async (c) => {
  const b = await c.req.json<{ days?: Record<string, number> }>().catch(() => ({}) as { days?: Record<string, number> });
  const put = db.prepare(
    `INSERT INTO activity_days (abs_user_id, day, kind, seconds) VALUES (?, ?, 'listen', ?)
     ON CONFLICT(abs_user_id, day, kind) DO UPDATE SET seconds = excluded.seconds`,
  );
  const u = c.get('session').absUserId;
  let n = 0;
  tx(() => {
    for (const [d, sec] of Object.entries(b.days ?? {}).slice(0, 800)) {
      const v = Math.round(Number(sec));
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && v > 0 && v <= 86400) {
        put.run(u, d, v);
        n++;
      }
    }
  });
  return c.json({ ok: true, n });
});
app.get('/api/activity', (c) => {
  const since = /^\d{4}-\d{2}-\d{2}$/.test(c.req.query('since') ?? '') ? c.req.query('since')! : '2000-01-01';
  const rows = db.prepare('SELECT day, kind, seconds FROM activity_days WHERE abs_user_id = ? AND day >= ?').all(c.get('session').absUserId, since) as { day: string; kind: string; seconds: number }[];
  const days: Record<string, { read?: number; free?: number }> = {};
  for (const r of rows) if (r.kind !== 'listen') (days[r.day] ??= {})[r.kind as 'read' | 'free'] = r.seconds;
  return c.json({ days });
});

/** Everything Home shows from our own catalogue, in one request (Silo's own lists come separately). */
app.get('/api/home', (c) => {
  const s = c.get('session');
  const u = s.absUserId;
  const pop = (l: PopularList) => popularList(l, { limit: 20, userId: u }).results;
  const hidden = db.prepare('SELECT book_id, hidden_at FROM continue_hidden WHERE abs_user_id = ?').all(u) as { book_id: string; hidden_at: number }[];
  c.header('cache-control', 'no-store');
  return c.json({
    popular: { denmark: pop('denmark'), trending: pop('trending'), loved: pop('loved') },
    danish: browse({ danish: true, limit: 16, userId: u }).results,
    added: browse({ sort: 'added', limit: 16, userId: u }).results,
    genres: genres(),
    follows: followedNew(u, 24),
    hidden: Object.fromEntries(hidden.map((r) => [r.book_id, r.hidden_at])),
    freeNow: freeListening(u, 30),
    reading: readingNow(s, 20),
    free: listFree(),
  });
});

app.get('/api/catalog/genres', (c) => {
  c.header('cache-control', 'private, max-age=600');
  return c.json({ genres: genres() });
});
/** How many books there are, for the search page (the full status is much heavier). */
app.get('/api/catalog/count', (c) => {
  c.header('cache-control', 'private, max-age=300');
  return c.json(catalogCount());
});

app.get('/api/books/:id/meta', async (c) => {
  const id = c.req.param('id');
  bumpPriority(id, 50);
  const book = getBook(id);
  // Look up what is missing now, both at once, but never keep the reader waiting long.
  const waits: Promise<unknown>[] = [];
  if (book && !isEbookId(id) && !getEnrichment(id)) waits.push(Promise.race([enrichBook(id).catch(() => {}), new Promise((r) => setTimeout(r, 6000))]));
  if (book && !db.prepare('SELECT 1 FROM danish WHERE book_id = ?').get(id)) waits.push(Promise.race([lookupDanish(id).catch(() => {}), new Promise((r) => setTimeout(r, 4000))]));
  await Promise.all(waits);
  return c.json({ book, enrichment: getEnrichment(id), danish: getDanish(id) });
});

// ---------------- free Danish shelf ----------------

app.get('/api/free', (c) => c.json({ books: listFree() }));
app.get('/api/free/progress', (c) => {
  const s = c.get('session');
  const rows = db.prepare('SELECT book_id, track, position, finished, updated_at FROM free_progress WHERE abs_user_id = ?').all(s.absUserId);
  return c.json({ progress: rows });
});
app.put('/api/free/progress/:id', async (c) => {
  const s = c.get('session');
  const j = await c.req.json<{ track?: number; position?: number; finished?: boolean; updatedAt?: number }>().catch(() => null);
  if (!j) return c.json({ error: 'bad-request' }, 400);
  const track = (Number(j.track) || 0) | 0;
  const position = Number(j.position) || 0;
  db.prepare(
    `INSERT INTO free_progress (abs_user_id, book_id, track, position, finished, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(abs_user_id, book_id) DO UPDATE SET track = excluded.track, position = excluded.position,
       finished = excluded.finished, updated_at = excluded.updated_at WHERE excluded.updated_at >= free_progress.updated_at`,
  ).run(s.absUserId, c.req.param('id'), track, position, j.finished ? 1 : 0, j.updatedAt ?? Date.now());
  // Free and AI-read books count in TrackHyggeren like any other
  const f = freeFraction(c.req.param('id'), track, position);
  if (f) queueProgress(s.absUserId, c.req.param('id'), { progress: j.finished ? 1 : f.fraction, isFinished: !!j.finished, currentTime: f.at });
  return c.json({ ok: true });
});
app.get('/api/free/listening', (c) => c.json({ items: freeListening(c.get('session').absUserId, clampInt(c.req.query('limit'), 50, 1, 200)) }));
app.get('/api/free/cover/:id{.+}', async (c) => {
  const id = c.req.param('id');
  const src = freeCoverSource(id);
  if (!src) return c.body(null, 404);
  try {
    const parsed = new URL(src);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || isLocalOrIpHost(parsed.hostname)) return c.body(null, 404);
  } catch {
    return c.body(null, 404);
  }
  const w = clampInt(c.req.query('w'), 400, 1, 1200);
  const key = `free-${createHash('sha1').update(id).digest('hex').slice(0, 20)}`;
  const out = await cover(key, w, () => fetch(src, { headers: { 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(20_000) })).catch(() => null);
  if (out instanceof Response) return c.body(null, out.status === 404 ? 404 : 502);
  if (!out) return c.body(null, 502);
  return c.body(new Uint8Array(out), 200, { 'content-type': 'image/webp', 'cache-control': 'public, max-age=604800, stale-while-revalidate=2592000' });
});
app.get('/api/free/audio', async (c) => {
  const u = c.req.query('u');
  let url: URL;
  try {
    url = new URL(u ?? '');
  } catch {
    return c.text('bad url', 400);
  }
  if (url.protocol === 'tts:') {
    // AI-read chapters live in our bucket under audio/; stream them with Range.
    let object: string;
    try {
      object = `${url.hostname}${decodeURIComponent(url.pathname)}`;
    } catch {
      return c.text('bad object', 400);
    }
    if (!/^audio\/[A-Za-z0-9_-]+\/\d{3}\.mp3$/.test(object)) return c.text('bad object', 400);
    const res = await ttsStream(object, c.req.header('range'));
    const out = new Headers({ 'cache-control': 'private, max-age=31536000, immutable', 'accept-ranges': 'bytes' });
    copyHeaders(res, out, ['content-type', 'content-length', 'content-range']);
    sanitizeProxyHeaders(out);
    return new Response(res.status >= 400 ? null : res.body, { status: res.status, headers: out });
  }
  if (url.protocol !== 'https:' || !AUDIO_HOSTS.test(url.hostname)) return c.text('host not allowed', 403);
  const headers: Record<string, string> = { 'User-Agent': config.userAgent };
  const range = c.req.header('range');
  if (range) headers.Range = range;
  // Follow redirects ourselves, only to allowed hosts.
  let res = await fetch(url, { headers, redirect: 'manual', signal: c.req.raw.signal });
  for (let hop = 0; hop < 5 && res.status >= 300 && res.status < 400 && res.headers.get('location'); hop++) {
    const next = new URL(res.headers.get('location')!, url);
    if (next.protocol !== 'https:' || !AUDIO_HOSTS.test(next.hostname)) return c.text('redirect not allowed', 403);
    url = next;
    res = await fetch(url, { headers, redirect: 'manual', signal: c.req.raw.signal });
  }
  const out = new Headers({ 'cache-control': 'private, max-age=86400' });
  copyHeaders(res, out, ['content-type', 'content-length', 'content-range', 'accept-ranges']);
  sanitizeProxyHeaders(out);
  return new Response(res.body, { status: res.status, headers: out });
});
app.get('/api/free/:id{.+}', (c) => {
  const b = getFree(c.req.param('id'));
  return b ? c.json(b) : c.json({ error: 'not found' }, 404);
});

// ---------------- status ----------------

app.get('/api/status', (c) =>
  c.json({ catalog: catalogStatus(), enrichment: enrichStatus(), danish: danishStatus(), popularity: popularityStatus(), trackhyggeren: trackhyggerenStatus(), tts: ttsStatus(), ebooks: ebookStatus() }),
);
app.post('/api/status/sync-catalog', (c) => {
  const s = c.get('session');
  syncCatalog(s).catch((e) => log.error('manual sync failed', e));
  return c.json({ started: true });
});

setHealth(() => ({
  loop: { p50: ms(loop.percentile(50)), p99: ms(loop.percentile(99)), max: ms(loop.max) },
  catalog: catalogStatus(),
  ebooks: ebookStatus(),
  enrichment: enrichStatus(),
  danish: danishStatus(),
  popularity: popularityStatus(),
  moods: moodStatus(),
  sync: trackhyggerenStatus(),
}));

// TrackHyggeren on the reader's behalf: friends, recommendations, scores, finished history, people.
app.route('/api/th', bridge);

/** Your score for a book, 0–10 (null takes it away); it goes to TrackHyggeren with the book. */
app.post('/api/books/:id/rating', async (c) => {
  const b = await c.req.json<{ score?: number | null }>().catch(() => ({}) as { score?: number | null });
  const v = b.score == null ? null : Math.round(Math.min(10, Math.max(0, Number(b.score))) * 10) / 10;
  if (v != null && Number.isNaN(v)) return c.json({ error: 'bad score' }, 400);
  queueRating(c.get('session').absUserId, c.req.param('id'), v);
  return c.json({ ok: true, score: v });
});

/** A book's moods (TrackHyggeren's tag keys), strongest first, for chips that open the same mood in either app. */
app.get('/api/books/:id/moods', (c) => {
  const wk = (db.prepare('SELECT work_key FROM books WHERE id = ?').get(c.req.param('id')) as { work_key: string | null } | undefined)?.work_key;
  const list = wk ? (moodsOf([wk]).get(wk) ?? []) : [];
  return c.json({ moods: list.filter((m) => m.weight >= 0.5).slice(0, 5).map((m) => m.tag) });
});

/** Films and series made from a book, and whether Silo has them. */
app.get('/api/books/:id/adaptations', (c) => c.json({ items: adaptationsOf(c.req.param('id')) }));

/** An author or narrator's TMDB person page in TrackHyggeren, when they are one. */
app.get('/api/people/link', (c) => c.json({ person: personLink(c.req.query('name') ?? '') }));

/** Mood names for chips and links (TrackHyggeren's tag keys). */
app.get('/api/moods', (c) => {
  c.header('cache-control', 'private, max-age=86400');
  return c.json({ moods: MOODS });
});

app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));

// ---------------- PWA ----------------

const indexPath = join(config.staticDir, 'index.html');
const manifestPath = join(config.staticDir, 'manifest.webmanifest');

let cachedIndexHtml: { mtime: number; html: string } | null = null;
function loadIndexHtml(): string | null {
  if (!existsSync(indexPath)) return null;
  const mtime = statSync(indexPath).mtimeMs;
  if (!cachedIndexHtml || cachedIndexHtml.mtime !== mtime) {
    cachedIndexHtml = { mtime, html: readFileSync(indexPath, 'utf8') };
  }
  return cachedIndexHtml.html;
}

/**
 * The install name, description and shortcuts in the reader's language. A manifest cannot
 * hold two languages, so English is swapped in unless the browser lists Danish (as the app does).
 */
const MANIFEST_EN: Record<string, string> = {
  'Lydbøger og e-bøger fra Silo – hyggeligt, offline og på dansk.': 'Audiobooks and e-books from Silo – cosy, offline and in Danish.',
  'Fortsæt lytning': 'Continue listening',
  Fortsæt: 'Continue',
  Søg: 'Search',
  Hentet: 'Downloads',
};
let cachedManifests: { mtime: number; da: string; en: string } | null = null;
function loadManifest(danish: boolean): string | null {
  if (!existsSync(manifestPath)) return null;
  const mtime = statSync(manifestPath).mtimeMs;
  if (!cachedManifests || cachedManifests.mtime !== mtime) {
    const raw = readFileSync(manifestPath, 'utf8');
    const m = JSON.parse(raw) as { description?: string; lang?: string; shortcuts?: { name: string; short_name?: string }[] };
    const enMap = (x?: string) => (x ? (MANIFEST_EN[x] ?? x) : x);
    const enObj = structuredClone(m);
    enObj.lang = 'en';
    enObj.description = enMap(enObj.description);
    for (const sc of enObj.shortcuts ?? []) {
      sc.name = enMap(sc.name)!;
      if (sc.short_name) sc.short_name = enMap(sc.short_name);
    }
    cachedManifests = { mtime, da: JSON.stringify(m), en: JSON.stringify(enObj) };
  }
  return danish ? cachedManifests.da : cachedManifests.en;
}
app.get('/manifest.webmanifest', (c) => {
  const danish = /(^|,)\s*da\b/i.test(c.req.header('accept-language') ?? '');
  const body = loadManifest(danish);
  if (!body) return c.body(null, 404);
  c.header('Cache-Control', 'no-cache');
  c.header('Vary', 'Accept-Language');
  c.header('Content-Type', 'application/manifest+json');
  return c.body(body);
});
const noCache = (path: string) => /(^|\/)(sw\.js|index\.html|manifest\.webmanifest)(\.br|\.gz)?$/.test(path);
app.use(
  '*',
  serveStatic({
    root: config.staticDir,
    precompressed: true,
    onFound: (path, c) => {
      if (noCache(path)) c.header('Cache-Control', 'no-cache');
      else if (path.includes('/assets/')) c.header('Cache-Control', 'public, max-age=31536000, immutable');
      else c.header('Cache-Control', 'public, max-age=3600');
    },
  }),
);
app.get('*', (c) => {
  const html = loadIndexHtml();
  if (!html) return c.text('App not built yet. Run npm run build.', 503);
  c.header('Cache-Control', 'no-cache');
  return c.html(html);
});

app.onError((e, c) => {
  // The listener skipped or closed the app mid-stream: nothing went wrong.
  if (c.req.raw.signal.aborted || (e as Error)?.name === 'AbortError' || /^aborted$/i.test((e as Error)?.message ?? '')) return c.body(null, 499 as 400);
  // Hono hands handler errors here before any middleware sees them: an expired
  // Silo login ends the session, and the app asks the reader to sign in again.
  if (e instanceof AbsAuthError) {
    const s = c.get('session') as Session | undefined;
    if (s) db.prepare('DELETE FROM sessions WHERE id = ?').run(s.id);
    deleteCookie(c, COOKIE, { path: '/' });
    log.info(`Silo login expired${s ? ` for ${s.username}` : ''}: signed out`);
    return c.json({ error: 'unauthenticated' }, 401);
  }
  log.error(`${c.req.method} ${c.req.path}`, e);
  return c.json({ error: 'server_error' }, 500);
});

backfillWorks();

serve({ fetch: app.fetch, port: config.port }, (info) => {
  log.info(`BookHyggeren listening on :${info.port} (Silo: ${config.absUrl})`);
  void fillTags().catch((e) => console.error('book tags', e));
  startCatalogJob();
  startEnrichJob();
  startDanishJob();
  startFreeShelfJob();
  startTrackhyggerenJob();
  startTtsJob();
  startEbookJob();
  startCoverSweep();
  startPopularityJob();
  startRemovalCheckJob();
  startPushJob();
  startMoodJob();
  startBridgeJob();
});
