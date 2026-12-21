import { CHUNK, AUDIO_CACHE, chunkKey, idb, type Download, type DlFile } from './store.ts';
import { abs, coverUrl, fileUrl, freeAudioUrl, freeCover } from './api.ts';
import { toast } from './toast.svelte.ts';
import { t } from './i18n.svelte.ts';
import { settings } from './settings.svelte.ts';
import { buzz } from './haptics.ts';
import { report } from './report.ts';
import { enablePush } from './push.svelte.ts';

export interface DlState {
  status: Download['status'];
  progress: number; // 0..1
}

/** Reactive view of all downloads, keyed by book id. */
export const downloads = $state<{ map: Record<string, DlState>; usage: number; quota: number; persisted: boolean }>({
  map: {},
  usage: 0,
  quota: 0,
  persisted: false,
});

const controllers = new Map<string, AbortController>();
let pumping = false;

// ---------------- background downloads ----------------
// Chrome (Android and desktop) can carry a download on with the app closed: Background
// Fetch shows its own persistent progress notification, and the service worker stores
// the files when they are in. Elsewhere (Safari, Firefox) downloads run in the app.

interface BgRegistration extends EventTarget {
  id: string;
  downloaded: number;
  downloadTotal: number;
  result: '' | 'success' | 'failure';
  failureReason: string;
  abort(): Promise<boolean>;
}
interface BgManager {
  fetch(id: string, requests: string[], options: { title: string; icons: { src: string; sizes: string; type: string }[]; downloadTotal?: number }): Promise<BgRegistration>;
  get(id: string): Promise<BgRegistration | undefined>;
  getIds(): Promise<string[]>;
}
const BG = 'dl:';

/** Can this browser download in the background? */
export const canBackground = () => typeof window !== 'undefined' && 'BackgroundFetchManager' in window && 'serviceWorker' in navigator && !import.meta.env.DEV;

async function bgManager(): Promise<BgManager | null> {
  if (!canBackground()) return null;
  const reg = await Promise.race([navigator.serviceWorker.ready, new Promise<null>((r) => setTimeout(() => r(null), 3000))]);
  return ((reg as (ServiceWorkerRegistration & { backgroundFetch?: BgManager }) | null)?.backgroundFetch ?? null);
}

/** Notifications as the reader has them: 'granted', 'denied', 'default', or 'unsupported'. */
export const notifyState = $state({ value: typeof Notification === 'undefined' ? 'unsupported' : Notification.permission });

/**
 * Before a download: ask for notifications if they have not been asked for yet (so we can say
 * when a book is in, also with the app closed). Called straight from the tap, while the browser
 * still counts it as the reader's own action. Downloads go ahead whatever the answer.
 */
export async function askNotifications(): Promise<void> {
  if (typeof Notification === 'undefined' || Notification.permission !== 'default') return;
  try {
    notifyState.value = await Notification.requestPermission();
  } catch {
    /* old browsers want a callback; skip */
  }
  // Allowed: sign this device up for news about people you follow, too.
  if (notifyState.value === 'granted') void enablePush();
}

/** Follow a background download's progress while the app is open. */
function watchBg(reg: BgRegistration, id: string) {
  const update = () => {
    const total = reg.downloadTotal || 0;
    if (reg.result) return; // the service worker reports the end
    downloads.map[id] = { status: 'downloading', progress: total ? Math.min(0.99, reg.downloaded / total) : (downloads.map[id]?.progress ?? 0) };
    // Our own progress notification too: the browser's own is not shown everywhere.
    void getDownload(id).then((d) => d && progressNotice({ ...d, bytesDone: reg.downloaded, bytesTotal: total || d.bytesTotal }));
  };
  reg.addEventListener('progress', update);
  update();
}

