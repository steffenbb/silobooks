/**
 * Silo API v2 access for e-books.
 *
 * Silo keys are not stored here: Lantern Track (our Yamtrack fork) holds each
 * reader's own Silo API key, and gives Lantern Books one reader's key at a time
 * (POST /bridge/books/silo-key, LANTERN_TRACK_BOOK_SECRET), matched by the
 * reader's Silo login name. Keys are kept in memory for a few minutes only.
 */
import { config } from './config.ts';
import { logger } from './log.ts';
import { thFetch } from './th.ts';
import { parseRetryAfterMs, sleepAbortable, TokenBucket } from './util.ts';

const log = logger('silo');
const KEY_TTL = 10 * 60_000;

export type SiloLane = 'interactive' | 'background';
export interface SiloRequestInit extends RequestInit {
  lane?: SiloLane;
}

/** Background sync/backfill lane (1.5 req/s, burst 5); interactive reading uses its own lane so backfill never starves readers. */
let bgBucket = new TokenBucket(1.5, 5);
let interactiveBucket = new TokenBucket(10, 30);
let cooldownUntil = 0;

/** Epoch ms until which background Silo v2 calls are paused due to a 429 response. */
export function siloCooldownUntil(): number {
  return cooldownUntil;
}

/** Reset rate limiters and cooldown state (for tests). */
export function resetSiloLimiter(opts?: { bgRate?: number; bgBurst?: number }) {
  bgBucket = new TokenBucket(opts?.bgRate ?? 1.5, opts?.bgBurst ?? 5);
  interactiveBucket = new TokenBucket(10, 30);
  cooldownUntil = 0;
}

async function waitCooldown(signal?: AbortSignal | null) {
  while (Date.now() < cooldownUntil) {
    await sleepAbortable(cooldownUntil - Date.now(), signal);
  }
}

export interface SiloKey {
  url: string;
  apiKey: string;
  profileId: string;
}

const keys = new Map<string, { at: number; key: SiloKey | null }>();

/** A reader's own Silo key, or null when they have none in Lantern Track. */
export async function siloKeyFor(username: string): Promise<SiloKey | null> {
  if (!config.lanternTrackUrl || !config.lanternTrackSecret || !username) return null;
  const hit = keys.get(username.toLowerCase());
  if (hit && Date.now() - hit.at < KEY_TTL) return hit.key;
  const res = await thFetch('/bridge/books/silo-key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ silo_username: username }),
  });
  if (!res.ok) throw new Error(`Lantern Track silo-key: HTTP ${res.status}`);
  const j = (await res.json()) as { connected: boolean; silo_url?: string; api_key?: string; profile_id?: string };
  const key = j.connected && j.api_key && j.profile_id && j.silo_url ? { url: j.silo_url.replace(/\/+$/, ''), apiKey: j.api_key, profileId: j.profile_id } : null;
  keys.set(username.toLowerCase(), { at: Date.now(), key });
  return key;
}

/**
 * A key Silo no longer accepts (Lantern Track renewed it): forget it, ask
 * Lantern Track for the reader's current one, and update `k` in place so
 * whoever holds it goes on with the new key. True when the key changed.
 */
async function renewKey(k: SiloKey): Promise<boolean> {
  for (const [name, hit] of keys) {
    if (hit.key?.apiKey !== k.apiKey) continue;
    keys.delete(name);
    const fresh = await siloKeyFor(name).catch(() => null);
    if (!fresh || fresh.apiKey === k.apiKey) return false;
    Object.assign(k, fresh);
    return true;
  }
  return false;
}

export async function siloFetch(k: SiloKey, path: string, init: SiloRequestInit = {}): Promise<Response> {
  const res = await siloSend(k, path, init);
  // A request body that is a stream can not be sent twice
  if (res.status !== 401 || (init.body && typeof init.body !== 'string')) return res;
  if (!(await renewKey(k))) return res;
  return siloSend(k, path, init);
}

async function siloSend(k: SiloKey, path: string, init: SiloRequestInit): Promise<Response> {
  const { lane = 'interactive', ...fetchInit } = init;
  if (lane === 'background') {
    await waitCooldown(fetchInit.signal);
    await bgBucket.take();
    await waitCooldown(fetchInit.signal);
  } else {
    await interactiveBucket.take();
  }
  const headers = new Headers(fetchInit.headers);
  headers.set('Authorization', `Bearer ${k.apiKey}`);
  headers.set('X-Profile-Id', k.profileId);
  if (!headers.has('Accept')) headers.set('Accept', 'application/json');
  headers.set('User-Agent', config.userAgent);
  const res = await fetch(`${k.url}/api/v2${path}`, { ...fetchInit, headers, signal: fetchInit.signal ?? AbortSignal.timeout(60_000) });
  if (res.status === 429) {
    const delayMs = parseRetryAfterMs(res.headers.get('retry-after'));
    const until = Date.now() + delayMs;
    if (until > cooldownUntil) {
      cooldownUntil = until;
      log.warn(`Silo v2 429 on ${path.split('?')[0]}: pausing background calls for ${Math.round(delayMs / 1000)}s`);
    }
  }
  return res;
}

export async function siloJson<T>(k: SiloKey, path: string, init: SiloRequestInit = {}): Promise<T> {
  const res = await siloFetch(k, path, init);
  if (!res.ok) throw new Error(`Silo ${path.split('?')[0]}: HTTP ${res.status} ${(await res.text()).replace(/\s+/g, ' ').slice(0, 300)}`);
  return (await res.json()) as T;
}
