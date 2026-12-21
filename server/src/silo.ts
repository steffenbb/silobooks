/**
 * Silo API v2 access for e-books.
 *
 * Silo keys are not stored here: TrackHyggeren (our Yamtrack fork) holds each
 * reader's own Silo API key, and gives BookHyggeren one reader's key at a time
 * (POST /bridge/books/silo-key, TRACKHYGGEREN_BOOK_SECRET), matched by the
 * reader's Silo login name. Keys are kept in memory for a few minutes only.
 */
import { config } from './config.ts';
import { thFetch } from './th.ts';

const KEY_TTL = 10 * 60_000;

export interface SiloKey {
  url: string;
  apiKey: string;
  profileId: string;
}

const keys = new Map<string, { at: number; key: SiloKey | null }>();

/** A reader's own Silo key, or null when they have none in TrackHyggeren. */
export async function siloKeyFor(username: string): Promise<SiloKey | null> {
  if (!config.trackhyggerenUrl || !config.trackhyggerenSecret || !username) return null;
  const hit = keys.get(username.toLowerCase());
  if (hit && Date.now() - hit.at < KEY_TTL) return hit.key;
  const res = await thFetch('/bridge/books/silo-key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ silo_username: username }),
  });
  if (!res.ok) throw new Error(`TrackHyggeren silo-key: HTTP ${res.status}`);
  const j = (await res.json()) as { connected: boolean; silo_url?: string; api_key?: string; profile_id?: string };
  const key = j.connected && j.api_key && j.profile_id && j.silo_url ? { url: j.silo_url.replace(/\/+$/, ''), apiKey: j.api_key, profileId: j.profile_id } : null;
  keys.set(username.toLowerCase(), { at: Date.now(), key });
  return key;
}

/**
 * A key Silo no longer accepts (TrackHyggeren renewed it): forget it, ask
 * TrackHyggeren for the reader's current one, and update `k` in place so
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

export async function siloFetch(k: SiloKey, path: string, init: RequestInit = {}): Promise<Response> {
  const res = await siloSend(k, path, init);
  // A request body that is a stream can not be sent twice
  if (res.status !== 401 || (init.body && typeof init.body !== 'string')) return res;
  if (!(await renewKey(k))) return res;
  return siloSend(k, path, init);
}

async function siloSend(k: SiloKey, path: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${k.apiKey}`);
  headers.set('X-Profile-Id', k.profileId);
  if (!headers.has('Accept')) headers.set('Accept', 'application/json');
  headers.set('User-Agent', config.userAgent);
  return fetch(`${k.url}/api/v2${path}`, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(60_000) });
}

export async function siloJson<T>(k: SiloKey, path: string, init: RequestInit = {}): Promise<T> {
  const res = await siloFetch(k, path, init);
  if (!res.ok) throw new Error(`Silo ${path.split('?')[0]}: HTTP ${res.status} ${(await res.text()).replace(/\s+/g, ' ').slice(0, 300)}`);
  return (await res.json()) as T;
}
