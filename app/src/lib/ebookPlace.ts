/**
 * Where you are in each e-book, kept on the device first and sent to Silo after.
 * Read on a plane: the place is kept here, opens there next time, and goes to Silo
 * (with the time you were really there) when you are back online.
 */
export interface LocalPlace {
  fileId: string;
  location: string;
  progress: number;
  at: number;
  sent: boolean;
}

const KEY = 'bh.ebook.places';
const KEEP = 40;

function all(): Record<string, LocalPlace> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, LocalPlace>;
  } catch {
    return {};
  }
}
function store(m: Record<string, LocalPlace>) {
  const ids = Object.keys(m).sort((a, b) => m[b]!.at - m[a]!.at);
  for (const id of ids.slice(KEEP)) if (m[id]!.sent) delete m[id];
  try {
    localStorage.setItem(KEY, JSON.stringify(m));
  } catch {
    /* full: the server copy stands */
  }
}

export function localPlace(id: string): LocalPlace | undefined {
  return all()[id];
}

async function send(id: string, p: LocalPlace): Promise<boolean> {
  try {
    const res = await fetch(`/api/ebooks/${encodeURIComponent(id)}/progress`, {
      method: 'PUT',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileId: p.fileId, location: p.location, progress: p.progress, at: p.at }),
    });
    // 4xx: this place will never be taken (bad book, not allowed): do not keep trying.
    return res.ok || (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 408 && res.status !== 429);
  } catch {
    return false;
  }
}

/** Persist the place on this device immediately without sending over the network. */
export function storeLocalPlace(id: string, p: Omit<LocalPlace, 'at' | 'sent'>, at = Date.now()) {
  const m = all();
  m[id] = { ...p, at, sent: false };
  store(m);
}

/** Keep the place here, then send it. */
export async function savePlace(id: string, p: Omit<LocalPlace, 'at' | 'sent'>, at = Date.now()) {
  const m = all();
  m[id] = { ...p, at, sent: false };
  store(m);
  if (!navigator.onLine) return;
  if (await send(id, m[id]!)) markSent(id, at);
}

function markSent(id: string, at: number) {
  const m = all();
  if (m[id] && m[id]!.at === at) {
    m[id]!.sent = true;
    store(m);
  }
  localStorage.setItem('bh.syncedAt', String(Date.now()));
}

/** Send places kept while offline. */
let flushing = false;
export async function flushPlaces() {
  if (flushing || !navigator.onLine) return;
  flushing = true;
  try {
    for (const [id, p] of Object.entries(all())) {
      if (!p.sent && (await send(id, p))) markSent(id, p.at);
    }
  } finally {
    flushing = false;
  }
}

/** Places read here that have not reached Silo yet. */
export function unsentPlaces(): number {
  return Object.values(all()).filter((p) => !p.sent).length;
}

export function forgetPlaces() {
  localStorage.removeItem(KEY);
}

if (typeof window !== 'undefined') addEventListener('online', () => void flushPlaces());