/** Hand a book to the browser to fetch in the background. False when it cannot (then the app does it). */
async function startBg(d: Download): Promise<boolean> {
  if (!settings.bgDownloads) return false;
  const mgr = await bgManager();
  if (!mgr) {
    diag('in-app', canBackground() ? 'no service worker' : 'no Background Fetch');
    return false;
  }
  try {
    const existing = await mgr.get(BG + d.id);
    const reg =
      existing ??
      (await mgr.fetch(
        BG + d.id,
        d.files.map((f) => f.url),
        {
          title: d.title,
          icons: [{ src: d.kind === 'abs' ? coverUrl(d.id, 256) : (freeCover((d.item as { coverUrl?: string }).coverUrl ?? null, 256) ?? '/icons/icon-192.png'), sizes: '256x256', type: 'image/webp' }],
          // Exact sizes only: going over the total makes the browser cancel the download.
          downloadTotal: d.kind === 'abs' && d.bytesTotal ? d.bytesTotal : undefined,
        },
      ));
    const db = await idb();
    d.status = 'downloading';
    d.bg = true;
    d.bytesDone = 0;
    for (const f of d.files) f.done = [];
    await db.put('downloads', d);
    watchBg(reg, d.id);
    diag('background', existing ? 'reattached' : 'started');
    return true;
  } catch (e) {
    // Not allowed, or too big for the browser's quota: download in the app instead.
    diag('in-app', `background refused: ${e instanceof Error ? `${e.name} ${e.message}` : String(e)}`);
    return false;
  }
}

/** Pick up background downloads that were running when the app was last open. */
async function reattachBg() {
  const mgr = await bgManager();
  if (!mgr) return;
  for (const key of await mgr.getIds().catch(() => [] as string[])) {
    if (!key.startsWith(BG)) continue;
    const reg = await mgr.get(key);
    if (reg) watchBg(reg, key.slice(BG.length));
  }
}

async function abortBg(id: string) {
  const mgr = await bgManager();
  const reg = await mgr?.get(BG + id).catch(() => undefined);
  await reg?.abort().catch(() => false);
}

// The service worker tells open windows when a background download ended.
if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e: MessageEvent) => {
    const m = e.data as { type?: string; id?: string; ok?: boolean; title?: string } | null;
    if (m?.type !== 'bh-download') return;
    void refreshDownloads();
    if (m.ok) {
      toast(t('toast.downloadDone', { title: m.title ?? '' }), 'download');
    } else if (m.ok === false) toast(t('toast.downloadFailed', { title: m.title ?? '' }), 'error');
  });
}

let reattached = false;
export async function refreshDownloads() {
  const all = await (await idb()).getAll('downloads');
  const map: Record<string, DlState> = {};
  for (const d of all) map[d.id] = { status: d.status, progress: d.bytesTotal ? d.bytesDone / d.bytesTotal : 0, ...(d.bg && downloads.map[d.id] ? { progress: downloads.map[d.id]!.progress } : {}) };
  downloads.map = map;
  if (!reattached) {
    reattached = true;
    void reattachBg();
  }
  await refreshStorage();
}

export async function refreshStorage() {
  const est = await navigator.storage?.estimate?.().catch(() => undefined);
  downloads.usage = est?.usage ?? 0;
  downloads.quota = est?.quota ?? 0;
  downloads.persisted = (await navigator.storage?.persisted?.().catch(() => false)) ?? false;
}

export async function requestPersist() {
  const ok = (await navigator.storage?.persist?.().catch(() => false)) ?? false;
  downloads.persisted = ok;
  return ok;
}

export async function listDownloads(): Promise<Download[]> {
  return (await (await idb()).getAll('downloads')).sort((a, b) => b.createdAt - a.createdAt);
}

export async function getDownload(id: string) {
  return (await idb()).get('downloads', id);
}

async function fetchCover(id: string, kind: Download['kind'], remote?: string | null): Promise<Blob | undefined> {
  try {
    const res = await fetch(kind === 'abs' ? coverUrl(id, 600) : (freeCover(remote, 600) ?? ''));
    return res.ok ? await res.blob() : undefined;
  } catch {
    return undefined;
  }
}

