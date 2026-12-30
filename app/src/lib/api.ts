import { auth } from './auth.svelte.ts';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Reads give up after this long, so a weak signal falls back to the saved copy instead of hanging. */
const READ_TIMEOUT = 12_000;

async function request<T>(method: string, path: string, body?: unknown, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: method === 'GET' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(READ_TIMEOUT) : undefined,
    ...init,
  });
  if (res.status === 401 && !path.startsWith('/api/auth/login')) {
    auth.expired();
    throw new ApiError(401, 'unauthenticated');
  }
  if (!res.ok) {
    let msg = res.statusText;
    try {
      msg = ((await res.json()) as { error?: string }).error ?? msg;
    } catch {
      /* not json */
    }
    throw new ApiError(res.status, msg);
  }
  const text = await res.text();
  if (!text) return null as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as T; // Silo answers some writes with a bare "OK"
  }
}

export const api = {
  get: <T>(p: string, init?: RequestInit) => request<T>('GET', p, undefined, init),
  post: <T>(p: string, b?: unknown) => request<T>('POST', p, b ?? {}),
  patch: <T>(p: string, b?: unknown) => request<T>('PATCH', p, b ?? {}),
  put: <T>(p: string, b?: unknown) => request<T>('PUT', p, b ?? {}),
  del: <T>(p: string) => request<T>('DELETE', p),
};

/** Silo (Audiobookshelf API) through the Lantern Books relay. */
export const abs = {
  get: <T>(p: string, init?: RequestInit) => api.get<T>(`/api/abs${p}`, init),
  post: <T>(p: string, b?: unknown) => api.post<T>(`/api/abs${p}`, b),
  patch: <T>(p: string, b?: unknown) => api.patch<T>(`/api/abs${p}`, b),
  del: <T>(p: string) => api.del<T>(`/api/abs${p}`),
};

/** The server keeps covers at these widths: asking for the same one means the browser's copy is reused. */
const COVER_STEPS = [160, 320, 480, 800];
export const coverUrl = (id: string, w = 400) => `/api/cover/${encodeURIComponent(id)}?w=${COVER_STEPS.find((x) => x >= w) ?? 800}`;
export const fileUrl = (itemId: string, ino: string) => `/api/abs/api/items/${encodeURIComponent(itemId)}/file/${encodeURIComponent(ino)}`;
export const freeAudioUrl = (url: string) => `/api/free/audio?u=${encodeURIComponent(url)}`;
/** A free book's cover: our own resized copy (new books), or the source's through the audio relay (older downloads). */
export const freeCover = (url: string | null | undefined, w = 400) => (!url ? undefined : url.startsWith('/') ? `${url}?w=${w}` : freeAudioUrl(url));

/** Simple in-memory + sessionStorage cache for GETs, so navigating back is instant. */
const mem = new Map<string, { at: number; data: unknown }>();
const inflight = new Map<string, Promise<unknown>>();

/** Cached data, and one request at a time per key: two parts of a page asking at once share it. */
export function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = mem.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return Promise.resolve(hit.data as T);
  const running = inflight.get(key);
  if (running) return running as Promise<T>;
  const p = loadCached(key, load).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

async function loadCached<T>(key: string, load: () => Promise<T>): Promise<T> {
  try {
    const data = await load();
    // An empty list is usually "not ready yet" (e.g. catalogue still syncing): do not keep it.
    if (Array.isArray(data) && !data.length) return data;
    if (mem.size >= 250) {
      const oldest = mem.keys().next().value;
      if (oldest !== undefined) mem.delete(oldest);
    }
    mem.set(key, { at: Date.now(), data });
    const entry = JSON.stringify({ at: Date.now(), data });
    try {
      localStorage.setItem(`bh.c.${key}`, entry);
      touch(key);
    } catch {
      // Full: make room among the cached copies (never the settings or the reader's places), then try once more.
      pruneCache(60);
      try {
        localStorage.setItem(`bh.c.${key}`, entry);
      } catch {
        /* still too big: memory only */
      }
    }
    return data;
  } catch (e) {
    // Offline or server trouble: fall back to the last known copy. A clear answer
    // (not found, no access, signed out) is passed on instead.
    if (e instanceof ApiError && e.status < 500) throw e;
    const stored = peek<T>(key);
    if (stored !== undefined) return stored;
    throw e;
  }
}
export function peek<T>(key: string): T | undefined {
  const hit = mem.get(key);
  if (hit) return hit.data as T;
  const stored = typeof localStorage !== 'undefined' ? localStorage.getItem(`bh.c.${key}`) : null;
  try {
    return stored ? (JSON.parse(stored) as { data: T }).data : undefined;
  } catch {
    return undefined; // a broken copy: as if there were none
  }
}
export function invalidate(prefix: string) {
  for (const k of mem.keys()) if (k.startsWith(prefix)) mem.delete(k);
}

