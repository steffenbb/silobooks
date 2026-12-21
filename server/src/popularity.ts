/**
 * Popularity, so that well-known books rise above the long tail.
 *
 * Signals, strongest first:
 *  - Audible: how many listeners rated the book (from enrichment matches, refreshed in batches of 50).
 *  - Open Library: how many readers shelved the book (the top 30,000 works, imported weekly).
 *  - Apple Books Denmark: the store's top 100 audiobooks (refreshed every few hours).
 *  - Audible bestsellers per category: what sells right now (refreshed daily).
 *
 * Each book gets a score; `books.popularity` holds the best score among the
 * versions of a work, so every version of a popular book sorts as popular.
 */
import { config } from './config.ts';
import { db, kvGet, kvSet, tx } from './db.ts';
import { logger } from './log.ts';
import { Pacer, sleep } from './util.ts';

const log = logger('popular');
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const pacer = new Pacer(2500);

// ---------------- matching remote titles to local books ----------------

/** Title key: the title without edition noise or series numbering. With `main`, also without the subtitle. */
export function titleKey(title: string, main = false): string {
  let t = title.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  if (main) t = t.split(/:\s|\s[-–—]\s/)[0]!;
  return t
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/,?\s*\b(book|volume|vol\.?|bind|del|part)\s*\d+\b.*$/i, ' ')
    .replace(/\b(unabridged|abridged|uforkortet|a novel)\b/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9æøå]+/g, ' ')
    .replace(/^(the|a|an) /, '')
    .trim();
}

/** Surnames of everyone credited, e.g. "Neil Strauss - contributor & Kevin Hart" → {strauss, hart}. */
export function surnames(authors: string | string[] | null | undefined): Set<string> {
  const list = (Array.isArray(authors) ? authors : [authors ?? ''])
    .flatMap((a) => (a ?? '').split(/,|&|;|\band\b|\bog\b/))
    .map((a) => a.replace(/\s+-\s+\w+.*$/, '').replace(/\(.*?\)/g, ''));
  const out = new Set<string>();
  for (const a of list) {
    const words = a
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .split(/[^a-z0-9æøå]+/)
      .filter((w) => w.length > 1 && !['jr', 'sr', 'phd', 'dr'].includes(w));
    if (words.length) out.add(words[words.length - 1]!);
  }
  return out;
}

export interface Local {
  id: string;
  full: string;
  names: Set<string>;
}
export interface TitleIndex {
  full: Map<string, Local[]>;
  main: Map<string, Local[]>;
}

export function buildIndex(books: Iterable<{ id: string; title: string; author: string | null }>): TitleIndex {
  const idx: TitleIndex = { full: new Map(), main: new Map() };
  const add = (m: Map<string, Local[]>, k: string, l: Local) => {
    if (k.length < 2) return;
    let list = m.get(k);
    if (!list) m.set(k, (list = []));
    list.push(l);
  };
  for (const b of books) {
    const l = { id: b.id, full: titleKey(b.title), names: surnames(b.author) };
    add(idx.full, l.full, l);
    add(idx.main, titleKey(b.title, true), l);
  }
  return idx;
}

/**
 * Local books that are this title by (one of) these authors. The whole title
 * wins; failing that, the main title (before any subtitle) is used, but only
 * when it points at one book: "Dune" must not light up every "Dune: House …".
 */
export function matchIn(idx: TitleIndex, title: string, authors: string | string[] | null | undefined): string[] {
  const names = surnames(authors);
  const byAuthor = (l: Local[] | undefined) => (l ?? []).filter((c) => [...names].some((n) => c.names.has(n)));
  const exact = byAuthor(idx.full.get(titleKey(title)));
  if (exact.length) return exact.map((c) => c.id);
  const loose = byAuthor(idx.main.get(titleKey(title, true)));
  return new Set(loose.map((c) => c.full)).size === 1 ? loose.map((c) => c.id) : [];
}

