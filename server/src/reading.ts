/**
 * Reading e-books, with the reader's own Silo key, and carrying a place
 * between an e-book and its audiobook versions.
 *
 * Progress is saved to Silo (so Silo's own reader agrees), mirrored here, and
 * queued for Lantern Track like listening progress (it turns the fraction into
 * pages). Switching between formats goes by the fraction of the book: the
 * newest place in any version of the work wins.
 */
import type { Session } from './abs.ts';
import { getMe } from './abs.ts';
import { getBook, getBooks, versionsOf } from './catalog.ts';
import { db } from './db.ts';
import { contentIdOf, isEbookId, markEbookRemoved, wantDetailOf } from './ebooks.ts';
import { siloFetch, siloKeyFor, type SiloKey } from './silo.ts';
import { hasSiloSession, sessionKey } from './siloSession.ts';
import { queueProgress } from './lanternTrack.ts';
import { logger } from './log.ts';

const log = logger('reading');

export class ReadingError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

async function keyFor(s: Session) {
  const k = await siloKeyFor(s.username).catch(() => null);
  if (k) return k;
  // No Lantern Track key: the reader's own Silo login does the same work
  const own = await sessionKey(s.absUserId);
  if (!own) throw new ReadingError('no-silo-key', 403);
  return own;
}

/**
 * What opens e-book files: the reader's own Silo login session (keys may not
 * read them), acting as the same profile as their key.
 */
async function fileKeyFor(s: Session, force = false) {
  const k = await siloKeyFor(s.username).catch(() => null);
  return sessionKey(s.absUserId, k?.profileId, force);
}

export interface EbookFile {
  fileId: string;
  name: string;
  format: string;
  size: number;
}

export interface EbookPlace {
  fileId: string | null;
  location: string | null;
  progress: number;
  updatedAt: number;
}

const mirror = db.prepare(
  `INSERT INTO ebook_progress (abs_user_id, book_id, file_id, location, progress, updated_at) VALUES (?, ?, ?, ?, ?, ?)
   ON CONFLICT(abs_user_id, book_id) DO UPDATE SET file_id = excluded.file_id, location = excluded.location,
     progress = excluded.progress, updated_at = excluded.updated_at WHERE excluded.updated_at >= ebook_progress.updated_at`,
);
const local = db.prepare('SELECT file_id, location, progress, updated_at FROM ebook_progress WHERE abs_user_id = ? AND book_id = ?');

function localPlace(userId: string, id: string): EbookPlace | null {
  const r = local.get(userId, id) as { file_id: string | null; location: string | null; progress: number; updated_at: number } | undefined;
  return r ? { fileId: r.file_id, location: r.location, progress: r.progress, updatedAt: r.updated_at } : null;
}

/** The reader's place in an e-book: Silo's (which other Silo apps also move) or ours, whichever is newer. */
async function placeOf(s: Session, id: string): Promise<EbookPlace | null> {
  const mine = localPlace(s.absUserId, id);
  try {
    const k = await keyFor(s);
    const res = await siloFetch(k, `/ebooks/${encodeURIComponent(contentIdOf(id))}/progress`, { signal: AbortSignal.timeout(8_000) });
    if (res.ok) {
      const p = ((await res.json()) as { progress?: { file_id: string; location: string; progress: number; updated_at: string } }).progress;
      if (p) {
        const at = Date.parse(p.updated_at);
        if (!mine || at > mine.updatedAt) {
          mirror.run(s.absUserId, id, p.file_id, p.location, p.progress, at);
          return { fileId: p.file_id, location: p.location, progress: p.progress, updatedAt: at };
        }
      }
    }
  } catch {
    /* Silo unreachable: our copy */
  }
  return mine;
}

const filesCache = new Map<string, { at: number; files: EbookFile[] }>();
const detailAt = db.prepare('SELECT detail_at FROM books WHERE id = ?');

/** An e-book's files, as Silo lists them for this reader (kept a few minutes: they rarely change). */
async function filesOf(k: SiloKey, id: string): Promise<EbookFile[]> {
  const hit = filesCache.get(`${k.profileId}:${id}`);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.files;
  const res = await siloFetch(k, `/catalog/items/${encodeURIComponent(contentIdOf(id))}/versions`, { signal: AbortSignal.timeout(20_000) });
  if (res.status === 404) {
    markEbookRemoved(id);
    throw new ReadingError('gone', 404);
  }
  if (res.status === 403) throw new ReadingError('not-allowed', 403);
  if (!res.ok) throw new ReadingError('silo-error', 502);
  const v = (await res.json()) as { items: { file_id: string; file_name: string; container: string; file_size: number }[] };
  const files: EbookFile[] = v.items.map((f) => ({ fileId: f.file_id, name: f.file_name, format: formatOf(f.container, f.file_name), size: f.file_size }));
  // The reader opens the first one: EPUB, then PDF, then whatever else there is.
  files.sort((a, b) => FORMAT_RANK(a.format) - FORMAT_RANK(b.format));
  if (filesCache.size > 2000) filesCache.clear();
  filesCache.set(`${k.profileId}:${id}`, { at: Date.now(), files });
  return files;
}

