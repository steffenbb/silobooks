import { absJson, serviceSession, type Session } from './abs.ts';
import { db, kvGet, kvSet, tx } from './db.ts';
import { logger } from './log.ts';
import { danishHour, sleep } from './util.ts';
import { config } from './config.ts';
import { authorKeys, collapseVersions, parseSeries, preferences, sameBookElsewhere, updateDerived } from './works.ts';
import { surnames, titleKey } from './popularity.ts';

const log = logger('catalog');

interface AbsListItem {
  id: string;
  libraryId: string;
  addedAt?: number;
  updatedAt?: number;
  isMissing?: boolean;
  isInvalid?: boolean;
  media: {
    duration?: number;
    size?: number;
    numAudioFiles?: number;
    metadata: {
      title?: string;
      subtitle?: string | null;
      authorName?: string;
      narratorName?: string;
      seriesName?: string;
      genres?: string[];
      publishedYear?: string | null;
      publisher?: string | null;
      language?: string | null;
      description?: string | null;
    };
  };
}

const upsert = db.prepare(`
  INSERT INTO books (id, library_id, title, subtitle, author, narrator, series, genres, published_year, publisher,
    language, description, duration, size, num_files, added_at, updated_at, first_seen_at, last_seen_at, removed_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  ON CONFLICT(id) DO UPDATE SET
    library_id = excluded.library_id, title = excluded.title, subtitle = excluded.subtitle, author = excluded.author,
    narrator = excluded.narrator, series = excluded.series, genres = excluded.genres,
    published_year = excluded.published_year, publisher = excluded.publisher, language = excluded.language,
    description = excluded.description, duration = excluded.duration, size = excluded.size,
    num_files = excluded.num_files, added_at = excluded.added_at, updated_at = excluded.updated_at,
    last_seen_at = excluded.last_seen_at, removed_at = NULL
`);
// The index row shares its rowid with the book row, so updates are O(log n).
const ftsDelete = db.prepare('DELETE FROM books_fts WHERE rowid = ?');
const ftsInsert = db.prepare(
  'INSERT INTO books_fts (rowid, book_id, title, subtitle, author, narrator, series, danish_title) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
);
const bookForIndex = db.prepare('SELECT rowid, title, subtitle, author, narrator, series, genres, language FROM books WHERE id = ?');
const danishTitle = db.prepare("SELECT title FROM danish WHERE book_id = ? AND status = 'found'");
const tagsDelete = db.prepare('DELETE FROM book_tags WHERE book = ?');
const tagInsert = db.prepare('INSERT OR IGNORE INTO book_tags (kind, value, book) VALUES (?, ?, ?)');

type IndexRow = { rowid: number; title: string; subtitle: string | null; author: string | null; narrator: string | null; series: string | null; genres: string | null; language: string | null };

/** The lookups lists filter by: each author and narrator (as keys), series, genre and language. */
export function tagsOf(b: Pick<IndexRow, 'author' | 'narrator' | 'series' | 'genres' | 'language'>): [string, string][] {
  const out: [string, string][] = [];
  for (const a of authorKeys(b.author)) out.push(['a', a]);
  for (const n of authorKeys(b.narrator)) out.push(['n', n]);
  for (const s of parseSeries(b.series)) if (s.name) out.push(['s', s.name]);
  try {
    for (const g of JSON.parse(b.genres ?? '[]') as string[]) if (g) out.push(['g', g]);
  } catch {
    /* not a list */
  }
  if (b.language) out.push(['l', b.language.toLowerCase()]);
  return out;
}

function writeTags(b: IndexRow) {
  tagsDelete.run(b.rowid);
  for (const [k, v] of tagsOf(b)) tagInsert.run(k, v, b.rowid);
}

export function indexBook(id: string) {
  const b = bookForIndex.get(id) as IndexRow | undefined;
  if (!b) return;
  ftsDelete.run(b.rowid);
  const dk = (danishTitle.get(id) as { title: string } | undefined)?.title ?? null;
  ftsInsert.run(b.rowid, id, b.title, b.subtitle, b.author, b.narrator, b.series, dk);
  writeTags(b);
}