let cachedIndex: { at: number; idx: TitleIndex } | null = null;

async function ensureLocalIndex(): Promise<TitleIndex> {
  if (cachedIndex && Date.now() - cachedIndex.at <= HOUR) return cachedIndex.idx;
  const idx: TitleIndex = { full: new Map(), main: new Map() };
  const pageStmt = db.prepare('SELECT rowid, id, title, author FROM books WHERE removed_at IS NULL AND rowid > ? ORDER BY rowid LIMIT 4000');
  let after = 0;
  for (;;) {
    const rows = pageStmt.all(after) as { rowid: number; id: string; title: string; author: string | null }[];
    if (!rows.length) break;
    const part = buildIndex(rows);
    for (const [k, v] of part.full) {
      const list = idx.full.get(k);
      if (list) list.push(...v);
      else idx.full.set(k, v);
    }
    for (const [k, v] of part.main) {
      const list = idx.main.get(k);
      if (list) list.push(...v);
      else idx.main.set(k, v);
    }
    after = rows[rows.length - 1]!.rowid;
    if (rows.length < 4000) break;
    await new Promise<void>((r) => setImmediate(r));
  }
  cachedIndex = { at: Date.now(), idx };
  return idx;
}

function releaseLocalIndex() {
  cachedIndex = null;
}

export function findLocal(title: string, authors: string | string[] | null | undefined): string[] {
  if (!cachedIndex || Date.now() - cachedIndex.at > HOUR) {
    const rows = db.prepare('SELECT id, title, author FROM books WHERE removed_at IS NULL').iterate() as Iterable<{ id: string; title: string; author: string | null }>;
    cachedIndex = { at: Date.now(), idx: buildIndex(rows) };
  }
  return matchIn(cachedIndex.idx, title, authors);
}

// ---------------- scores ----------------

export function score(p: { audible_ratings?: number | null; ol_readers?: number | null; apple_dk_rank?: number | null; trending_rank?: number | null }) {
  let s = Math.log10(1 + (p.audible_ratings ?? 0)) + 0.8 * Math.log10(1 + (p.ol_readers ?? 0));
  if (p.apple_dk_rank) s += 2.5 - p.apple_dk_rank / 100;
  if (p.trending_rank) s += 1 - p.trending_rank / 100;
  return Math.round(s * 1000) / 1000;
}

/** Recompute scores for these books and spread the best one over each work's versions. */
function rescore(ids: Iterable<string>) {
  const get = db.prepare('SELECT audible_ratings, ol_readers, apple_dk_rank, trending_rank FROM popularity WHERE book_id = ?');
  const setScore = db.prepare('UPDATE popularity SET score = ? WHERE book_id = ?');
  const keyOf = db.prepare('SELECT work_key FROM books WHERE id = ?');
  const spreadWork = db.prepare(
    `UPDATE books SET popularity = coalesce((SELECT max(p.score) FROM books v JOIN popularity p ON p.book_id = v.id WHERE v.work_key = ?), 0)
     WHERE work_key = ?`,
  );
  const spreadOne = db.prepare('UPDATE books SET popularity = coalesce((SELECT score FROM popularity WHERE book_id = ?), 0) WHERE id = ?');
  tx(() => {
    const works = new Set<string>();
    for (const id of ids) {
      const p = get.get(id) as Parameters<typeof score>[0] | undefined;
      if (p) setScore.run(score(p), id);
      const k = (keyOf.get(id) as { work_key: string | null } | undefined)?.work_key;
      if (k) works.add(k);
      else spreadOne.run(id, id);
    }
    for (const k of works) spreadWork.run(k, k);
  });
}