function formatOf(container: string | undefined, name: string): string {
  const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
  const c = (container || ext).toLowerCase();
  if (c.includes('epub') || ext === 'epub') return 'epub';
  if (c.includes('pdf')) return 'pdf';
  if (c === 'azw3' || c === 'azw' || c === 'kf8' || c === 'mobi' || c === 'prc') return 'mobi';
  if (c.includes('fb2')) return 'fb2';
  if (c === 'cbz' || c === 'cbr') return c;
  return c || 'unknown';
}
const FORMAT_RANK = (f: string) => ['epub', 'pdf', 'fb2', 'cbz', 'mobi'].indexOf(f) + 1 || 9;

const scopeChecks = new Map<string, { at: number; blocked: boolean }>();
/**
 * Whether this reader's key is kept from e-book files by its scopes (a HEAD,
 * which starts no conversion). The same for every book, so asked once an hour per key.
 */
async function scopeBlocked(k: SiloKey, id: string, fileId: string) {
  const hit = scopeChecks.get(k.profileId);
  if (hit && Date.now() - hit.at < 3600_000) return hit.blocked;
  const res = await siloFetch(k, `/ebooks/${encodeURIComponent(contentIdOf(id))}/files/${encodeURIComponent(fileId)}/read`, { method: 'HEAD', signal: AbortSignal.timeout(10_000) }).catch(() => null);
  if (!res) return false;
  // HEAD has no body to say why: a 403 here, on a book the catalogue lists for this profile, is the key.
  const blocked = res.status === 403;
  scopeChecks.set(k.profileId, { at: Date.now(), blocked });
  return blocked;
}

export async function ebookInfo(s: Session, id: string) {
  if (!isEbookId(id)) throw new ReadingError('not-an-ebook', 400);
  const book = getBook(id);
  if (!book) throw new ReadingError('not-found', 404);
  // Series and publisher for a page someone opened, if the background has not got to it.
  if ((detailAt.get(id) as { detail_at: number | null } | undefined)?.detail_at == null) wantDetailOf(id);
  const k = await keyFor(s);
  const [files, place] = await Promise.all([filesOf(k, id), placeOf(s, id)]);
  // Without the reader's own Silo login, files open only if the key may (Silo keys may not today)
  const blocked = !hasSiloSession(s.absUserId) && files[0] ? await scopeBlocked(k, id, files[0].fileId) : false;
  return { book, files, place, blocked: blocked ? 'silo-login' : null };
}

/** Stream an e-book file from Silo, passing byte ranges through. */
export async function ebookFile(s: Session, id: string, fileId: string, headers: Headers): Promise<Response> {
  if (!isEbookId(id) || !/^[\w-]+$/.test(fileId)) throw new ReadingError('bad-request', 400);
  const own = await fileKeyFor(s);
  const k = own ?? (await keyFor(s));
  const pass = new Headers({ Accept: '*/*' });
  for (const h of ['range', 'if-range', 'if-none-match', 'if-modified-since']) {
    const v = headers.get(h);
    if (v) pass.set(h, v);
  }
  const path = `/ebooks/${encodeURIComponent(contentIdOf(id))}/files/${encodeURIComponent(fileId)}/read`;
  let res = await siloFetch(k, path, { headers: pass, signal: AbortSignal.timeout(300_000) });
  if (own && res.status === 401) {
    // The access token was revoked early: renew it once
    const again = await fileKeyFor(s, true);
    if (!again) return Response.json({ error: 'silo-login', detail: null }, { status: 403 });
    res = await siloFetch(again, path, { headers: pass, signal: AbortSignal.timeout(300_000) });
  }
  if (!res.ok && res.status !== 304) {
    // Silo's own reason (a problem document), so the reader can say what went wrong.
    const problem = (await res.json().catch(() => null)) as { title?: string; detail?: string; code?: string } | null;
    log.warn(`e-book file ${id}/${fileId}: Silo ${res.status} ${[problem?.code, problem?.title, problem?.detail].filter(Boolean).join(' – ').slice(0, 300)}`);
    // A key whose scopes leave out e-book files is not the same as a book this profile may not open.
    const scope = res.status === 403 && /scope/i.test(`${problem?.detail ?? ''} ${problem?.title ?? ''}`);
    const code = scope ? 'silo-login' : res.status === 403 ? 'not-allowed' : res.status === 404 ? 'gone' : res.status === 422 ? 'unreadable' : 'silo-error';
    return Response.json({ error: code, detail: problem?.detail ?? problem?.title ?? null }, { status: res.status === 404 || res.status === 403 || res.status === 422 ? res.status : 502 });
  }
  const out = new Headers();
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const v = res.headers.get(h);
    if (v) out.set(h, v);
  }
  const ct = (out.get('content-type') ?? '').toLowerCase();
  if (/(?:text\/html|image\/svg|xhtml|javascript)/.test(ct)) {
    out.set('content-type', 'application/octet-stream');
    out.set('content-disposition', 'attachment');
  }
  out.set('content-security-policy', "default-src 'none'; sandbox");
  out.set('cache-control', 'private, max-age=3600');
  return new Response(res.body, { status: res.status, headers: out });
}

