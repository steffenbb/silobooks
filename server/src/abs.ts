import { config } from './config.ts';
import { db } from './db.ts';
import { open, seal } from './crypto.ts';
import { logger } from './log.ts';
import { TokenBucket } from './util.ts';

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
}

/** Fetch an ABS path with the session's token, rate-limited, refreshing once on 401. */
export async function absFetch(s: Session, path: string, init: AbsRequest = {}): Promise<Response> {
  if (CATALOGUE.test(path.split('?')[0]!) && (init.method ?? 'GET') === 'GET') await bucketFor(s.absUserId).take();
  const doFetch = () =>
    fetch(`${config.absUrl}${path}`, {
      method: init.method ?? 'GET',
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
