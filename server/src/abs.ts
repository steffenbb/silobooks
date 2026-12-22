import { config } from './config.ts';
import { db } from './db.ts';
import { open, seal } from './crypto.ts';
import { logger } from './log.ts';
import { isLocalOrIpHost, sameSite } from './security.ts';
import { parseRetryAfterMs, sleepAbortable, TokenBucket } from './util.ts';

const log = logger('abs');

export interface Session {
  id: string;
  absUserId: string;
  username: string;
  accessToken: string;
  refreshToken: string | null;
  defaultLibraryId: string | null;
}

interface SessionRow {
  id: string;
  abs_user_id: string;
  username: string;
  access_token: string;
  refresh_token: string | null;
  default_library_id: string | null;
}

export function rowToSession(r: SessionRow): Session {
  return {
    id: r.id,
    absUserId: r.abs_user_id,
    username: r.username,
    accessToken: open(r.access_token),
    refreshToken: r.refresh_token ? open(r.refresh_token) : null,
    defaultLibraryId: r.default_library_id,
  };
}

export function loadSession(id: string): Session | null {
  const r = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
  if (!r) return null;
  try {
    return rowToSession(r);
  } catch {
    return null;
  }
}

/** Silo allows 5 catalogue requests/s per person with bursts; stay a little under. */
const buckets = new Map<string, TokenBucket>();
function bucketFor(userId: string) {
  let b = buckets.get(userId);
  if (!b) buckets.set(userId, (b = new TokenBucket(4.5, 20)));
  return b;
}

const CATALOGUE = /^\/api\/(libraries|authors|series|search|items\/[^/]+$|items\/batch)/;
let cooldownUntil = 0;

/** Shared epoch ms until which rate-limited / background ABS calls pause after a 429. */
export function absCooldownUntil(): number {
  return cooldownUntil;
}

/** Reset ABS token buckets and 429 cooldown (for tests). */
export function resetAbsLimiter() {
  buckets.clear();
  cooldownUntil = 0;
}

/** True when this ABS path + method must pass through the per-user TokenBucket. */
export function isBucketedAbsRequest(path: string, method = 'GET'): boolean {
  const pathname = path.split('?')[0]!;
  const m = method.toUpperCase();
  if (m === 'GET' && CATALOGUE.test(pathname)) return true;
  if (m === 'POST' && pathname === '/api/items/batch/get') return true;
  return false;
}

async function waitAbsCooldown(signal?: AbortSignal | null) {
  while (Date.now() < cooldownUntil) {
    await sleepAbortable(cooldownUntil - Date.now(), signal);
  }
}

export class AbsAuthError extends Error {}

/** Exchange a refresh token for new tokens; updates the stored session. */
async function refresh(s: Session): Promise<boolean> {
  if (!s.refreshToken) return false;
  const res = await fetch(`${config.absUrl}/auth/refresh`, {
    method: 'POST',
    headers: { 'x-refresh-token': s.refreshToken, 'User-Agent': config.userAgent },
  });
  if (!res.ok) {
    log.warn(`refresh failed for ${s.username}: ${res.status}`);
    return false;
  }
  const body = (await res.json()) as { user?: { accessToken?: string; refreshToken?: string } };
  const access = body.user?.accessToken;
  if (!access) return false;
  s.accessToken = access;
  if (body.user?.refreshToken) s.refreshToken = body.user.refreshToken;
  db.prepare('UPDATE sessions SET access_token = ?, refresh_token = ? WHERE id = ?').run(
    seal(s.accessToken),
    s.refreshToken ? seal(s.refreshToken) : null,
    s.id,
  );
  return true;
}

/** Take the tokens stored for this session (another request may have refreshed them). */
function adoptStored(s: Session) {
  const fresh = loadSession(s.id);
  if (fresh) {
    s.accessToken = fresh.accessToken;
    s.refreshToken = fresh.refreshToken;
  }
}

const refreshing = new Map<string, Promise<boolean>>();
function refreshOnce(s: Session) {
  let p = refreshing.get(s.id);
  if (!p) {
    p = refresh(s).finally(() => refreshing.delete(s.id));
    refreshing.set(s.id, p);
  }
  return p;
}

export interface AbsRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit | null;
  signal?: AbortSignal;
  lane?: 'interactive' | 'background';
}