/** Mark an e-book read (or not): here, to Lantern Track, and to Silo where we know a place in it. */
export async function markEbookFinished(s: Session, id: string, finished: boolean) {
  if (!isEbookId(id)) throw new ReadingError('not-an-ebook', 400);
  const at = Date.now();
  const own = localPlace(s.absUserId, id);
  const progress = finished ? 1 : 0;
  mirror.run(s.absUserId, id, own?.fileId ?? null, finished ? own?.location ?? null : null, progress, at);
  queueProgress(s.absUserId, id, { progress, isFinished: finished, currentTime: 0 });
  if (own?.fileId && own.location) {
    const k = await keyFor(s).catch(() => null);
    if (k)
      await siloFetch(k, `/ebooks/${encodeURIComponent(contentIdOf(id))}/progress`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file_id: own.fileId, location: own.location.slice(0, 8192), progress, updated_at: new Date(at).toISOString() }),
      }).catch(() => null);
  }
  return { finished, at };
}

/** Save the reader's place: to Silo, here, and (as pages) to Lantern Track. */
export async function saveEbookPlace(s: Session, id: string, p: { fileId: string; location: string; progress: number; at?: number }) {
  if (!isEbookId(id)) throw new ReadingError('not-an-ebook', 400);
  const progress = Math.max(0, Math.min(1, Number(p.progress) || 0));
  // When the page was reached (a place read offline arrives later); never in the future, at most 30 days back.
  const now = Date.now();
  const at = typeof p.at === 'number' && p.at > now - 30 * 86_400_000 ? Math.min(now, Math.round(p.at)) : now;
  mirror.run(s.absUserId, id, p.fileId, p.location, progress, at);
  queueProgress(s.absUserId, id, { progress, isFinished: progress >= 0.995, currentTime: 0 });
  const k = await keyFor(s);
  const res = await siloFetch(k, `/ebooks/${encodeURIComponent(contentIdOf(id))}/progress`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_id: p.fileId, location: p.location.slice(0, 8192), progress, updated_at: new Date(at).toISOString() }),
  });
  if (!res.ok && res.status !== 409) throw new ReadingError('silo-error', 502);
  return { saved: true, at };
}

export interface WorkPlace {
  id: string;
  format: 'audio' | 'ebook';
  fraction: number;
  updatedAt: number;
  finished: boolean;
}

/**
 * The newest place among the reader's versions of a work, e-books and
 * audiobooks alike, so opening one version can continue from another.
 *
 * `forFormat`:
 * - `'audio'`: opening an audiobook, so skip the redundant ABS `/api/me` lookup.
 * - `'ebook'`: opening `id`, so skip re-fetching `placeOf(s, id)` live (already fetched by `ebookInfo`).
 */