interface AbsAudioFile {
  ino: string;
  mimeType?: string;
  duration?: number;
  metadata: { size: number; filename: string };
}

/** Queue an ABS book for offline listening. */
export async function downloadAbs(item: {
  id: string;
  media: { metadata: { title: string; authorName?: string }; audioFiles?: AbsAudioFile[]; tracks?: AbsAudioFile[] };
}, chapters?: Download['chapters']) {
  let full = item;
  if (!item.media.audioFiles?.length) full = await abs.get(`/api/items/${item.id}?expanded=1`);
  const files: DlFile[] = (full.media.audioFiles ?? []).map((f) => ({
    url: fileUrl(item.id, f.ino),
    size: f.metadata.size,
    mime: f.mimeType ?? 'audio/mpeg',
    chunks: Math.max(1, Math.ceil(f.metadata.size / CHUNK)),
    done: [],
    duration: f.duration ?? null,
    title: f.metadata.filename,
  }));
  await enqueue({
    id: item.id,
    kind: 'abs',
    title: full.media.metadata.title,
    author: full.media.metadata.authorName ?? null,
    files,
    item: full,
    chapters,
  });
}

export async function downloadFree(book: { id: string; title: string; author: string | null; coverUrl: string | null; tracks: { title: string; url: string; duration: number | null }[] }) {
  const files: DlFile[] = [];
  for (const tr of book.tracks) {
    // Ask for the size first so the file can be split into resumable chunks.
    let size = 0;
    try {
      const head = await fetch(freeAudioUrl(tr.url), { headers: { Range: 'bytes=0-0' } });
      size = Number(/\/(\d+)$/.exec(head.headers.get('content-range') ?? '')?.[1] ?? 0);
      await head.body?.cancel();
    } catch {
      /* offline */
    }
    files.push({ url: freeAudioUrl(tr.url), size, mime: 'audio/mpeg', chunks: Math.max(1, Math.ceil(size / CHUNK)), done: [], title: tr.title, duration: tr.duration });
  }
  await enqueue({ id: book.id, kind: 'free', title: book.title, author: book.author, files, item: book });
}

async function enqueue(d: Omit<Download, 'status' | 'bytesTotal' | 'bytesDone' | 'createdAt'>) {
  const db = await idb();
  const existing = await db.get('downloads', d.id);
  if (existing && existing.status !== 'error') {
    if (existing.status === 'paused') await resume(d.id);
    return;
  }
  const bytesTotal = d.files.reduce((s, f) => s + f.size, 0);
  const est = await navigator.storage?.estimate?.().catch(() => undefined);
  if (est?.quota && est.usage !== undefined && est.quota - est.usage < bytesTotal * 1.05) {
    toast(t('toast.storageFull'), 'error');
    return;
  }
  void requestPersist();
  const cover = await fetchCover(d.id, d.kind, (d.item as { coverUrl?: string }).coverUrl);
  // Book data may arrive as reactive proxies, which IndexedDB cannot clone.
  const plain = $state.snapshot(d) as typeof d;
  const notify = {
    done: t('notify.downloadDone', { title: d.title }),
    failed: t('notify.downloadFailed', { title: d.title }),
    body: t('notify.downloadBody'),
    url: d.kind === 'abs' ? `/book/${encodeURIComponent(d.id)}` : `/free/${encodeURIComponent(d.id)}`,
  };
  await db.put('downloads', { ...plain, cover, notify, status: 'queued', bytesTotal, bytesDone: 0, createdAt: Date.now() });
  downloads.map[d.id] = { status: 'queued', progress: 0 };
  buzz('light');
  void pump();
}

export async function pause(id: string) {
  controllers.get(id)?.abort();
  void clearNotice(id);
  const db = await idb();
  const d = await db.get('downloads', id);
  if (d && d.status !== 'done') {
    // A background download cannot pause: it stops, and starts over when resumed.
    if (d.bg) {
      d.bg = false;
      d.bytesDone = 0;
      await abortBg(id);
    }
    d.status = 'paused';
    await db.put('downloads', d);
    downloads.map[id] = { status: 'paused', progress: d.bytesTotal ? d.bytesDone / d.bytesTotal : 0 };
  }
}