/** True once every book has its tags (filled once, after the table came; lists scan until then). */
let tagsReady = kvGet('book_tags.ready') === '1';
export async function fillTags() {
  if (tagsReady) return;
  const slice = db.prepare('SELECT rowid, author, narrator, series, genres, language FROM books WHERE rowid > ? ORDER BY rowid LIMIT 2000');
  let after = 0;
  let n = 0;
  const started = Date.now();
  for (;;) {
    const rows = slice.all(after) as IndexRow[];
    if (!rows.length) break;
    after = rows[rows.length - 1]!.rowid;
    tx(() => {
      for (const r of rows) writeTags(r);
    });
    n += rows.length;
    await new Promise((r) => setImmediate(r));
  }
  kvSet('book_tags.ready', '1');
  tagsReady = true;
  log.info(`book tags filled for ${n} books in ${Math.round((Date.now() - started) / 1000)} s`);
}

const tagCounts = new Map<string, { at: number; n: number }>();
/** How many books carry a tag (kept ten minutes). */
function tagCount(kind: string, values: string[]) {
  const k = `${kind}:${values.join('|')}`;
  const hit = tagCounts.get(k);
  if (hit && Date.now() - hit.at < 600_000) return hit.n;
  const n = (db.prepare(`SELECT count(*) n FROM book_tags WHERE kind = ? AND value IN (${values.map(() => '?').join(', ')})`).get(kind, ...values) as { n: number }).n;
  if (tagCounts.size > 500) tagCounts.clear();
  tagCounts.set(k, { at: Date.now(), n });
  return n;
}

/**
 * Books with any of these tags. A few thousand: from their rows (`b.rowid IN …`).
 * A big share of the catalogue: in the list's own order, checking each book,
 * which finds a page of them long before the whole set could be sorted.
 */
function tagFilter(kind: string, values: string[], args: (string | number)[]) {
  if (tagCount(kind, values) <= 20_000) return tagged(kind, values, args);
  args.push(kind, ...values);
  return `EXISTS (SELECT 1 FROM book_tags t WHERE t.kind = ? AND t.value IN (${values.map(() => '?').join(', ')}) AND t.book = b.rowid)`;
}

/** The condition for books by an author or narrator, or in a series (for follows), with its arguments. */
export function whoCondition(kind: 'author' | 'narrator' | 'series', name: string): [string, (string | number)[]] {
  const args: (string | number)[] = [];
  if (kind === 'series') {
    if (tagsReady) return [tagged('s', [name], args), args];
    return ['(b.series_name = ? OR b.series LIKE ? OR b.series LIKE ?)', [name, `${name} #%`, `%, ${name} #%`]];
  }
  const keys = authorKeys(name);
  if (!keys.length) return ['0', []];
  if (tagsReady) return [tagged(kind === 'author' ? 'a' : 'n', keys, args), args];
  return [`author_match(b.${kind}, ?)`, [name]];
}

/** `b.rowid IN (…)` for books with any of these tags: the few books first, then their order. */
function tagged(kind: string, values: string[], args: (string | number)[]) {
  args.push(kind, ...values);
  return `b.rowid IN (SELECT book FROM book_tags WHERE kind = ? AND value IN (${values.map(() => '?').join(', ')}))`;
}

const markMissing = db.prepare('UPDATE books SET removed_at = ? WHERE id = ?');

export function storeItems(items: AbsListItem[], seenAt: number) {
  tx(() => {
    for (const it of items) {
      if (it.isInvalid) continue;
      const m = it.media.metadata;
      upsert.run(
        it.id,
        it.libraryId,
        m.title ?? 'Untitled',
        m.subtitle ?? null,
        m.authorName ?? null,
        m.narratorName ?? null,
        m.seriesName || null,
        JSON.stringify(m.genres ?? []),
        m.publishedYear ?? null,
        m.publisher ?? null,
        m.language ?? null,
        m.description ?? null,
        it.media.duration ?? null,
        it.media.size ?? null,
        it.media.numAudioFiles ?? null,
        it.addedAt ?? null,
        it.updatedAt ?? null,
        seenAt,
        seenAt,
      );
      if (it.isMissing) markMissing.run(seenAt, it.id);
      updateDerived({ id: it.id, title: m.title ?? 'Untitled', subtitle: m.subtitle ?? null, author: m.authorName ?? null, series: m.seriesName || null });
      indexBook(it.id);
    }
  });
}

/**
 * Books a reader has progress in that the nightly sync has not reached yet:
 * fetched from Silo in a single batch request and stored, so lists show their titles.
 */
