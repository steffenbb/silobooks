/**
 * E-books from Silo's e-book library, in the same catalogue as the audiobooks.
 *
 * One reader's Silo key (EBOOK_SYNC_USER, through Lantern Track) lists the
 * library for everyone: new e-books are picked up every minute (and as soon as
 * a Silo notification mentions a new e-book), and a full pass
 * once a day finds e-books that were removed. Reading itself always uses
 * the reader's own key, so nobody reads more than Silo lets them.
 *
 * An e-book becomes a version of an audiobook when they are the same work
 * (same series and number, or the same title by the same first author);
 * otherwise it is a title of its own. Rows have ids `eb-<silo content id>`.
 */
import { config } from './config.ts';
import { db, kvGet, kvSet, tx } from './db.ts';
import { indexBook } from './catalog.ts';
import { errText, logger } from './log.ts';
import { serviceSession } from './abs.ts';
import { siloCooldownUntil, siloFetch, siloJson, siloKeyFor, type SiloKey, type SiloLane } from './silo.ts';
import { authorKeys, norm, parseSeries, resetRelated, workKey } from './works.ts';
import { sleep } from './util.ts';

const log = logger('ebooks');

export const EBOOK_PREFIX = 'eb-';
export const isEbookId = (id: string) => id.startsWith(EBOOK_PREFIX);
export const ebookId = (contentId: string) => `${EBOOK_PREFIX}${contentId}`;
export const contentIdOf = (id: string) => id.slice(EBOOK_PREFIX.length);

export const QUICK_EVERY_WS = 15 * 60_000;
export const QUICK_EVERY_IDLE = 5 * 60_000;
// A full listing of a large e-book catalogue runs daily in the background; quick checks fill in between.
const FULL_EVERY = 24 * 3600_000;
const LIBRARIES_TTL = 12 * 3600_000;
const DETAIL_CYCLE_CAP = 100;
const DETAIL_CONCURRENCY = 2;
const VERIFY_MISSING_LIMIT = 200;
const PAGE = 200;

export interface SiloEbook {
  content_id: string;
  title: string;
  authors?: string[];
  genres?: string[];
  original_language?: string;
  overview?: string;
  added_at?: string;
  poster_url?: string;
}

export interface EbookDetail {
  ebook?: { publisher?: string; series?: { name?: string; entries?: { content_id: string; series_index?: number; year?: number }[] } };
  overview?: string;
}

const languages = new Intl.DisplayNames(['en'], { type: 'language' });
/** "en" → "English", the way the audiobook catalogue names languages. */
export function languageName(code: string | null | undefined): string | null {
  if (!code) return null;
  try {
    return languages.of(code) ?? code;
  } catch {
    return code;
  }
}