/** Make the metadata jobs look at popular books first (opening a book scores 50). */
function prioritise(ids: Iterable<string>) {
  const pr = db.prepare(
    `INSERT INTO priority (book_id, score, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(book_id) DO UPDATE SET score = max(score, excluded.score)`,
  );
  const sc = db.prepare('SELECT score FROM popularity WHERE book_id = ?');
  const now = Date.now();
  tx(() => {
    for (const id of ids) {
      const s = (sc.get(id) as { score: number } | undefined)?.score ?? 0;
      pr.run(id, Math.min(45, 10 + Math.round(s * 5)), now);
    }
  });
}

/** Replace one ranked signal: set it for the books found, clear it for the rest. */
function replaceRanks(col: 'apple_dk_rank' | 'trending_rank', ranks: Map<string, number>) {
  const atCol = col === 'apple_dk_rank' ? 'apple_at' : 'trending_at';
  const old = (db.prepare(`SELECT book_id FROM popularity WHERE ${col} IS NOT NULL`).all() as { book_id: string }[]).map((r) => r.book_id);
  const now = Date.now();
  tx(() => {
    db.prepare(`UPDATE popularity SET ${col} = NULL WHERE ${col} IS NOT NULL`).run();
    const up = db.prepare(
      `INSERT INTO popularity (book_id, ${col}, ${atCol}) VALUES (?, ?, ?)
       ON CONFLICT(book_id) DO UPDATE SET ${col} = excluded.${col}, ${atCol} = excluded.${atCol}`,
    );
    for (const [id, r] of ranks) up.run(id, r, now);
  });
  rescore(new Set([...old, ...ranks.keys()]));
  prioritise(ranks.keys());
}

// ---------------- fetching ----------------

async function getJson<T>(url: string, tries = 4): Promise<T | null> {
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt) await sleep(15_000 * attempt);
    const res = await pacer
      .run(() => fetch(url, { headers: { 'User-Agent': config.userAgent, Accept: 'application/json' }, signal: AbortSignal.timeout(60_000) }))
      .catch(() => null);
    if (!res) continue;
    if (res.status === 429 || res.status >= 500) continue;
    if (!res.ok) return null;
    const body = await res.json().catch(() => null);
    // Open Library answers an overloaded search with 200 and a "detail" message.
    if (body && typeof body === 'object' && 'detail' in body && !('docs' in body)) continue;
    return body as T;
  }
  return null;
}

// Apple Books Denmark top 100 ---------------------------------------------------

export async function refreshAppleDenmark() {
  const d = await getJson<{ feed?: { results?: { name: string; artistName: string }[] } }>(
    'https://rss.applemarketingtools.com/api/v2/dk/audio-books/top/100/audio-books.json',
  );
  const list = d?.feed?.results;
  if (!list?.length) return log.warn('Apple Books Denmark chart unavailable');
  await ensureLocalIndex();
  try {
    const ranks = new Map<string, number>();
    let titles = 0;
    list.forEach((e, i) => {
      const matched = findLocal(e.name, e.artistName);
      if (matched.length) titles++;
      for (const id of matched) if (!ranks.has(id)) ranks.set(id, i + 1);
    });
    replaceRanks('apple_dk_rank', ranks);
    kvSet('popular.apple', JSON.stringify({ at: Date.now(), chart: list.length, found: ranks.size }));
    log.info(`Apple Books Denmark: ${titles} of the top ${list.length} are in the library (${ranks.size} books with versions)`);
  } finally {
    releaseLocalIndex();
  }
}

// Audible bestsellers by category (what sells now) -------------------------------

interface AudibleProduct {
  asin: string;
  title?: string;
  authors?: { name: string }[];
  rating?: { overall_distribution?: { num_ratings?: number; average_rating?: number } };
}

const setAudible = db.prepare(
  `INSERT INTO popularity (book_id, audible_ratings, audible_avg, audible_at) VALUES (?, ?, ?, ?)
   ON CONFLICT(book_id) DO UPDATE SET audible_ratings = excluded.audible_ratings, audible_avg = excluded.audible_avg, audible_at = excluded.audible_at`,
);