export async function fetchMissing(s: Session, ids: string[]): Promise<void> {
  type Named = { name?: string; sequence?: string | null };
  type BatchItem = AbsListItem & { media?: { metadata?: AbsListItem['media']['metadata'] & { authors?: Named[]; narrators?: string[]; series?: Named[] } } };
  const batch = ids.filter(isAudioId).slice(0, 100);
  if (!batch.length) return;
  const r = await absJson<{ libraryItems?: BatchItem[] }>(s, '/api/items/batch/get', {
    method: 'POST',
    body: JSON.stringify({ libraryItemIds: batch }),
  }).catch(() => null);
  const items: AbsListItem[] = [];
  for (const it of r?.libraryItems ?? []) {
    const m = it?.media?.metadata;
    if (!m) continue;
    m.authorName ??= m.authors?.map((a) => a.name).filter(Boolean).join(', ') || undefined;
    m.narratorName ??= m.narrators?.join(', ') || undefined;
    m.seriesName ??= m.series?.map((x) => (x.sequence ? `${x.name} #${x.sequence}` : x.name)).filter(Boolean).join(', ') || undefined;
    items.push(it as AbsListItem);
  }
  if (items.length) storeItems(items, Date.now());
}

let running = false;
export function catalogSyncRunning() {
  return running;
}

/** Page through every library the session can see and mirror it locally. */
export async function syncCatalog(s: Session): Promise<{ books: number; removed: number }> {
  if (running) throw new Error('Catalogue sync already running');
  running = true;
  log.info('catalogue sync started');
  const started = Date.now();
  let count = 0;
  try {
    const { libraries } = await absJson<{ libraries: { id: string; mediaType: string; name: string }[] }>(s, '/api/libraries', { lane: 'background' });
    for (const lib of libraries.filter((l) => l.mediaType === 'book')) {
      const limit = 500;
      for (let page = 0; ; page++) {
        let data: { results: AbsListItem[]; total: number } | null = null;
        for (let attempt = 0; attempt < 4 && !data; attempt++) {
          try {
            data = await absJson(s, `/api/libraries/${lib.id}/items?limit=${limit}&page=${page}&sort=addedAt&desc=1`, { lane: 'background' });
          } catch (e) {
            log.warn(`page ${page} attempt ${attempt + 1} failed`, e);
            await sleep(5000 * (attempt + 1));
          }
        }
        if (!data) throw new Error(`Giving up on page ${page} of library ${lib.name}`);
        storeItems(data.results, started);
        count += data.results.length;
        kvSet('catalog.progress', JSON.stringify({ library: lib.name, done: count, total: data.total, at: Date.now() }));
        if (page === 0 || count % 10000 === 0) log.info(`${lib.name}: ${count.toLocaleString('en')} / ${data.total.toLocaleString('en')} books mirrored`);
        if (data.results.length < limit || (page + 1) * limit >= data.total) break;
      }
    }
    // Anything not seen in a complete pass is gone from Silo. Keep the row (progress, matches) but mark it.
    const removed = db
      .prepare("UPDATE books SET removed_at = ? WHERE last_seen_at < ? AND removed_at IS NULL AND format = 'audio'")
      .run(Date.now(), started).changes;
    kvSet('catalog.genres', ''); // recount genres from the fresh catalogue
    kvSet('catalog.lastSync', JSON.stringify({ at: Date.now(), books: count, removed: Number(removed), ms: Date.now() - started }));
    log.info(`synced ${count} books, ${removed} newly removed, in ${Math.round((Date.now() - started) / 1000)}s`);
    return { books: count, removed: Number(removed) };
  } finally {
    running = false;
  }
}

export function catalogStatus() {
  const total = (db.prepare('SELECT count(*) n FROM books WHERE removed_at IS NULL').get() as { n: number }).n;
  const removed = (db.prepare('SELECT count(*) n FROM books WHERE removed_at IS NOT NULL').get() as { n: number }).n;
  return {
    total,
    removed,
    running,
    lastSync: JSON.parse(kvGet('catalog.lastSync') ?? 'null'),
    progress: JSON.parse(kvGet('catalog.progress') ?? 'null'),
  };
}

/** Nightly sync loop, plus a full sync whenever no sync has completed yet (first start, or one cut short by a restart). */
export function startCatalogJob() {
  if (!config.jobs.catalog) return;
  const tick = async () => {
    try {
      const status = catalogStatus();
      const last = status.lastSync?.at ?? 0;
      const due = !status.lastSync || (danishHour() === config.catalogSyncHour && Date.now() - last > 20 * 3600_000);
      if (due && !running) {
        const s = serviceSession();
        if (s) await syncCatalog(s);
      }
    } catch (e) {
      log.error('sync failed', e);
    }
  };
  setTimeout(tick, 10_000);
  setInterval(tick, 10 * 60_000);
}