export async function workPlace(s: Session, id: string, forFormat?: 'audio' | 'ebook'): Promise<WorkPlace | null> {
  const { versions } = versionsOf(id);
  const ids = versions.length ? versions.map((v) => v.id) : [id];
  const places: WorkPlace[] = [];
  const audio = ids.filter((x) => !isEbookId(x));
  const ebooks = ids.filter(isEbookId);

  // When opening an e-book, its own live place was already fetched by ebookInfo; use its local mirror without re-querying Silo.
  if (forFormat === 'ebook' && isEbookId(id)) {
    const selfLocal = localPlace(s.absUserId, id);
    if (selfLocal && selfLocal.progress > 0) {
      places.push({ id, format: 'ebook', fraction: selfLocal.progress, updatedAt: selfLocal.updatedAt, finished: selfLocal.progress >= 0.995 });
    }
  }

  // Only query Silo v2 live for e-book editions that have local progress, OR at most 2 editions (avoid N+1 across 30 editions).
  const ebookCandidates =
    forFormat === 'ebook'
      ? ebooks.filter((e) => e !== id)
      : ebooks.includes(id)
        ? [id, ...ebooks.filter((e) => e !== id)]
        : ebooks;
  const withLocal = ebookCandidates.filter((e) => localPlace(s.absUserId, e) !== null);
  const liveEbooks = withLocal.length > 0 ? withLocal : ebookCandidates.slice(0, 2);

  const [me, ebookPlaces] = await Promise.all([
    audio.length && forFormat !== 'audio' ? getMe(s).catch(() => null) : Promise.resolve(null),
    Promise.all(liveEbooks.map(async (e) => ({ id: e, p: await placeOf(s, e) }))),
  ]);
  for (const m of me?.mediaProgress ?? []) {
    if (audio.includes(m.libraryItemId) && (m.currentTime > 5 || m.isFinished)) {
      places.push({ id: m.libraryItemId, format: 'audio', fraction: m.isFinished ? 1 : m.progress, updatedAt: m.lastUpdate, finished: m.isFinished });
    }
  }
  for (const { id: e, p } of ebookPlaces) {
    if (p && p.progress > 0) places.push({ id: e, format: 'ebook', fraction: p.progress, updatedAt: p.updatedAt, finished: p.progress >= 0.995 });
  }
  places.sort((a, b) => b.updatedAt - a.updatedAt);
  return places[0] ?? null;
}

/** For tests: the e-book place we hold for a reader. */
export const heldPlace = localPlace;


/** The reader's e-books in progress, most recent first, for a "continue reading" shelf. */
/** E-books you have finished, newest first. */
export function finishedReading(s: Session, limit = 200) {
  const lim = Math.max(1, Math.min(Math.trunc(limit) || 200, 200));
  const rows = db
    .prepare(
      `SELECT p.book_id, p.updated_at FROM ebook_progress p JOIN books b ON b.id = p.book_id
       WHERE p.abs_user_id = ? AND p.progress >= 0.995 AND b.removed_at IS NULL ORDER BY p.updated_at DESC LIMIT ?`,
    )
    .all(s.absUserId, lim) as { book_id: string; updated_at: number }[];
  const byId = getBooks(rows.map((r) => r.book_id));
  return rows.flatMap((r) => {
    const book = byId.get(r.book_id);
    return book ? [{ book, progress: 1, updatedAt: r.updated_at }] : [];
  });
}

export function readingNow(s: Session, limit = 20) {
  const lim = Math.max(1, Math.min(Math.trunc(limit) || 20, 200));
  const rows = db
    .prepare(
      `SELECT p.book_id, p.progress, p.updated_at FROM ebook_progress p JOIN books b ON b.id = p.book_id
       WHERE p.abs_user_id = ? AND p.progress > 0 AND p.progress < 0.995 AND b.removed_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM continue_hidden h WHERE h.abs_user_id = p.abs_user_id AND h.book_id = p.book_id AND h.hidden_at >= p.updated_at)
       ORDER BY p.updated_at DESC LIMIT ?`,
    )
    .all(s.absUserId, lim) as { book_id: string; progress: number; updated_at: number }[];
  const byId = getBooks(rows.map((r) => r.book_id));
  return rows.flatMap((r) => {
    const book = byId.get(r.book_id);
    return book ? [{ book, progress: r.progress, updatedAt: r.updated_at }] : [];
  });
}

// ---------------- bookmarks and highlights (Silo annotations) ----------------

export interface Annotation {
  id: string;
  kind: 'bookmark' | 'highlight' | 'note';
  location: string | null;
  cfiRange: string | null;
  text: string;
  note: string;
  color: string;
  label: string;
  progress: number | null;
  createdAt: string;
  etag: string;
}

interface SiloAnnotation {
  id: string;
  kind: string;
  location?: string | null;
  cfi_range?: string | null;
  selected_text?: string;
  note?: string;
  color?: string;
  metadata?: Record<string, unknown>;
  created_at: string;
  etag: string;
}