/** Called by enrichment when a book is matched, and by the batch refresh. */
export function storeAudibleRating(bookId: string, p: AudibleProduct, rescoreNow = true) {
  const r = p.rating?.overall_distribution;
  if (!r) return;
  setAudible.run(bookId, r.num_ratings ?? 0, r.average_rating ?? null, Date.now());
  if (rescoreNow) rescore([bookId]);
}

export async function refreshTrending() {
  const cats = await getJson<{ categories?: { id: string; name: string }[] }>('https://api.audible.com/1.0/catalog/categories?categories_num_levels=1');
  if (!cats?.categories?.length) return log.warn('Audible categories unavailable');
  await ensureLocalIndex();
  try {
    const ranks = new Map<string, number>();
    const rated = new Set<string>();
    for (const c of cats.categories) {
      const q = new URLSearchParams({ category_id: c.id, num_results: '50', products_sort_by: 'BestSellers', response_groups: 'product_desc,contributors,rating' });
      const d = await getJson<{ products?: AudibleProduct[] }>(`https://api.audible.com/1.0/catalog/products?${q}`);
      (d?.products ?? []).forEach((p, i) => {
        if (!p.title) return;
        for (const id of findLocal(p.title, p.authors?.map((a) => a.name) ?? [])) {
          ranks.set(id, Math.min(ranks.get(id) ?? 99, i + 1));
          storeAudibleRating(id, p, false);
          rated.add(id);
        }
      });
    }
    replaceRanks('trending_rank', ranks);
    rescore(rated);
    kvSet('popular.trending', JSON.stringify({ at: Date.now(), found: ranks.size }));
    log.info(`Audible bestsellers: ${ranks.size} in the library across ${cats.categories.length} categories`);
  } finally {
    releaseLocalIndex();
  }
}

// Open Library: most shelved works ---------------------------------------------

const OL_PAGES = Number(process.env.OL_PAGES ?? 30); // × 1,000 works
const setOl = db.prepare(
  `INSERT INTO popularity (book_id, ol_readers, ol_at) VALUES (?, ?, ?)
   ON CONFLICT(book_id) DO UPDATE SET
     ol_readers = CASE WHEN ol_at = excluded.ol_at THEN max(ol_readers, excluded.ol_readers) ELSE excluded.ol_readers END,
     ol_at = excluded.ol_at`,
);

export async function refreshOpenLibrary() {
  // Resume an import interrupted by a restart.
  const cp = JSON.parse(kvGet('popular.olCheckpoint') || 'null') as { run: number; page: number; found: number } | null;
  const run = cp && Date.now() - cp.run < 3 * DAY ? cp.run : Date.now();
  let found = cp && cp.run === run ? cp.found : 0;
  await ensureLocalIndex();
  try {
    for (let page = cp && cp.run === run ? cp.page : 1; page <= OL_PAGES; page++) {
      const d = await getJson<{ docs?: { title?: string; author_name?: string[]; readinglog_count?: number }[] }>(
        `https://openlibrary.org/search.json?q=*:*&sort=readinglog&limit=1000&page=${page}&fields=title,author_name,readinglog_count`,
        6,
      );
      // An overloaded search can answer with an empty page; that is not the end of the list.
      if (!d?.docs?.length) {
        log.warn(`Open Library page ${page} unavailable; will resume later`);
        kvSet('popular.olCheckpoint', JSON.stringify({ run, page, found }));
        return;
      }
      const touched = new Set<string>();
      tx(() => {
        for (const w of d.docs!) {
          if (!w.title || !w.readinglog_count) continue;
          for (const id of findLocal(w.title, w.author_name ?? [])) {
            setOl.run(id, w.readinglog_count, run);
            touched.add(id);
          }
        }
      });
      rescore(touched);
      prioritise(touched);
      found += touched.size;
      kvSet('popular.olCheckpoint', JSON.stringify({ run, page: page + 1, found }));
      if (page % 5 === 0) log.info(`Open Library: ${page * 1000} works read, ${found} library books matched`);
      if (d.docs.length < 1000) break;
      await sleep(3000);
    }
    // Works that fell out of the top list lose their count.
    const stale = (db.prepare('SELECT book_id FROM popularity WHERE ol_at IS NOT NULL AND ol_at != ?').all(run) as { book_id: string }[]).map((r) => r.book_id);
    db.prepare('UPDATE popularity SET ol_readers = NULL, ol_at = NULL WHERE ol_at IS NOT NULL AND ol_at != ?').run(run);
    rescore(stale);
    kvSet('popular.olCheckpoint', '');
    kvSet('popular.ol', JSON.stringify({ at: Date.now(), found }));
    log.info(`Open Library: done, ${found} library books matched`);
  } finally {
    releaseLocalIndex();
  }
}