// ---------- removals between syncs ----------

/** An audiobook in Silo's ABS library, not an e-book ("eb-…") or a free book. */
export const isAudioId = (id: string) => !id.startsWith('eb-') && !id.startsWith('free');
const setRemoved = db.prepare('UPDATE books SET removed_at = ? WHERE id = ? AND removed_at IS NULL');

/**
 * Ask Silo which of these books still exist (100 per request) and mark the
 * rest removed, so deleted books stop showing up before the nightly sync.
 * Returns the ids that were removed.
 */
export async function verifyBooks(s: Session, all: string[]): Promise<string[]> {
  // Only Silo's audiobook side answers here: e-books (and the free books) live elsewhere and would all look gone.
  const ids = all.filter(isAudioId);
  const removed: string[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const r = await absJson<{ libraryItems?: { id: string; isMissing?: boolean }[] }>(s, '/api/items/batch/get', {
      method: 'POST',
      body: JSON.stringify({ libraryItemIds: chunk }),
      lane: 'background',
    });
    const alive = new Set((r?.libraryItems ?? []).filter((it) => !it.isMissing).map((it) => it.id));
    // An empty answer for a whole batch is more likely a hiccup than a mass deletion.
    if (!alive.size && chunk.length > 1) continue;
    const now = Date.now();
    for (const id of chunk) if (!alive.has(id) && setRemoved.run(now, id).changes) removed.push(id);
    if (i + 100 < ids.length) await sleep(1000);
  }
  if (removed.length) log.info(`${removed.length} books were removed from Silo since the last sync`);
  return removed;
}

const REMOVAL_CHECK_EVERY = 12 * 3600_000;

/** True when a periodic removal check is due (at least 12h since last removal check AND since last full catalog sync). */
export function removalCheckDue(now = Date.now()): boolean {
  if (running) return false;
  const last = Number(kvGet('catalog.removalCheck') ?? 0);
  if (now - last < REMOVAL_CHECK_EVERY) return false;
  const lastSync = (JSON.parse(kvGet('catalog.lastSync') ?? 'null') as { at?: number } | null)?.at ?? 0;
  if (now - lastSync < REMOVAL_CHECK_EVERY) return false;
  return true;
}

/** Check the books people actually see (popular ones) every 12 hours, skipping if syncCatalog ran recently. */
export function startRemovalCheckJob() {
  if (!config.jobs.catalog) return;
  const tick = async () => {
    if (!removalCheckDue()) return;
    const s = serviceSession();
    if (!s) return;
    const ids = (db.prepare("SELECT id FROM books WHERE removed_at IS NULL AND popularity > 0 AND format = 'audio'").all() as { id: string }[]).map((r) => r.id);
    await verifyBooks(s, ids).catch((e) => log.warn('removal check failed', e));
    kvSet('catalog.removalCheck', String(Date.now()));
  };
  setTimeout(() => void tick(), 5 * 60_000);
  setInterval(() => void tick(), 30 * 60_000);
}

// ---------- queries ----------

export interface BookRow {
  id: string;
  title: string;
  subtitle: string | null;
  author: string | null;
  narrator: string | null;
  series: string | null;
  genres: string;
  published_year: string | null;
  publisher?: string | null;
  language: string | null;
  duration: number | null;
  added_at: number | null;
  removed_at: number | null;
  danish_title?: string | null;
  work_key?: string | null;
  series_name?: string | null;
  series_seq?: number | null;
  popularity?: number | null;
  audible_ratings?: number | null;
  audible_avg?: number | null;
  format?: string | null;
}

export const LIST_COLS = `b.id, b.title, b.subtitle, b.author, b.narrator, b.series, b.genres, b.published_year, b.language,
  b.duration, b.added_at, b.removed_at, d.title AS danish_title, b.work_key, b.series_name, b.series_seq,
  b.popularity, pop.audible_ratings, pop.audible_avg, b.format, b.publisher`;
/** Joins every list query needs. */
export const LIST_FROM = `books b LEFT JOIN danish d ON d.book_id = b.id AND d.status = 'found' LEFT JOIN popularity pop ON pop.book_id = b.id`;