/** "Dog Man: Lord of the Fleas (Dog Man #5)" → title without the series tail, and the series. */
export function splitTitle(raw: string): { title: string; series: string | null } {
  const m = /\s*\(([^()]+?)\s*#\s*([\d.]+)\)\s*$/.exec(raw);
  if (!m) return { title: raw.trim(), series: null };
  return { title: raw.slice(0, m.index).trim() || raw.trim(), series: `${m[1]!.trim()} #${m[2]}` };
}

/** The series an e-book's detail page names, as "Name #n". */
export function seriesFromDetail(contentId: string, d: EbookDetail | null): string | null {
  const s = d?.ebook?.series;
  const me = s?.entries?.find((e) => e.content_id === contentId);
  return s?.name && me?.series_index != null ? `${s.name} #${me.series_index}` : null;
}

// ---------------- matching to audiobook works ----------------

interface AudioWork {
  key: string;
  raw: string; // the title as Silo has it (for the log)
  series: string | null; // normalised series name and number
  seq: number | null;
  title: string; // normalised title
  full: string; // normalised title + subtitle
  core: string; // the title without "Book 6", "(Full-Cast Edition)" and the like
  danish: string | null; // normalised Danish title, when we know it
  head: string | null; // core of the part before ":" when the rest only names the series ("Sage and Spirited: Wakeman Grimoire, Book 2")
  tail: string | null; // core of the part after ":" when the part before only names the series ("Dog Man: Lord of the Fleas")
  seriesName: string | null; // normalised series name
}

const EDITION = /\b(unabridged|abridged|dramati[sz]ed( adaptation)?|full[- ]cast( edition)?|uforkortet|forkortet|lydbog|a novel|en roman|roman|illustrated( edition)?|special edition|anniversary edition|e-?bog|ebook)\b/g;
const PARTS = /\b(\d+\s+of\s+\d+|part\s+\d+|book\s+\d+|bog\s+\d+|vol(?:ume)?\.?\s*\d+|bind\s+\d+|del\s+\d+|nr\.?\s*\d+)\b/g;

/** "Harry Potter and the Half-Blood Prince, Book 6" and "Harry Potter and the Half-Blood Prince (Full-Cast Edition)" → one core. */
export function coreTitle(t: string): string {
  return t
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(PARTS, ' ')
    .replace(EDITION, ' ')
    .replace(/[^a-z0-9æøå]+/g, ' ')
    .trim();
}

let audioIndex: AudioIndex | null = null;

type AudioIndex = { at: number; byAuthor: Map<string, AudioWork[]>; keys: Set<string>; size: Map<string, number> };
type AudioRow = { rid: number; title: string; subtitle: string | null; author: string | null; work_key: string; series_name: string | null; series_seq: number | null; danish: string | null };

const audioPage = db.prepare(
  `SELECT b.rowid rid, b.title, b.subtitle, b.author, b.work_key, b.series_name, b.series_seq, d.title danish FROM books b
   LEFT JOIN danish d ON d.book_id = b.id AND d.status = 'found'
   WHERE b.rowid > ? AND b.format = 'audio' AND b.removed_at IS NULL AND b.work_key IS NOT NULL
   ORDER BY b.rowid LIMIT 4000`,
);

/**
 * Build the index a page of rows at a time. Run with `yieldEvery`, it lets the server
 * answer requests between pages instead of stopping for the whole catalogue.
 */
async function buildAudioIndex(pause?: () => Promise<void>): Promise<AudioIndex> {
  const byAuthor = new Map<string, AudioWork[]>();
  const keys = new Set<string>();
  const size = new Map<string, number>();
  let after = 0;
  for (;;) {
    const rows = audioPage.all(after) as AudioRow[];
    if (!rows.length) break;
    after = rows[rows.length - 1]!.rid;
    for (const r of rows) addAudioRow(r, byAuthor, keys, size);
    if (pause) await pause();
  }
  return { at: Date.now(), byAuthor, keys, size };
}

function addAudioRow(r: AudioRow, byAuthor: Map<string, AudioWork[]>, keys: Set<string>, size: Map<string, number>) {
  size.set(r.work_key, (size.get(r.work_key) ?? 0) + 1);
  if (keys.has(r.work_key) && !r.danish) return; // one entry per work is enough, unless this copy brings a Danish title
  keys.add(r.work_key);
  const w: AudioWork = {
    key: r.work_key,
    raw: r.title,
    series: r.series_name && r.series_seq != null ? `${norm(r.series_name)}|${r.series_seq}` : null,
    seq: r.series_seq,
    title: norm(r.title),
    full: norm(`${r.title} ${r.subtitle ?? ''}`),
    core: coreTitle(r.title),
    danish: r.danish ? norm(r.danish) : null,
    head: seriesTail(r.title),
    tail: seriesHead(r.title, r.series_name),
    seriesName: r.series_name ? norm(r.series_name) : null,
  };
  for (const a of authorKeys(r.author)) {
    const list = byAuthor.get(a) ?? [];
    list.push(w);
    byAuthor.set(a, list);
  }
}

let rebuilding = false;
/**
 * Audiobook works by each of their authors. Built once in one go; after that, when it is over
 * 15 minutes old the old one keeps answering while a new one is built in the background.
 */
function audioWorks(): AudioIndex {
  if (!audioIndex) {
    // First use: nothing to answer with meanwhile. Synchronous, but a page at a time underneath.
    const byAuthor = new Map<string, AudioWork[]>();
    const keys = new Set<string>();
    const size = new Map<string, number>();
    let after = 0;
    for (;;) {
      const rows = audioPage.all(after) as AudioRow[];
      if (!rows.length) break;
      after = rows[rows.length - 1]!.rid;
      for (const r of rows) addAudioRow(r, byAuthor, keys, size);
    }
    audioIndex = { at: Date.now(), byAuthor, keys, size };
  } else if (Date.now() - audioIndex.at > 15 * 60_000 && !rebuilding) {
    rebuilding = true;
    void buildAudioIndex(() => new Promise((r) => setImmediate(r)))
      .then((idx) => (audioIndex = idx))
      .catch((e) => log.warn(`audiobook index: ${errText(e)}`))
      .finally(() => (rebuilding = false));
  }
  return audioIndex;
}

/** Forget the audiobook index (tests, or after a catalogue sync). */
export function resetAudioIndex() {
  audioIndex = null;
}

/** "Sage and Spirited: Wakeman Grimoire, Book 2" → "sage and spirited": the title without a series-only tail. */
function seriesTail(t: string): string | null {
  const i = t.indexOf(':');
  if (i < 0) return null;
  const tail = t.slice(i + 1);
  PARTS.lastIndex = 0;
  if (!PARTS.test(tail.toLowerCase()) && !/#\s*\d/.test(tail)) return null;
  PARTS.lastIndex = 0;
  const h = coreTitle(t.slice(0, i));
  return h.split(' ').length >= 2 ? h : null;
}

/** "Dog Man 5" → "dog man": a series name as a title prefix gives it, without its number. */
const seriesPrefix = (p: string) => norm(p.replace(/\b(?:book|bog|bind|vol(?:ume)?\.?|#)?\s*\d+(?:\.\d+)?\s*$/i, ''));

/** "Dog Man: Lord of the Fleas" (series Dog Man) → "lord of the fleas": the title without a series-only prefix. */
function seriesHead(t: string, series: string | null): string | null {
  const m = /^(.+?)\s*(?::|\s[-–—]\s)\s*(.+)$/.exec(t);
  if (!m || !series || seriesPrefix(m[1]!) !== norm(series)) return null;
  const c = coreTitle(m[2]!);
  return c.split(' ').length >= 2 ? c : null;
}

/** "Harry Potter 1 – Harry Potter og De Vises Sten": the place in a series a title itself gives, if any. */
const seqInTitle = (t: string): number | null => {
  const m = /\b(?:book|bog|bind|del|vol(?:ume)?\.?|nr\.?|#)\s*(\d+(?:\.\d+)?)\b/i.exec(t) ?? /^[^\d]{3,}\s(\d{1,2})\s*[-–:]\s/.exec(t);
  return m ? Number(m[1]) : null;
};

/**
 * The work an e-book belongs to: an audiobook work when one clearly matches
 * (same series place, or the same title by the same author, also when one side
 * adds "Book 6", an edition note, a marketing subtitle or uses the Danish title),
 * else its own.
 */
export function matchWork(b: { title: string; author: string | null; series: string | null }): string | null {
  const own = workKey({ title: b.title, subtitle: null, author: b.author, series: b.series });
  const idx = audioWorks();
  if (own && idx.keys.has(own)) return own;
  // Audiobooks sharing an author, however either side spells the credit.
  const list = [...new Set(authorKeys(b.author).flatMap((a) => idx.byAuthor.get(a) ?? []))];
  if (!list.length) return own;
  // Several audiobook works for one book (narrators, editions filed apart): the biggest stands for them all.
  const best = (hits: AudioWork[]) => {
    const ks = [...new Set(hits.map((w) => w.key))];
    if (ks.length === 1) return ks[0]!;
    const cores = new Set(hits.map((w) => w.core));
    if (cores.size > 1) return null; // different books
    return ks.sort((x, y) => (idx.size.get(y) ?? 0) - (idx.size.get(x) ?? 0) || x.localeCompare(y))[0]!;
  };
  const sr = parseSeries(b.series)[0];
  const seq = sr?.seq ?? seqInTitle(b.title);
  if (sr && sr.seq != null) {
    const at = `${norm(sr.name)}|${sr.seq}`;
    const hits = list.filter((w) => w.series === at);
    if (hits.length) {
      const k = best(hits);
      if (k) return k;
    }
  }
  // The whole title, then without the last ":" part, …; and each side of a " - " (series prefixes)
  // ("Apocalypse (The Wasteland Chronicles Book 1)": also without what is in brackets)
  const fits = (w: AudioWork) => seq == null || w.seq == null || w.seq === seq;
  const tries: { t: string; vague: boolean }[] = [];
  const bare = b.title.replace(/\(.*?\)|\[.*?\]/g, ' ').replace(/\s+/g, ' ').trim();
  for (const title of bare && bare !== b.title ? [b.title, bare] : [b.title]) {
    const parts = title.split(':').map((p) => p.trim()).filter(Boolean);
    for (let n = parts.length; n >= 1; n--) {
      // a single word only counts when an audiobook has exactly that title and no other place in the series
      const vague = n === 1 && norm(parts[0]!).split(' ').length < 2;
      tries.push({ t: parts.slice(0, n).join(' '), vague });
    }
  }
  for (const side of b.title.split(/\s+[-–—]\s+/).slice(1)) if (side.trim()) tries.push({ t: side.trim(), vague: false });
  // "Dog Man: Lord of the Fleas" or "Seven Sisters 02-Moonlight Falls": without a prefix that names one of the author's series
  const names = new Set(list.map((w) => w.seriesName).filter(Boolean));
  if (sr) names.add(norm(sr.name));
  const pre = /^(.+?)\s*(?::|[-–—])\s*(.+)$/.exec(bare || b.title);
  if (pre && names.has(seriesPrefix(pre[1]!)) && norm(pre[2]!).split(' ').length >= 2) tries.push({ t: pre[2]!, vague: false });
  const seen = new Set<string>();
  for (const { t, vague } of tries) {
    const n = norm(t);
    if (!n || seen.has(n)) continue;
    seen.add(n);
    if (vague) {
      const hits = list.filter((w) => (w.title === n || w.danish === n) && fits(w));
      const k = hits.length ? best(hits) : null;
      if (k) return k;
      continue;
    }
    const exact = list.filter((w) => w.title === n || w.full === n || w.danish === n);
    // Same core title (at least two words), and the same place in the series where both say:
    // also brings in the other audiobook works of the same book, so the biggest can be chosen
    const c = exact.length ? (exact[0]!.danish === n ? exact[0]!.core : coreTitle(t)) : coreTitle(t);
    const close = c.split(' ').length >= 2 ? list.filter((w) => (w.core === c || w.danish === c || w.head === c || w.tail === c) && fits(w)) : [];
    const hits = [...new Set([...exact, ...close])];
    if (!hits.length) continue;
    const k = best(hits);
    if (k) return k;
    break; // ambiguous: keep it on its own
  }
  return own;
}

/** Audiobooks by the same author with the most title words in common: for the log of e-books that found no match. */
function nearest(b: { title: string; author: string | null }): string[] {
  const idx = audioWorks();
  const words = new Set(coreTitle(b.title).split(' ').filter((w) => w.length > 2));
  const list = [...new Set(authorKeys(b.author).flatMap((a) => idx.byAuthor.get(a) ?? []))];
  return list
    .map((w) => ({ w, n: w.core.split(' ').filter((x) => words.has(x)).length }))
    .filter((x) => x.n > 0)
    .sort((x, y) => y.n - x.n)
    .slice(0, 3)
    .map((x) => x.w.raw);
}

// ---------------- storing ----------------

const upsert = db.prepare(`
  INSERT INTO books (id, library_id, title, subtitle, author, narrator, series, genres, published_year, publisher,
    language, description, duration, size, num_files, added_at, updated_at, first_seen_at, last_seen_at, removed_at,
    format, cover_url, work_key, series_name, series_seq)
  VALUES (?, ?, ?, NULL, ?, NULL, ?, ?, NULL, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, NULL, 'ebook', ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    library_id = excluded.library_id, title = excluded.title, author = excluded.author, series = excluded.series,
    genres = excluded.genres, publisher = coalesce(excluded.publisher, books.publisher), language = excluded.language,
    description = coalesce(excluded.description, books.description), added_at = excluded.added_at,
    updated_at = excluded.updated_at, last_seen_at = excluded.last_seen_at, removed_at = NULL, cover_url = excluded.cover_url,
    work_key = excluded.work_key, series_name = excluded.series_name, series_seq = excluded.series_seq
`);
const touch = db.prepare('UPDATE books SET last_seen_at = ?, cover_url = ?, removed_at = NULL WHERE id = ?');
const known = db.prepare("SELECT series, removed_at, detail_at FROM books WHERE id = ? AND format = 'ebook'");
const detailDone = db.prepare('UPDATE books SET detail_at = ? WHERE id = ?');

/** Store one e-book from a listing (or a quick check, with its detail). */
export function storeEbook(libraryId: string, e: SiloEbook, detail: EbookDetail | null, seenAt: number) {
  const split = splitTitle(e.title || 'Untitled');
  const series = seriesFromDetail(e.content_id, detail) ?? split.series;
  const author = (e.authors ?? []).join(', ') || null;
  const s = parseSeries(series)[0];
  const added = e.added_at ? Date.parse(e.added_at) : seenAt;
  upsert.run(
    ebookId(e.content_id),
    `silo:${libraryId}`,
    split.title,
    author,
    series,
    JSON.stringify(e.genres ?? []),
    publisherOf(detail),
    languageName(e.original_language),
    e.overview ?? detail?.overview ?? null,
    added,
    seenAt,
    seenAt,
    seenAt,
    e.poster_url ?? null,
    matchWork({ title: split.title, author, series }),
    s?.name ?? null,
    s?.seq ?? null,
  );
  if (detail) detailDone.run(seenAt, ebookId(e.content_id));
  spreadToOne.run(ebookId(e.content_id));
  indexBook(ebookId(e.content_id));
}

const publisherOf = (d: EbookDetail | null) => (d?.ebook?.publisher && !d.ebook.publisher.startsWith('#') ? d.ebook.publisher : null);

const rowForDetail = db.prepare("SELECT title, author, series FROM books WHERE id = ? AND format = 'ebook'");
const setDetail = db.prepare(`
  UPDATE books SET series = ?, series_name = ?, series_seq = ?, publisher = coalesce(?, publisher),
    description = coalesce(description, ?), published_year = coalesce(?, published_year), work_key = ?, detail_at = ? WHERE id = ?`);

/** Add an e-book's detail (series, publisher) to the row its listing made. */
export function applyDetail(id: string, d: EbookDetail) {
  const r = rowForDetail.get(id) as { title: string; author: string | null; series: string | null } | undefined;
  if (!r) return;
  const series = seriesFromDetail(contentIdOf(id), d) ?? r.series;
  const s = parseSeries(series)[0];
  // The detail only dates a book through its own entry in a series list.
  const year = d.ebook?.series?.entries?.find((e) => e.content_id === contentIdOf(id))?.year;
  setDetail.run(series, s?.name ?? null, s?.seq ?? null, publisherOf(d), d.overview ?? null, year && year > 1000 ? String(year) : null, matchWork({ title: r.title, author: r.author, series }), Date.now(), id);
  spreadToOne.run(id);
  indexBook(id);
}

// "+format": look the work up by its key (books_work); the format index would scan every audiobook per e-book.
const spreadToOne = db.prepare(`
  UPDATE books SET popularity = coalesce((SELECT max(v.popularity) FROM books v WHERE v.work_key = books.work_key AND +v.format = 'audio'), popularity)
  WHERE id = ? AND work_key IS NOT NULL`);
let regrouped = false;
let detailing = false;

// ---------------- sync ----------------

let running = false;
let fullWanted = false;

async function syncKey(): Promise<SiloKey | null> {
  const name = config.ebookSyncUser || serviceSession()?.username || '';
  return name ? siloKeyFor(name) : null;
}

const librariesCache = new Map<string, { at: number; items: { id: string; name: string }[] }>();

/** Reset the cached `/user/libraries` list (for tests). */
export function resetLibrariesCache() {
  librariesCache.clear();
}

export async function libraries(k: SiloKey): Promise<{ id: string; name: string }[]> {
  const cacheKey = `${k.url}:${k.profileId}`;
  const hit = librariesCache.get(cacheKey);
  if (hit && Date.now() - hit.at < LIBRARIES_TTL) return hit.items;
  const r = await siloJson<{ items: { id: string; name: string; type: string }[] }>(k, '/user/libraries', { lane: 'background' });
  const items = r.items.filter((l) => l.type === 'ebooks').map(({ id, name }) => ({ id, name }));
  if (librariesCache.size > 500) librariesCache.clear();
  librariesCache.set(cacheKey, { at: Date.now(), items });
  return items;
}

async function* pages(k: SiloKey, libraryId: string, from?: string) {
  let cursor = from;
  for (;;) {
    const q = new URLSearchParams({ source: 'query', scope: 'library', library_id: libraryId, type: 'ebook', sort: '-added_at', limit: String(PAGE), skip_total: 'true' });
    if (cursor) q.set('cursor', cursor);
    const r = await siloJson<{ items: SiloEbook[]; page?: { has_more: boolean; next_cursor?: string } }>(k, `/catalog?${q}`, { lane: 'background' });
    const next = r.items.length && r.page?.has_more && r.page.next_cursor && r.page.next_cursor !== cursor ? r.page.next_cursor : null;
    yield { items: r.items, next };
    // Stop on an empty page or a cursor that does not move, whatever has_more says.
    if (!next) return;
    cursor = next;
  }
}

export async function detailOf(k: SiloKey, contentId: string, lane: SiloLane = 'background'): Promise<EbookDetail | null> {
  const res = await siloFetch(k, `/catalog/items/${encodeURIComponent(contentId)}`, { lane });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Silo item ${contentId}: HTTP ${res.status}`);
  return (await res.json()) as EbookDetail;
}

/** New e-books only: newest first until a page holds nothing new. */
async function quick(k: SiloKey) {
  let added = 0;
  for (const lib of await libraries(k)) {
    for await (const { items } of pages(k, lib.id)) {
      const seen = Date.now();
      const fresh = items.filter((e) => {
        const r = known.get(ebookId(e.content_id)) as { removed_at: number | null } | undefined;
        return !r || r.removed_at != null;
      });
      for (const e of fresh) {
        storeEbook(lib.id, e, await detailOf(k, e.content_id, 'background').catch(() => null), seen);
        added++;
      }
      if (!fresh.length) break;
    }
  }
  if (added) log.info(`${added} new e-books`);
  return added;
}

/** Run `work` over `items`, `n` at a time. */
async function pool<T>(items: T[], n: number, work: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await work(items[i++]!);
  }));
}

const detailTodo = db.prepare(
  `SELECT id FROM books WHERE detail_want IS NOT NULL AND detail_at IS NULL AND removed_at IS NULL AND format = 'ebook' ORDER BY detail_want DESC LIMIT ${DETAIL_CYCLE_CAP}`,
);
const wantDetail = db.prepare('UPDATE books SET detail_want = ? WHERE id = ? AND detail_at IS NULL AND (detail_want IS NULL OR detail_want < ?)');

/** Fetch the detail of one e-book soon (someone opened it): ahead of the background queue. */
export function wantDetailOf(id: string) {
  wantDetail.run(2, id, 2);
  void fillDetails();
}

/**
 * Series and publisher come from each e-book's own page, one request each. Only
 * for e-books where they matter: by an author we have audiobooks by (a series
 * place can join them to the audiobook), Danish ones, and pages people open.
 * Capped to 100 items per cycle at concurrency 2 so backfill stays gently paced.
 */
export async function fillDetails(explicitKey?: SiloKey): Promise<number> {
  if (detailing) return 0;
  const k = explicitKey ?? (await syncKey().catch(() => null));
  if (!k) return 0;
  detailing = true;
  let done = 0;
  try {
    const batch = (detailTodo.all() as { id: string }[]).map((r) => r.id);
    if (!batch.length) return 0;
    await pool(batch, DETAIL_CONCURRENCY, async (id) => {
      if (siloCooldownUntil() > Date.now()) return;
      const d = await detailOf(k, contentIdOf(id), 'background').catch(() => undefined);
      if (d === undefined) {
        // On a 429 cooldown leave detail_want untouched for the next cycle; otherwise defer until next rematch.
        if (siloCooldownUntil() <= Date.now()) wantDetail.run(null, id, 99);
        return;
      }
      if (d === null) markEbookRemoved(id);
      else applyDetail(id, d);
      done++;
    });
    if (done >= 50) log.info(`e-book details: ${done} fetched`);
    return done;
  } finally {
    detailing = false;
  }
}

interface PassState {
  started: number;
  library: string;
  cursor: string | null;
  count: number;
  added: number;
}

/**
 * Every e-book: refresh covers and fields, add new ones, and remove those Silo
 * no longer has. Hundreds of thousands of e-books take an hour or two to list,
 * so the place is kept: a restart carries on where the pass got to.
 */
async function full(k: SiloKey) {
  const saved = JSON.parse(kvGet('ebooks.pass') ?? 'null') as PassState | null;
  const resume = saved && Date.now() - saved.started < 12 * 3600_000 ? saved : null;
  const state: PassState = resume ?? { started: Date.now(), library: '', cursor: null, count: 0, added: 0 };
  log.info(resume ? `e-book pass resumed at ${state.count} listed` : 'e-book pass started');
  let pageNo = 0;
  const libs = await libraries(k);
  for (const lib of libs) {
    if (resume && state.library && lib.id !== state.library && libs.some((l) => l.id === state.library)) {
      // Libraries before the one the pass got to are done.
      if (libs.findIndex((l) => l.id === lib.id) < libs.findIndex((l) => l.id === state.library)) continue;
    }
    const from = state.library === lib.id ? (state.cursor ?? undefined) : undefined;
    state.library = lib.id;
    for await (const { items, next } of pages(k, lib.id, from)) {
      const seen = Date.now();
      // Listed e-books show up at once; their details follow where wanted.
      tx(() => {
        for (const e of items) {
          const r = known.get(ebookId(e.content_id)) as { removed_at: number | null; detail_at: number | null } | undefined;
          if (r && r.removed_at == null) touch.run(seen, e.poster_url ?? null, ebookId(e.content_id));
          else {
            storeEbook(lib.id, e, null, seen);
            state.added++;
          }
        }
      });
      state.count += items.length;
      state.cursor = next;
      kvSet('ebooks.pass', JSON.stringify(state));
      kvSet('ebooks.progress', JSON.stringify({ library: lib.name, done: state.count, at: Date.now() }));
      if (++pageNo % 25 === 0) log.info(`e-book pass: ${state.count} listed so far, ${state.added} new (${lib.name})`);
    }
    state.cursor = null;
  }
  log.info(`e-book listing done: ${state.count} listed, ${state.added} new`);
  // Not listed in a complete pass: ask Silo about a bounded batch before removing (lists can shift while paging).
  const missing = db
    .prepare(`SELECT id FROM books WHERE format = 'ebook' AND removed_at IS NULL AND last_seen_at < ? LIMIT ${VERIFY_MISSING_LIMIT}`)
    .all(state.started) as { id: string }[];
  let removed = 0;
  await pool(missing, DETAIL_CONCURRENCY, async (m) => {
    if (siloCooldownUntil() > Date.now()) return;
    const d = await detailOf(k, contentIdOf(m.id), 'background').catch(() => undefined);
    if (d === null) {
      db.prepare('UPDATE books SET removed_at = ? WHERE id = ?').run(Date.now(), m.id);
      removed++;
    } else if (d) db.prepare('UPDATE books SET last_seen_at = ? WHERE id = ?').run(Date.now(), m.id);
  });
  if (removed) kvSet('catalog.genres', '');
  await rematchEbooks();
  kvSet('ebooks.lastFull', JSON.stringify({ at: Date.now(), books: state.count, added: state.added, removed, ms: Date.now() - state.started }));
  kvSet('ebooks.pass', 'null');
  kvSet('catalog.genres', '');
  log.info(`e-book pass: ${state.count} listed, ${state.added} new, ${removed} removed, in ${Math.round((Date.now() - state.started) / 60_000)} min`);
}

const DANISH = languageName('da');

/**
 * Match every e-book against the audiobooks again: new audiobooks arrive, and
 * the matching rules improve. E-books that are versions of an audiobook share
 * its popularity, so they sit where it does in every list. Walks the table a
 * slice at a time (by rowid), so memory stays flat however many e-books there are.
 */
export async function rematchEbooks() {
  // A fresh index, built a page at a time so requests are answered meanwhile.
  const idx = (audioIndex = await buildAudioIndex(() => new Promise((r) => setImmediate(r))));
  const slice = db.prepare(
    "SELECT rowid, id, title, author, series, work_key, language, detail_at, detail_want FROM books WHERE format = 'ebook' AND removed_at IS NULL AND rowid > ? ORDER BY rowid LIMIT 400",
  );
  const set = db.prepare('UPDATE books SET work_key = ? WHERE id = ?');
  const want = db.prepare('UPDATE books SET detail_want = 1 WHERE id = ?');
  let moved = 0;
  let wanted = 0;
  let joined = 0;
  let after = 0;
  const misses: string[] = [];
  for (;;) {
    const rows = slice.all(after) as { rowid: number; id: string; title: string; author: string | null; series: string | null; work_key: string | null; language: string | null; detail_at: number | null; detail_want: number | null }[];
    if (!rows.length) break;
    after = rows[rows.length - 1]!.rowid;
    tx(() => {
      for (const r of rows) {
        const k = matchWork(r);
        if (k !== r.work_key) {
          set.run(k, r.id);
          moved++;
        }
        if (k) spreadToOne.run(r.id);
        if (k && idx.keys.has(k)) joined++;
        else if (misses.length < 40) {
          const near = nearest(r);
          if (near.length) misses.push(`"${r.title}"${r.series ? ` [${r.series}]` : ''} by ${r.author}: ${near.map((t) => `"${t}"`).join(' | ')}`);
        }
        // Details only where a series could join the e-book to an audiobook, or Danish readers look.
        if (r.detail_at == null && r.detail_want == null && (r.language === DANISH || authorKeys(r.author).some((a) => idx.byAuthor.has(a)))) {
          want.run(r.id);
          wanted++;
        }
      }
    });
    await new Promise((r) => setImmediate(r));
  }
  if (moved) resetRelated();
  if (moved) log.info(`e-books regrouped: ${moved} now ${moved === 1 ? 'belongs' : 'belong'} with another work`);
  if (wanted) log.info(`e-book details wanted for ${wanted} more`);
  kvSet('ebooks.joined', String(joined));
  log.info(`e-books with an audiobook: ${joined}`);
  // E-books by an author we have audiobooks of, that still stand alone: to check the matching by
  for (const m of misses) log.info(`no audiobook match: ${m}`);
  return moved;
}

/** Mark one e-book removed now (a reader found it gone). */
export function markEbookRemoved(id: string) {
  db.prepare('UPDATE books SET removed_at = ? WHERE id = ? AND removed_at IS NULL').run(Date.now(), id);
}

function fullDue() {
  if (kvGet('ebooks.pass') && kvGet('ebooks.pass') !== 'null') return true; // one to finish
  const last = JSON.parse(kvGet('ebooks.lastFull') ?? 'null') as { at: number } | null;
  return !last || Date.now() - last.at > FULL_EVERY;
}

async function run(kind: 'quick' | 'full') {
  if (running) {
    if (kind === 'full') fullWanted = true;
    return;
  }
  running = true;
  try {
    if (!regrouped) {
      regrouped = true;
      await rematchEbooks();
    }
    const k = await syncKey();
    if (!k) return void log.info('no Silo key for the e-book sync reader yet');
    if (kind === 'full' || fullWanted || fullDue()) {
      fullWanted = false;
      await full(k);
    } else await quick(k);
  } catch (e) {
    log.warn(`e-book ${kind} sync failed`, e);
  } finally {
    running = false;
  }
  // Details run on their own, so new e-books keep arriving every minute meanwhile.
  void fillDetails().catch((e) => log.warn('e-book details stopped', e));
}

// ---------------- realtime ----------------

let frames = 0;
let wsSubscribed = false;

/** Polling interval between quick e-book checks: 15 min when realtime WS is subscribed, 5 min when disconnected. */
export function quickIntervalMs(subscribed = wsSubscribed): number {
  return subscribed ? QUICK_EVERY_WS : QUICK_EVERY_IDLE;
}

/**
 * Silo's realtime feed. It has no catalogue channel, only the profile's
 * user_state and notifications; a notification about a new e-book brings a
 * quick check at once. Best effort: polling covers everything else.
 */
async function listen() {
  for (let attempt = 0; attempt < 8; attempt++) {
    let subscribed = false;
    let refused = '';
    let step = 'key from Lantern Track';
    try {
      const k = await syncKey();
      if (!k) {
        await sleep(5 * 60_000);
        attempt--;
        continue;
      }
      step = `ticket from ${new URL(k.url).host}`;
      const t = await siloJson<{ ticket: string; protocol: string; max_connection_seconds: number }>(k, '/events/ws-ticket', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        lane: 'background',
      });
      await new Promise<void>((resolve) => {
        const ws = new WebSocket(`${k.url.replace(/^http/, 'ws')}/api/v2/events/ws`, [t.protocol, `silo.ticket.${t.ticket}`]);
        let debounce: ReturnType<typeof setTimeout> | null = null;
        const close = setTimeout(() => ws.close(), Math.max(60, t.max_connection_seconds - 30) * 1000);
        ws.addEventListener('message', (ev) => {
          const text = String(ev.data);
          let msg: { type?: string; available_channels?: string[]; message?: string } = {};
          try {
            msg = JSON.parse(text);
          } catch {
            /* not JSON */
          }
          if (msg.type === 'hello') {
            const channels = (msg.available_channels ?? []).filter((c) => c === 'notifications');
            ws.send(JSON.stringify({ type: 'subscribe', channels }));
            return;
          }
          if (msg.type === 'error') {
            refused = msg.message ?? text.slice(0, 200);
            ws.close();
            return;
          }
          if (!subscribed) {
            subscribed = true;
            wsSubscribed = true;
            attempt = 0;
            log.info(`subscribed to Silo notifications (${text.slice(0, 160)})`);
            return;
          }
          // Only the frame's kind: notifications carry other people's requests.
          const kind = /"type"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? '?';
          if (frames++ < 3) log.info(`realtime frame: ${kind}`);
          if (kind === 'snapshot' || !/ebook|e-book|book/i.test(text)) return;
          if (debounce) clearTimeout(debounce);
          debounce = setTimeout(() => void run('quick'), 10_000);
        });
        ws.addEventListener('close', () => {
          clearTimeout(close);
          wsSubscribed = false;
          resolve();
        });
        ws.addEventListener('error', () => {
          wsSubscribed = false;
          ws.close();
        });
      });
    } catch (e) {
      wsSubscribed = false;
      refused = `${step}: ${errText(e)}`.slice(0, 300);
    } finally {
      wsSubscribed = false;
    }
    if (refused) log.info(`Silo realtime: ${refused}`);
    await sleep(subscribed ? 5_000 : Math.min(30 * 60_000, 30_000 * 2 ** attempt));
  }
  wsSubscribed = false;
  log.info('Silo realtime events off; polling only');
}

export function startEbookJob() {
  if (!config.jobs.ebooks || !config.lanternTrackUrl || !config.lanternTrackSecret) return;
  (async () => {
    // Ready before anything matches, so no request has to build it in one go.
    if (!audioIndex) audioIndex = await buildAudioIndex(() => new Promise((r) => setImmediate(r))).catch(() => null);
    await sleep(45_000);
    void listen();
    // A full pass when one is due (by the stored time, so a restart does not start one) or unfinished.
    for (;;) {
      await run('quick');
      await sleep(quickIntervalMs());
    }
  })();
}

export function ebookStatus() {
  const n = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  return {
    total: n("SELECT count(*) n FROM books WHERE format = 'ebook' AND removed_at IS NULL"),
    versionsOfAudiobooks: Number(kvGet('ebooks.joined') ?? 0), // as of the last regrouping
    detailsWaiting: n("SELECT count(*) n FROM books WHERE detail_want IS NOT NULL AND detail_at IS NULL"),
    wsSubscribed,
    lastFull: JSON.parse(kvGet('ebooks.lastFull') ?? 'null'),
    pass: JSON.parse(kvGet('ebooks.pass') ?? 'null'),
    progress: JSON.parse(kvGet('ebooks.progress') ?? 'null'),
  };
}