// Audible ratings for matched books, 50 per request --------------------------------

/** Returns how many books were refreshed (0 when nothing is due). */
export async function refreshAudibleRatings(): Promise<number> {
  const due = db
    .prepare(
      `SELECT e.book_id, e.asin FROM enrichment e LEFT JOIN popularity p ON p.book_id = e.book_id
       WHERE e.asin IS NOT NULL AND e.status IN ('matched', 'probable') AND (p.audible_at IS NULL OR p.audible_at < ?)
       ORDER BY p.audible_at IS NOT NULL, p.score DESC LIMIT 50`,
    )
    .all(Date.now() - 30 * DAY) as { book_id: string; asin: string }[];
  if (!due.length) return 0;
  const q = new URLSearchParams({ asins: due.map((d) => d.asin).join(','), response_groups: 'rating' });
  const d = await getJson<{ products?: AudibleProduct[] }>(`https://api.audible.com/1.0/catalog/products?${q}`);
  const byAsin = new Map((d?.products ?? []).map((p) => [p.asin, p]));
  const now = Date.now();
  tx(() => {
    for (const x of due) {
      const p = byAsin.get(x.asin);
      if (p?.rating) storeAudibleRating(x.book_id, p, false);
      else setAudible.run(x.book_id, 0, null, now); // not sold any more: don't ask again for a month
    }
  });
  rescore(due.map((x) => x.book_id));
  return due.length;
}

// ---------------- lists for the app ----------------

export function popularityStatus() {
  const n = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  const parse = (k: string) => JSON.parse(kvGet(k) || 'null');
  return {
    scored: n('SELECT count(*) n FROM books WHERE popularity > 0 AND removed_at IS NULL'),
    audibleRated: n('SELECT count(*) n FROM popularity WHERE audible_ratings > 0'),
    openLibrary: n('SELECT count(*) n FROM popularity WHERE ol_readers > 0'),
    apple: parse('popular.apple'),
    trending: parse('popular.trending'),
    ol: parse('popular.ol'),
    olCheckpoint: parse('popular.olCheckpoint'),
  };
}

// ---------------- job ----------------

async function due(key: string, every: number, run: () => Promise<unknown>) {
  const last = JSON.parse(kvGet(key) || 'null') as { at: number } | null;
  if (last && Date.now() - last.at < every) return;
  await run().catch((e) => log.error(`${key} failed`, e));
}

export function startPopularityJob() {
  if (!config.jobs.popularity) return;
  (async () => {
    await sleep(60_000);
    for (;;) {
      await due('popular.apple', 3 * HOUR, refreshAppleDenmark);
      await due('popular.trending', DAY, refreshTrending);
      await due('popular.ol', 7 * DAY, refreshOpenLibrary);
      // Between the lists, keep Audible ratings fresh; idle when nothing is due.
      const until = Date.now() + 30 * 60_000;
      while (Date.now() < until) {
        const n = await refreshAudibleRatings().catch((e) => (log.warn('rating refresh failed', e), 0));
        if (!n) await sleep(5 * 60_000);
      }
    }
  })().catch((e) => log.error('popularity loop crashed', e));
}