export function toCard(r: BookRow) {
  return {
    id: r.id,
    title: r.title,
    subtitle: r.subtitle,
    author: r.author,
    narrator: r.narrator,
    series: r.series,
    genres: JSON.parse(r.genres || '[]') as string[],
    year: r.published_year,
    publisher: r.publisher ?? null,
    language: r.language,
    duration: r.duration,
    addedAt: r.added_at,
    removed: r.removed_at != null,
    danishTitle: r.danish_title ?? null,
    workKey: r.work_key ?? null,
    seriesName: r.series_name ?? null,
    seriesSeq: r.series_seq ?? null,
    popularity: r.popularity ?? 0,
    rating: r.audible_ratings ? { count: r.audible_ratings, average: r.audible_avg ?? null } : null,
    format: (r.format === 'ebook' ? 'ebook' : 'audio') as 'audio' | 'ebook',
  };
}

function ftsQuery(q: string): string | null {
  const terms = q
    .normalize('NFKC')
    .replace(/["*():^]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8);
  if (!terms.length) return null;
  return terms.map((t, i) => `"${t}"${i === terms.length - 1 ? '*' : ''}`).join(' ');
}

/** How much popularity lifts a search hit (bm25 scores are negative; lower is better). */
const SEARCH_POPULARITY_WEIGHT = 1.5;

export function search(q: string, limit = 30, offset = 0, userId?: string, format?: 'audio' | 'ebook') {
  const fq = ftsQuery(q);
  if (!fq) return { results: [], total: 0 };
  const rows = db
    .prepare(
      // The best 2000 text matches first (in the index alone), then popularity among them.
      `WITH hits AS MATERIALIZED (
         SELECT rowid, bm25(books_fts, 0, 10, 3, 6, 2, 4, 10) AS r FROM books_fts WHERE books_fts MATCH ? ORDER BY r LIMIT 2000)
       SELECT ${LIST_COLS} FROM hits h JOIN books b ON b.rowid = h.rowid
       LEFT JOIN danish d ON d.book_id = b.id AND d.status = 'found' LEFT JOIN popularity pop ON pop.book_id = b.id
       WHERE b.removed_at IS NULL${format ? ' AND b.format = ?' : ''}
       ORDER BY h.r - b.popularity * ${SEARCH_POPULARITY_WEIGHT} LIMIT ? OFFSET ?`,
    )
    .all(...(format ? [fq, format, limit, offset] : [fq, limit, offset])) as unknown as BookRow[];
  return { results: collapseVersions(rows.map(toCard), userId) };
}

export type Sort = 'popular' | 'added' | 'title' | 'author' | 'year' | 'duration' | 'series';
const SORTS: Record<Sort, string> = {
  popular: 'b.popularity DESC, b.added_at DESC',
  added: 'b.added_at DESC',
  title: 'b.title COLLATE NOCASE ASC',
  author: 'b.author COLLATE NOCASE ASC, b.title COLLATE NOCASE ASC',
  year: 'b.published_year DESC',
  duration: 'b.duration DESC',
  series: 'b.series_seq IS NULL, b.series_seq ASC, b.published_year ASC',
};

export function browse(opts: { sort?: Sort; format?: 'audio' | 'ebook'; genre?: string; language?: string; author?: string; narrator?: string; series?: string; tags?: string[]; danish?: boolean; known?: boolean; limit?: number; offset?: number; userId?: string }) {
  const where = ['b.removed_at IS NULL'];
  const args: (string | number)[] = [];
  if (opts.format) {
    where.push('b.format = ?');
    args.push(opts.format);
  }
  if (opts.genre) {
    if (tagsReady) where.push(tagFilter('g', [opts.genre], args));
    else {
      where.push('EXISTS (SELECT 1 FROM json_each(b.genres) WHERE value = ?)');
      args.push(opts.genre);
    }
  }
  if (opts.language) {
    const l = opts.language.toLowerCase();
    const codes = [...new Set([l, l === 'english' ? 'en' : l])];
    if (tagsReady) where.push(tagFilter('l', codes, args));
    else {
      where.push('lower(b.language) IN (?, ?)');
      args.push(l, l === 'english' ? 'en' : l);
    }
  }
  if (opts.author) {
    // Any shared author, however each format spells the credit.
    const keys = authorKeys(opts.author);
    if (tagsReady) where.push(keys.length ? tagged('a', keys, args) : '0');
    else {
      where.push('author_match(b.author, ?)');
      args.push(opts.author);
    }
  }
  if (opts.narrator) {
    const keys = authorKeys(opts.narrator);
    if (tagsReady) where.push(keys.length ? tagged('n', keys, args) : '0');
    else {
      where.push('author_match(b.narrator, ?)');
      args.push(opts.narrator);
    }
  }
  if (opts.series) {
    // The series by its parsed name, also for books in several series.
    if (tagsReady) where.push(tagged('s', [opts.series], args));
    else {
      where.push('(b.series_name = ? OR b.series LIKE ? OR b.series LIKE ?)');
      args.push(opts.series, `${opts.series} #%`, `%, ${opts.series} #%`);
    }
  }
  // Moods (Lantern Track's tag keys): every one of them, said firmly enough.
  for (const t of (opts.tags ?? []).slice(0, 4)) {
    where.push('EXISTS (SELECT 1 FROM work_tags t WHERE t.work_key = b.work_key AND t.tag = ? AND t.weight >= 0.5)');
    args.push(t);
  }
  // Danish editions: a Danish title found for an audiobook, or a Danish e-book.
  if (opts.danish) where.push("(d.book_id IS NOT NULL OR (b.format = 'ebook' AND b.language = 'Danish'))");
  if (opts.known) where.push('b.popularity > 0');
  const order = SORTS[opts.sort ?? 'added'] ?? SORTS.added;
  const limit = Math.min(opts.limit ?? 40, 200);
  return pageOf(`SELECT ${LIST_COLS} FROM ${LIST_FROM} WHERE ${where.join(' AND ')} ORDER BY ${order}`, args, limit, opts.offset ?? 0, opts.userId);
}

let counted: { at: number; v: { total: number; ebooks: number } } | null = null;
/** How many books there are (kept ten minutes: counting a million rows is not free). */
export function catalogCount() {
  if (counted && Date.now() - counted.at < 600_000) return counted.v;
  const v = db.prepare("SELECT count(*) total, sum(format = 'ebook') ebooks FROM books WHERE removed_at IS NULL").get() as { total: number; ebooks: number };
  counted = { at: Date.now(), v };
  return v;
}

export function genres(): { name: string; count: number }[] {
  const cached = kvGet('catalog.genres');
  if (cached) {
    const c = JSON.parse(cached) as { at: number; data: { name: string; count: number }[] };
    if (c.data.length && Date.now() - c.at < 6 * 3600_000) return c.data;
  }
  const data = db
    .prepare(
      tagsReady
        ? `SELECT value AS name, count(*) AS count FROM book_tags WHERE kind = 'g' GROUP BY value ORDER BY count DESC`
        : `SELECT j.value AS name, count(*) AS count FROM books b, json_each(b.genres) j
           WHERE b.removed_at IS NULL GROUP BY j.value ORDER BY count DESC`,
    )
    .all() as { name: string; count: number }[];
  // Never cache an empty list (asked for before the first sync finished).
  if (data.length) kvSet('catalog.genres', JSON.stringify({ at: Date.now(), data }));
  return data;
}

const getBookStmt = db.prepare(`SELECT ${LIST_COLS}, b.description, b.publisher FROM ${LIST_FROM} WHERE b.id = ?`);

export function getBook(id: string) {
  const r = getBookStmt.get(id) as (BookRow & { description: string | null; publisher: string | null }) | undefined;
  return r ? { ...toCard(r), description: r.description, publisher: r.publisher } : null;
}

/** Batch lookup for many book IDs at once (replaces N+1 getBook loops). */
export function getBooks(ids: string[]) {
  const unique = [...new Set(ids)];
  const map = new Map<string, NonNullable<ReturnType<typeof getBook>>>();
  for (let i = 0; i < unique.length; i += 200) {
    const chunk = unique.slice(i, i + 200);
    const rows = db
      .prepare(`SELECT ${LIST_COLS}, b.description, b.publisher FROM ${LIST_FROM} WHERE b.id IN (${chunk.map(() => '?').join(',')})`)
      .all(...chunk) as unknown as (BookRow & { description: string | null; publisher: string | null })[];
    for (const r of rows) map.set(r.id, { ...toCard(r), description: r.description, publisher: r.publisher });
  }
  return map;
}

/** Every available version of the work this book belongs to, the book itself included. */
export function versionsOf(id: string) {
  const b = db.prepare('SELECT work_key FROM books WHERE id = ?').get(id) as { work_key: string | null } | undefined;
  if (!b?.work_key) return { workKey: null, versions: [] };
  const rows = db
    .prepare(
      `SELECT ${LIST_COLS}, b.num_files, b.size FROM ${LIST_FROM}
       WHERE b.work_key = ? AND (b.removed_at IS NULL OR b.id = ?) ORDER BY b.added_at DESC LIMIT 30`,
    )
    .all(b.work_key, id) as unknown as BookRow[];
  // The same book filed as another work (an edition without its series, under another series name)
  const me = rows.find((r) => r.id === id);
  if (me) {
    const ids = sameBookElsewhere(toCard(me), b.work_key).map((r) => r.id).slice(0, 30 - rows.length);
    if (ids.length) rows.push(...(db.prepare(`SELECT ${LIST_COLS}, b.num_files, b.size FROM ${LIST_FROM} WHERE b.id IN (${ids.map(() => '?').join(',')})`).all(...ids) as unknown as BookRow[]));
  }
  return { workKey: b.work_key, versions: rows.map(toCard) };
}

/** The books of a series in reading order, one card per work. */
export function seriesBooks(name: string, userId?: string) {
  const args: (string | number)[] = [];
  const cond = tagsReady ? tagged('s', [name], args) : '(b.series_name = ? OR b.series LIKE ? OR b.series LIKE ?)';
  if (!tagsReady) args.push(name, `${name} #%`, `%, ${name} #%`);
  const rows = db
    .prepare(`SELECT ${LIST_COLS} FROM ${LIST_FROM} WHERE b.removed_at IS NULL AND ${cond} ORDER BY ${SORTS.series} LIMIT 300`)
    .all(...args) as unknown as BookRow[];
  return { name, books: collapseVersions(rows.map(toCard), userId) };
}

/** A person's (or series') page header: how many books, hours, formats, years, and the genres they are in. */
export function personSummary(kind: 'author' | 'narrator' | 'series', name: string) {
  const [cond, args] = whoCondition(kind, name);
  const rows = db
    .prepare(`SELECT b.format, b.duration, b.genres, b.published_year, b.work_key, b.narrator FROM books b WHERE b.removed_at IS NULL AND ${cond} LIMIT 2000`)
    .all(...args) as { format: string | null; duration: number | null; genres: string | null; published_year: number | null; work_key: string | null; narrator: string | null }[];
  const works = new Set<string>();
  let seconds = 0;
  let ebooks = 0;
  const genres = new Map<string, number>();
  const narrators = new Map<string, number>();
  let first = Infinity;
  let last = -Infinity;
  for (const r of rows) {
    works.add(r.work_key ?? `${works.size}`);
    if (r.format === 'ebook') ebooks++;
    else seconds += r.duration ?? 0;
    for (const g of JSON.parse(r.genres || '[]') as string[]) genres.set(g, (genres.get(g) ?? 0) + 1);
    if (kind !== 'narrator') for (const n of (r.narrator ?? '').split(',').map((x) => x.trim()).filter(Boolean)) narrators.set(n, (narrators.get(n) ?? 0) + 1);
    if (r.published_year) {
      first = Math.min(first, r.published_year);
      last = Math.max(last, r.published_year);
    }
  }
  const topOf = (m: Map<string, number>, n: number) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
  return {
    works: works.size,
    audiobooks: rows.length - ebooks,
    ebooks,
    hours: Math.round(seconds / 3600),
    genres: topOf(genres, 5),
    narrators: topOf(narrators, 3),
    years: Number.isFinite(first) ? [first, last] : null,
  };
}

/** The next book in the series of `id` (by series place), as an audiobook where there is one. */
export function nextInSeries(id: string, userId?: string) {
  const b = db.prepare('SELECT series_name, series_seq FROM books WHERE id = ?').get(id) as { series_name: string | null; series_seq: number | null } | undefined;
  if (!b?.series_name || b.series_seq == null) return null;
  const later = seriesBooks(b.series_name, userId).books.filter((c) => c.seriesSeq != null && c.seriesSeq > b.series_seq! && !c.removed);
  if (!later.length) return null;
  const seq = Math.min(...later.map((c) => c.seriesSeq!));
  const same = later.filter((c) => c.seriesSeq === seq);
  return same.find((c) => c.format === 'audio') ?? same[0]!;
}

/**
 * For books the user has progress in: the version they chose instead, where
 * they chose another one. Used to show the chosen version in "continue listening".
 */
export function resolvePreferred(ids: string[], userId: string, knownKeys?: Record<string, string>) {
  const prefs = preferences(userId);
  const out: Record<string, ReturnType<typeof toCard>> = {};
  const slice = ids.slice(0, 200);
  if (!prefs.size || !slice.length) return out;
  let keyMap = knownKeys;
  if (!keyMap) {
    keyMap = {};
    const rows = db
      .prepare(`SELECT id, work_key FROM books WHERE id IN (${slice.map(() => '?').join(',')}) AND work_key IS NOT NULL`)
      .all(...slice) as { id: string; work_key: string }[];
    for (const r of rows) keyMap[r.id] = r.work_key;
  }
  const wantedPrefs: [string, string][] = [];
  for (const id of slice) {
    const k = keyMap[id];
    const pref = k ? prefs.get(k) : undefined;
    if (pref && pref !== id) wantedPrefs.push([id, pref]);
  }
  if (!wantedPrefs.length) return out;
  const prefBooks = getBooks(wantedPrefs.map(([, pref]) => pref));
  for (const [id, pref] of wantedPrefs) {
    const card = prefBooks.get(pref);
    if (card && !card.removed) out[id] = card;
  }
  return out;
}

export type PopularList = 'denmark' | 'trending' | 'loved';
const LISTS: Record<PopularList, { where: string; order: string }> = {
  // The Apple Books Denmark top 100, in chart order.
  denmark: { where: 'pop.apple_dk_rank IS NOT NULL', order: 'pop.apple_dk_rank ASC' },
  // Selling now on Audible, best placed first, then the more popular book.
  trending: { where: 'pop.trending_rank IS NOT NULL', order: 'pop.trending_rank ASC, b.popularity DESC' },
  // Loved by listeners: highly rated by many.
  loved: { where: 'pop.audible_ratings >= 1000 AND pop.audible_avg >= 4.6', order: 'pop.audible_ratings * pop.audible_avg DESC' },
};

export function popularList(list: PopularList, opts: { genre?: string; limit?: number; offset?: number; userId?: string }) {
  const l = LISTS[list];
  if (!l) return { results: [] };
  const where = ['b.removed_at IS NULL', l.where];
  const args: (string | number)[] = [];
  if (opts.genre) {
    where.push('EXISTS (SELECT 1 FROM json_each(b.genres) WHERE value = ?)');
    args.push(opts.genre);
  }
  // From the chart (an inner join): a few hundred charted books, not a walk through every book.
  const from = `popularity pop JOIN books b ON b.id = pop.book_id LEFT JOIN danish d ON d.book_id = b.id AND d.status = 'found'`;
  const lim = Math.max(1, Math.min(Math.trunc(opts.limit ?? 30) || 30, 100));
  const off = Math.max(0, Math.trunc(opts.offset ?? 0) || 0);
  return pageOf(`SELECT ${LIST_COLS} FROM ${from} WHERE ${where.join(' AND ')} ORDER BY ${l.order}`, args, lim, off, opts.userId);
}

/**
 * One page of cards, each work shown once. Rows are over-fetched because
 * versions collapse; `next` is the offset to ask for the following page.
 */
function pageOf(sql: string, args: (string | number)[], limit: number, offset: number, userId?: string) {
  const safeLimit = Math.max(1, Math.min(Math.trunc(limit) || 40, 200));
  const safeOffset = Math.max(0, Math.trunc(offset) || 0);
  const rows = db.prepare(`${sql} LIMIT ? OFFSET ?`).all(...args, safeLimit * 3, safeOffset) as unknown as BookRow[];
  const cards = collapseVersions(rows.map(toCard), userId);
  const results = cards.slice(0, safeLimit);
  const last = results[results.length - 1];
  const used = last ? rows.findIndex((r) => r.id === last.id) + 1 : 0;
  const next = rows.length < safeLimit * 3 && cards.length <= safeLimit ? null : safeOffset + Math.max(used, 1);
  return { results, next };
}

/**
 * For a book that is gone: available books with the same main title by the
 * same author, even when they are not grouped as versions (e.g. one edition
 * lacks the series number). Most popular first.
 */
export function alternativesTo(id: string) {
  const b = getBook(id);
  if (!b) return [];
  const key = titleKey(b.title, true);
  const names = surnames(b.author);
  const first = key.split(' ').slice(0, 2).join(' ');
  if (key.length < 3 || !names.size) return [];
  const rows = db
    .prepare(
      `SELECT ${LIST_COLS} FROM ${LIST_FROM}
       WHERE b.removed_at IS NULL AND b.id != ? AND lower(b.title) LIKE ? ORDER BY b.popularity DESC LIMIT 200`,
    )
    .all(id, `%${first.split(' ')[0]}%`) as unknown as BookRow[];
  return rows
    .filter((r) => titleKey(r.title, true) === key && [...surnames(r.author)].some((n) => names.has(n)))
    .slice(0, 10)
    .map(toCard);
}