/** Fetch an ABS path with the session's token, rate-limited, refreshing once on 401. */
export async function absFetch(s: Session, path: string, init: AbsRequest = {}): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase();
  const bucketed = isBucketedAbsRequest(path, method);
  const respectCooldown = bucketed || init.lane === 'background';
  if (respectCooldown) await waitAbsCooldown(init.signal);
  if (bucketed) {
    await bucketFor(s.absUserId).take();
    await waitAbsCooldown(init.signal);
  }
  const doFetch = () =>
    fetch(`${config.absUrl}${path}`, {
      method,
      headers: { 'User-Agent': config.userAgent, ...init.headers, Authorization: `Bearer ${s.accessToken}` },
      body: init.body ?? null,
      signal: init.signal,
      redirect: 'manual',
      // @ts-expect-error duplex is required by undici for streamed bodies
      duplex: init.body ? 'half' : undefined,
    });
  let res = await doFetch();
  if (res.status === 401 && !(init.body instanceof ReadableStream)) {
    // Another request may already have refreshed (Silo rotates refresh tokens, so
    // refreshing again with the old one would fail and log the reader out): take
    // the stored tokens first, and refresh only when they are the ones that failed.
    const used = s.accessToken;
    adoptStored(s);
    if (s.accessToken !== used) res = await doFetch();
    if (res.status === 401) {
      const pending = refreshing.get(s.id);
      const ok = pending ? await pending : await refreshOnce(s);
      adoptStored(s);
      if (ok) res = await doFetch();
    }
  }
  if (res.status === 429) {
    const delayMs = parseRetryAfterMs(res.headers.get('retry-after'));
    const until = Date.now() + delayMs;
    if (until > cooldownUntil) {
      cooldownUntil = until;
      log.warn(`ABS 429 on ${method} ${path.split('?')[0]}: pausing calls for ${Math.round(delayMs / 1000)}s`);
    }
  }
  if (res.status === 401) throw new AbsAuthError('Silo session expired');
  return res;
}