// When each cached copy was saved, in one small entry: pruning reads this, not every copy.
const INDEX = 'bh.c-index';
let index: Record<string, number> | null = null;
function loadIndex(): Record<string, number> {
  if (index) return index;
  try {
    index = JSON.parse(localStorage.getItem(INDEX) ?? 'null') as Record<string, number> | null;
  } catch {
    index = null;
  }
  if (!index) {
    // First run with the index: build it once from the copies themselves.
    index = {};
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k?.startsWith('bh.c.')) continue;
      try {
        index[k.slice(5)] = (JSON.parse(localStorage.getItem(k) ?? '{}') as { at?: number }).at ?? 0;
      } catch {
        index[k.slice(5)] = 0;
      }
    }
  }
  return index;
}
let indexTimer: ReturnType<typeof setTimeout> | null = null;
function touch(key: string) {
  loadIndex()[key] = Date.now();
  indexTimer ??= setTimeout(() => {
    indexTimer = null;
    try {
      localStorage.setItem(INDEX, JSON.stringify(index));
    } catch {
      /* full: rebuilt next time */
    }
  }, 2000);
}

/** Keep at most `keep` cached copies in localStorage, the newest. Every book page adds a few. */
export function pruneCache(keep = 250) {
  const idx = loadIndex();
  const keys = Object.keys(idx).sort((a, b) => idx[b]! - idx[a]!);
  for (const k of keys.slice(keep)) {
    localStorage.removeItem(`bh.c.${k}`);
    delete idx[k];
  }
  try {
    localStorage.setItem(INDEX, JSON.stringify(idx));
  } catch {
    /* ignore */
  }
}

/** Forget everything cached for the signed-in reader (logout, or someone else signs in). */
export function clearUserCache() {
  mem.clear();
  mePromise = null;
  meAt = 0;
  const drop: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (
      k &&
      (k.startsWith('bh.c.') ||
        k.startsWith('bh.ann.') ||
        k.startsWith('bh.loc.') ||
        ['bh.progress', 'bh.last', 'bh.recent', 'bh.ebook.places', 'bh.recs.sig'].includes(k))
    ) {
      drop.push(k);
    }
  }
  for (const k of drop) localStorage.removeItem(k);
  localStorage.removeItem(INDEX);
  index = {};
  if (typeof caches !== 'undefined') void caches.delete('bh-ebooks-v1').catch(() => {});
}

if (typeof localStorage !== 'undefined') {
  // Tidy up when the phone has nothing else to do.
  const idle = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
  setTimeout(() => (idle ? idle(() => pruneCache(), { timeout: 10_000 }) : pruneCache()), 8000);
}

/** Your listening places and bookmarks: one request shared by everything that needs them at the same moment. */
type Me = { mediaProgress: import('./types.ts').Progress[]; bookmarks: { libraryItemId: string; time: number; title: string; createdAt: number }[] };
let meAt = 0;
let mePromise: Promise<Me> | null = null;
export function loadMe(fresh = false): Promise<Me> {
  const age = Date.now() - meAt;
  if (mePromise && (fresh ? age < 400 : age < 30_000)) return mePromise;
  meAt = Date.now();
  const p = api.get<Me>('/api/me/lite');
  mePromise = p;
  p.catch(() => {
    if (mePromise === p) mePromise = null;
  });
  return p;
}