export async function resume(id: string) {
  const db = await idb();
  const d = await db.get('downloads', id);
  if (d && d.status !== 'done') {
    d.status = 'queued';
    await db.put('downloads', d);
    downloads.map[id] = { status: 'queued', progress: d.bytesTotal ? d.bytesDone / d.bytesTotal : 0 };
    void pump();
  }
}

export async function removeDownload(id: string) {
  controllers.get(id)?.abort();
  void clearNotice(id);
  void abortBg(id);
  const db = await idb();
  const d = await db.get('downloads', id);
  await db.delete('downloads', id);
  delete downloads.map[id];
  const cache = await caches.open(AUDIO_CACHE);
  if (d) for (let f = 0; f < d.files.length; f++) for (let c = 0; c < d.files[f]!.chunks; c++) await cache.delete(chunkKey(id, f, c));
  await refreshStorage();
}

function onWifiOk(): boolean {
  if (!settings.wifiOnly) return true;
  const c = (navigator as Navigator & { connection?: { type?: string } }).connection;
  return !c?.type || c.type === 'wifi' || c.type === 'ethernet';
}

/** Process the queue one book at a time, two chunks in parallel. */
export async function pump() {
  if (pumping || !navigator.onLine || !onWifiOk()) return;
  pumping = true;
  try {
    const db = await idb();
    // Queued books go to the browser's background download where it can, all at once;
    // the rest download here, one at a time.
    for (const d of (await db.getAll('downloads')).filter((x) => x.status === 'queued')) await startBg(d);
    for (;;) {
      const all = await db.getAll('downloads');
      const next = all.filter((d) => !d.bg && (d.status === 'queued' || d.status === 'downloading')).sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!next) break;
      await runDownload(next);
    }
  } finally {
    pumping = false;
    void refreshStorage();
  }
}

async function runDownload(d: Download) {
  const db = await idb();
  const cache = await caches.open(AUDIO_CACHE);
  const ctrl = new AbortController();
  controllers.set(d.id, ctrl);
  d.status = 'downloading';
  await db.put('downloads', d);
  downloads.map[d.id] = { status: 'downloading', progress: d.bytesTotal ? d.bytesDone / d.bytesTotal : 0 };
  let lastSave = 0;
  try {
    for (let fi = 0; fi < d.files.length; fi++) {
      const f = d.files[fi]!;
      const todo = Array.from({ length: f.chunks }, (_, i) => i).filter((i) => !f.done.includes(i));
      const worker = async () => {
        for (;;) {
          const c = todo.shift();
          if (c === undefined) return;
          const start = c * CHUNK;
          const end = f.size ? Math.min(f.size, start + CHUNK) - 1 : undefined;
          let buf: ArrayBuffer | null = null;
          for (let attempt = 0; attempt < 4 && !buf; attempt++) {
            try {
              const res = await fetch(f.url, { headers: { Range: `bytes=${start}-${end ?? ''}` }, signal: ctrl.signal, credentials: 'same-origin' });
              if (res.status === 401) throw new Error('unauthenticated');
              if (!res.ok) throw new Error(`HTTP ${res.status}`);
              buf = await res.arrayBuffer();
              if (!f.size) f.size = buf.byteLength; // unknown size: single chunk
            } catch (e) {
              if (ctrl.signal.aborted || String(e).includes('unauthenticated')) throw e;
              await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
            }
          }
          if (!buf) throw new Error('chunk failed');
          await cache.put(chunkKey(d.id, fi, c), new Response(buf, { headers: { 'content-type': f.mime, 'content-length': String(buf.byteLength) } }));
          f.done.push(c);
          d.bytesDone += buf.byteLength;
          downloads.map[d.id] = { status: 'downloading', progress: d.bytesTotal ? Math.min(1, d.bytesDone / d.bytesTotal) : 0 };
          void progressNotice(d);
          if (Date.now() - lastSave > 1500) {
            lastSave = Date.now();
            await db.put('downloads', d);
          }
        }
      };
      await Promise.all([worker(), worker()]);
    }
    d.status = 'done';
    d.bytesDone = d.bytesTotal = d.files.reduce((s, f) => s + f.size, 0);
    await db.put('downloads', d);
    downloads.map[d.id] = { status: 'done', progress: 1 };
    toast(t('toast.downloadDone', { title: d.title }), 'download');
    buzz('success');
    void endNotice(d, true);
  } catch (e) {
    const latest = await db.get('downloads', d.id);
    if (!latest) return; // removed meanwhile
    if (ctrl.signal.aborted) {
      latest.files = d.files;
      latest.bytesDone = d.bytesDone;
      await db.put('downloads', latest);
      return;
    }
    d.status = 'error';
    d.error = String(e);
    await db.put('downloads', d);
    downloads.map[d.id] = { status: 'error', progress: d.bytesDone / (d.bytesTotal || 1) };
    toast(t('toast.downloadFailed', { title: d.title }), 'error');
    void endNotice(d, false);
  } finally {
    controllers.delete(d.id);
  }
}