export async function absJson<T>(s: Session, path: string, init: AbsRequest = {}): Promise<T> {
  const res = await absFetch(s, path, {
    ...init,
    headers: { Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
  });
  if (!res.ok) throw new Error(`ABS ${init.method ?? 'GET'} ${path} -> ${res.status}`);
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

// ---------------- /api/me short per-user cache ----------------

export interface AbsMeProgress {
  id?: string;
  libraryItemId: string;
  episodeId?: string | null;
  currentTime: number;
  duration: number;
  progress: number;
  isFinished: boolean;
  lastUpdate: number;
  startedAt?: number;
  finishedAt?: number | null;
  hideFromContinueListening?: boolean;
}

export interface AbsMeBookmark {
  libraryItemId: string;
  time: number;
  title: string;
  createdAt: number;
}

export interface AbsMe {
  mediaProgress?: AbsMeProgress[];
  bookmarks?: AbsMeBookmark[];
}

const ME_CACHE_TTL = 20_000;
const meCache = new Map<string, { at: number; data: AbsMe }>();
const meInflight = new Map<string, Promise<AbsMe>>();
const meVersion = new Map<string, number>();

/** Invalidate the short `/api/me` cache for a user (e.g. after a progress/bookmark write). */
export function invalidateMeCache(absUserId: string) {
  meCache.delete(absUserId);
  meInflight.delete(absUserId);
  meVersion.set(absUserId, (meVersion.get(absUserId) ?? 0) + 1);
}

/** Clear all cached `/api/me` entries (for tests). */
export function clearMeCache() {
  meCache.clear();
  meInflight.clear();
  meVersion.clear();
}

/** Cached `GET /api/me` (20s per user) with in-flight deduplication across `/api/me/lite` and `workPlace()`. */
export async function getMe(s: Session, force = false): Promise<AbsMe> {
  const uid = s.absUserId;
  if (!force) {
    const hit = meCache.get(uid);
    if (hit && Date.now() - hit.at < ME_CACHE_TTL) return hit.data;
    const running = meInflight.get(uid);
    if (running) return running;
  }
  const ver = meVersion.get(uid) ?? 0;
  const p = absJson<AbsMe>(s, '/api/me')
    .then((data) => {
      if ((meVersion.get(uid) ?? 0) === ver) {
        if (meCache.size > 500) meCache.clear();
        meCache.set(uid, { at: Date.now(), data });
      }
      return data;
    })
    .finally(() => {
      if (meInflight.get(uid) === p) meInflight.delete(uid);
    });
  if (!force) meInflight.set(uid, p);
  return p;
}

// ---------------- 302 signed file redirect cache ----------------

const REDIRECT_TTL = 3 * 60_000;
const REDIRECT_MAX = 500;
const redirectCache = new Map<string, { url: string; at: number }>();

export function clearRedirectCache(absUserId?: string) {
  if (!absUserId) return void redirectCache.clear();
  const prefix = `${absUserId}:`;
  for (const k of redirectCache.keys()) if (k.startsWith(prefix)) redirectCache.delete(k);
}

export function redirectCacheSize() {
  return redirectCache.size;
}

function setCachedRedirect(key: string, url: string) {
  redirectCache.delete(key);
  while (redirectCache.size >= REDIRECT_MAX) {
    const oldest = redirectCache.keys().next().value;
    if (oldest === undefined) break;
    redirectCache.delete(oldest);
  }
  redirectCache.set(key, { url, at: Date.now() });
}

/**
 * Fetch an ABS audio file (`/api/items/:id/file/...`), caching the 302 signed
 * download URL per `(absUserId, path)` for 3 minutes (max 500 entries) so Range
 * requests jump straight to the signed host. Falls back to `absFetch` if the
 * signed host returns 401/403/410.
 */
export async function absFileFetch(
  s: Session,
  path: string,
  method: 'GET' | 'HEAD',
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ res: Response } | { badRedirect: true }> {
  const fh: Record<string, string> = { 'User-Agent': config.userAgent };
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if ((lk === 'range' || lk === 'if-range') && v) fh[lk] = v;
  }
  const cacheKey = `${s.absUserId}:${path}`;
  const hit = redirectCache.get(cacheKey);
  if (hit && Date.now() - hit.at < REDIRECT_TTL) {
    try {
      const direct = await fetch(hit.url, { method, headers: fh, redirect: 'manual', signal });
      const expired = direct.status === 401 || direct.status === 403 || direct.status === 410;
      const redirected = direct.status >= 300 && direct.status < 400 && !!direct.headers.get('location');
      if (!expired && !redirected) return { res: direct };
      void direct.body?.cancel().catch(() => {});
    } catch (e) {
      if (signal?.aborted) throw e;
    }
    redirectCache.delete(cacheKey);
  } else if (hit) {
    redirectCache.delete(cacheKey);
  }

  let res = await absFetch(s, path, { method, headers, signal });
  if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
    const absHost = new URL(config.absUrl).hostname;
    let currentUrl = new URL(config.absUrl);
    for (let hop = 0; hop < 5 && res.status >= 300 && res.status < 400 && res.headers.get('location'); hop++) {
      const target = new URL(res.headers.get('location')!, currentUrl);
      if (target.protocol !== 'https:' || isLocalOrIpHost(target.hostname) || !sameSite(target.hostname, absHost)) {
        void res.body?.cancel().catch(() => {});
        return { badRedirect: true };
      }
      void res.body?.cancel().catch(() => {});
      currentUrl = target;
      res = await fetch(target, { method, headers: fh, redirect: 'manual', signal });
    }
    if ((res.status >= 200 && res.status < 300) || res.status === 304) {
      setCachedRedirect(cacheKey, currentUrl.href);
    }
  }
  return { res };
}

export interface LoginResult {
  user: { id: string; username: string; accessToken: string; refreshToken?: string; librariesAccessible?: string[] };
  userDefaultLibraryId?: string;
}

export async function absLogin(username: string, password: string): Promise<LoginResult | { error: string; status: number }> {
  const res = await fetch(`${config.absUrl}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-return-tokens': 'true', 'User-Agent': config.userAgent },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    if (res.status !== 401 && res.status !== 429) log.warn(`ABS login ${res.status}: ${text}`);
    return { error: res.status === 429 ? 'rate_limited' : res.status === 401 ? 'invalid' : 'failed', status: res.status };
  }
  return (await res.json()) as LoginResult;
}

/** A recently used session that background jobs can borrow for read-only catalogue calls. */
export function serviceSession(): Session | null {
  const rows = db.prepare('SELECT * FROM sessions ORDER BY last_seen_at DESC LIMIT 5').all() as unknown as SessionRow[];
  for (const r of rows) {
    try {
      return rowToSession(r);
    } catch {
      /* undecryptable, skip */
    }
  }
  return null;
}