const KINDS = ['bookmark', 'highlight', 'note'] as const;
const toAnnotation = (a: SiloAnnotation): Annotation => ({
  id: a.id,
  kind: (KINDS as readonly string[]).includes(a.kind) ? (a.kind as Annotation['kind']) : 'highlight',
  location: a.location ?? null,
  cfiRange: a.cfi_range ?? null,
  text: a.selected_text ?? '',
  note: a.note ?? '',
  color: a.color ?? '',
  label: typeof a.metadata?.label === 'string' ? a.metadata.label : '',
  progress: typeof a.metadata?.progress === 'number' ? a.metadata.progress : null,
  createdAt: a.created_at,
  etag: a.etag,
});

/** Annotations go with the reader's own login (like files), falling back to the key. Renews once on 401. */
async function annotationFetch(s: Session, path: string, init: RequestInit = {}) {
  const own = await fileKeyFor(s);
  const k = own ?? (await keyFor(s));
  const full = `/ebooks/${path}`;
  let res = await siloFetch(k, full, { ...init, signal: AbortSignal.timeout(15_000) });
  if (own && res.status === 401) {
    const again = await fileKeyFor(s, true);
    if (again) res = await siloFetch(again, full, { ...init, signal: AbortSignal.timeout(15_000) });
  }
  if (res.status === 403) throw new ReadingError('silo-login', 403);
  return res;
}

export async function listAnnotations(s: Session, id: string): Promise<Annotation[]> {
  if (!isEbookId(id)) throw new ReadingError('not-an-ebook', 400);
  const out: Annotation[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const q = new URLSearchParams({ limit: '200' });
    if (cursor) q.set('cursor', cursor);
    const res = await annotationFetch(s, `${encodeURIComponent(contentIdOf(id))}/annotations?${q}`);
    if (!res.ok) throw new ReadingError('silo-error', 502);
    const body = (await res.json()) as { items: SiloAnnotation[]; page?: { has_more: boolean; next_cursor?: string } };
    out.push(...body.items.map(toAnnotation));
    if (!body.page?.has_more || !body.page.next_cursor) break;
    cursor = body.page.next_cursor;
  }
  return out;
}

/** Create or replace an annotation (the reader picks its id, so a retry does not make two). */
export async function saveAnnotation(s: Session, id: string, a: Partial<Annotation> & { id: string }): Promise<Annotation> {
  if (!isEbookId(id)) throw new ReadingError('not-an-ebook', 400);
  if (!/^[\w-]{8,64}$/.test(a.id)) throw new ReadingError('bad-request', 400);
  const kind = (KINDS as readonly string[]).includes(a.kind ?? '') ? a.kind : 'highlight';
  const body = {
    id: a.id,
    kind,
    location: a.location?.slice(0, 2048) ?? undefined,
    cfi_range: a.cfiRange?.slice(0, 2048) ?? undefined,
    selected_text: a.text?.slice(0, 4000) ?? '',
    note: a.note?.slice(0, 4000) ?? '',
    color: /^[a-z]{1,16}$/.test(a.color ?? '') ? a.color : 'yellow',
    metadata: {
      ...(a.label ? { label: a.label.slice(0, 200) } : {}),
      ...(typeof a.progress === 'number' && Number.isFinite(a.progress) ? { progress: Math.max(0, Math.min(1, a.progress)) } : {}),
    },
  };
  const res = await annotationFetch(s, `${encodeURIComponent(contentIdOf(id))}/annotations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    log.warn(`annotation save ${id}: Silo ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
    throw new ReadingError('silo-error', 502);
  }
  return toAnnotation((await res.json()) as SiloAnnotation);
}

export async function deleteAnnotation(s: Session, id: string, annotationId: string, etag?: string) {
  if (!isEbookId(id) || !/^[\w-]{1,64}$/.test(annotationId)) throw new ReadingError('bad-request', 400);
  const path = `${encodeURIComponent(contentIdOf(id))}/annotations/${encodeURIComponent(annotationId)}`;
  const del = (tag: string) => annotationFetch(s, path, { method: 'DELETE', headers: { 'If-Match': tag } });
  let res = etag ? await del(etag) : null;
  if (!res || res.status === 412 || res.status === 428) {
    // Changed elsewhere (or no tag given): delete what is there now
    const now = (await listAnnotations(s, id)).find((a) => a.id === annotationId);
    if (!now) return { deleted: true };
    res = await del(now.etag);
  }
  if (!res.ok && res.status !== 404) throw new ReadingError('silo-error', 502);
  return { deleted: true };
}