addEventListener('online', () => void pump());

// ---------------- notifications for downloads in the app ----------------
// Where the browser cannot download in the background (Safari, Firefox), or declines to,
// the app keeps one quiet notification per book up to date while it downloads, and turns
// it into "is downloaded" (or "failed") at the end. Same tag, so it never stacks up.

const noticeAt = new Map<string, number>();

function canNotify() {
  return typeof Notification !== 'undefined' && Notification.permission === 'granted' && 'serviceWorker' in navigator;
}

async function notice(id: string, title: string, options: NotificationOptions) {
  const reg = await navigator.serviceWorker.getRegistration().catch(() => undefined);
  await reg?.showNotification(title, { tag: `dl-${id}`, icon: '/icons/icon-192.png', badge: '/icons/badge-96.png', ...options }).catch(() => {});
}

async function progressNotice(d: Download) {
  if (!canNotify() || d.status === 'done' || d.status === 'error' || d.status === 'paused') return;
  const now = Date.now();
  if (now - (noticeAt.get(d.id) ?? 0) < 3000) return;
  noticeAt.set(d.id, now);
  const pct = d.bytesTotal ? Math.min(99, Math.floor((d.bytesDone / d.bytesTotal) * 100)) : 0;
  const body = d.bytesTotal ? `${pct} % · ${mb(d.bytesDone)} / ${mb(d.bytesTotal)}` : mb(d.bytesDone);
  await notice(d.id, t('notify.downloading', { title: d.title }), { body, silent: true, data: { url: '/library?tab=downloads' } } as NotificationOptions);
}

async function endNotice(d: Download, ok: boolean) {
  noticeAt.delete(d.id);
  if (!canNotify() || !d.notify) return;
  await notice(d.id, ok ? d.notify.done : d.notify.failed, { body: ok ? d.notify.body : undefined, data: { url: ok ? d.notify.url : '/library?tab=downloads' } });
}

/** Take a book's download notification away (paused or removed). */
async function clearNotice(id: string) {
  noticeAt.delete(id);
  const reg = await navigator.serviceWorker?.getRegistration().catch(() => undefined);
  for (const n of (await reg?.getNotifications({ tag: `dl-${id}` }).catch(() => [])) ?? []) n.close();
}

const mb = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1).replace('.', ',')} GB` : `${Math.round(b / 1e6)} MB`);

/** Which way a download went, so a missing notification can be traced in the server log. */
function diag(path: string, detail: string) {
  report('download', `${path}: ${detail}`, { notifications: typeof Notification === 'undefined' ? 'unsupported' : Notification.permission });
}
