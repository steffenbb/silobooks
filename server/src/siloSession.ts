/**
 * Each reader's own Silo login session.
 *
 * Silo API keys carry scopes, and no scope a reader may give a key reaches the
 * e-book file route; a login session is not limited that way (it is what
 * Silo's own reader uses). The session opens when the reader signs in here
 * with their Silo login, or later from the reader with their password, and is
 * kept as a sealed refresh token: never the password. Access tokens are
 * renewed with it as they run out; Silo rotates the refresh token each time.
 */
import { config } from './config.ts';
import { open, seal } from './crypto.ts';
import { db } from './db.ts';
import { logger } from './log.ts';
import type { SiloKey } from './silo.ts';

const log = logger('silo-session');

interface Row {
  abs_user_id: string;
  username: string;
  refresh_token: string;
  access_token: string | null;
  access_until: number;
  profile_id: string | null;
}

interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

const api = (path: string) => `${config.siloUrl}/api/v2${path}`;

async function post(path: string, body: unknown, token?: string): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': config.userAgent };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(api(path), { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
}

/** The reader's primary profile, for sessions opened without a TrackHyggeren key to name one. */
async function primaryProfile(access: string): Promise<string | null> {
  const res = await fetch(api('/profiles'), { headers: { Authorization: `Bearer ${access}`, Accept: 'application/json', 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (!res?.ok) return null;
  const j = (await res.json().catch(() => null)) as { items?: { id: string | number; is_primary?: boolean }[] } | null;
  const items = j?.items ?? [];
  const p = items.find((x) => x.is_primary) ?? items[0];
  return p ? String(p.id) : null;
}

function store(userId: string, username: string, t: Tokens, profileId: string | null) {
  db.prepare(
    `INSERT INTO silo_sessions (abs_user_id, username, refresh_token, access_token, access_until, profile_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(abs_user_id) DO UPDATE SET username = excluded.username, refresh_token = excluded.refresh_token, access_token = excluded.access_token,
       access_until = excluded.access_until, profile_id = coalesce(excluded.profile_id, silo_sessions.profile_id), updated_at = excluded.updated_at`,
  ).run(userId, username, seal(t.refresh_token), seal(t.access_token), Date.now() + Math.max(60, t.expires_in - 60) * 1000, profileId, Date.now());
}

export type ConnectResult = { ok: true } | { ok: false; error: 'invalid' | 'rate-limited' | 'silo-error' };

/**
 * Open a Silo login session for a reader with their password (used once, not
 * kept). The session they had before is signed out.
 */
export async function connectSilo(userId: string, username: string, password: string, profileId?: string | null): Promise<ConnectResult> {
  const res = await post('/auth/login', { username, password }).catch(() => null);
  if (!res) return { ok: false, error: 'silo-error' };
  if (!res.ok) {
    log.info(`Silo login for e-books refused for ${username}: HTTP ${res.status}`);
    return { ok: false, error: res.status === 401 || res.status === 400 || res.status === 422 ? 'invalid' : res.status === 429 ? 'rate-limited' : 'silo-error' };
  }
  const t = (await res.json()) as Tokens;
  await disconnectSilo(userId);
  store(userId, username, t, profileId ?? (await primaryProfile(t.access_token)));
  log.info(`Silo login session for e-books opened for ${username}`);
  return { ok: true };
}

/** Sign the reader's Silo session out and forget it. */
export async function disconnectSilo(userId: string) {
  const row = db.prepare('SELECT * FROM silo_sessions WHERE abs_user_id = ?').get(userId) as Row | undefined;
  if (!row) return;
  db.prepare('DELETE FROM silo_sessions WHERE abs_user_id = ?').run(userId);
  const access = await accessOf(row).catch(() => null);
  if (access) await post('/auth/logout', {}, access).catch(() => null);
}

export function hasSiloSession(userId: string) {
  return !!db.prepare('SELECT 1 FROM silo_sessions WHERE abs_user_id = ?').get(userId);
}

const renewing = new Map<string, Promise<string | null>>();

/** A live access token for the row, renewing it (once at a time per reader) when it runs out. */
async function accessOf(row: Row, force = false): Promise<string | null> {
  if (!force && row.access_token && row.access_until > Date.now()) {
    try {
      return open(row.access_token);
    } catch {
      /* sealed under another secret: renew */
    }
  }
  const busy = renewing.get(row.abs_user_id);
  if (busy) return busy;
  const job = (async () => {
    let refresh: string;
    try {
      refresh = open(row.refresh_token);
    } catch {
      db.prepare('DELETE FROM silo_sessions WHERE abs_user_id = ?').run(row.abs_user_id);
      return null;
    }
    const res = await post('/auth/refresh', { refresh_token: refresh }).catch(() => null);
    if (!res) return null; // Silo unreachable: keep the session for next time
    if (!res.ok) {
      if (res.status === 401 || res.status === 400 || res.status === 403) {
        // Signed out in Silo, or expired: the reader connects again
        db.prepare('DELETE FROM silo_sessions WHERE abs_user_id = ?').run(row.abs_user_id);
        log.info(`Silo login session of ${row.username} ended (HTTP ${res.status})`);
      }
      return null;
    }
    const t = (await res.json()) as Tokens;
    store(row.abs_user_id, row.username, t, row.profile_id);
    return t.access_token;
  })().finally(() => renewing.delete(row.abs_user_id));
  renewing.set(row.abs_user_id, job);
  return job;
}

/**
 * The reader's Silo login session in the shape of a key, or null when they
 * have none. `profileId` (the TrackHyggeren key's) wins over the stored one.
 */
export async function sessionKey(userId: string, profileId?: string | null, force = false): Promise<SiloKey | null> {
  const row = db.prepare('SELECT * FROM silo_sessions WHERE abs_user_id = ?').get(userId) as Row | undefined;
  if (!row) return null;
  const access = await accessOf(row, force);
  const profile = profileId || row.profile_id;
  if (!access || !profile) return null;
  return { url: config.siloUrl, apiKey: access, profileId: profile };
}
