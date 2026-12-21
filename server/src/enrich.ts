/**
 * Match local books to an Audible edition by title/author/narrator AND runtime,
 * then fetch chapter markers (Audnexus, falling back to Audible) and the ISBN.
 * Results are cached forever in `enrichment`; misses are retried after 30 days.
 */
import { config } from './config.ts';
import { db } from './db.ts';
import { logger } from './log.ts';
import { mainTitle, normalize, Pacer, similarity, sleep } from './util.ts';
import { storeAudibleRating } from './popularity.ts';
import { scanQueue } from './scanQueue.ts';

const log = logger('enrich');
const pacer = new Pacer(config.enrichIntervalSec * 1000);
const DAY = 86400_000;

export interface Chapter {
  start: number;
  end: number;
  title: string;
}

interface AudibleProduct {
  asin: string;
  title?: string;
  subtitle?: string;
  runtime_length_min?: number;
  isbn?: string;
  language?: string;
  format_type?: string;
  content_delivery_type?: string;
  authors?: { name: string }[];
  rating?: { overall_distribution?: { num_ratings?: number; average_rating?: number } };
  narrators?: { name: string }[];
}

async function getJson<T>(url: string): Promise<{ status: number; data: T | null }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, { headers: { 'User-Agent': config.userAgent, Accept: 'application/json' }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (!res) {
      await sleep(2000 * (attempt + 1));
      continue;
    }
    if (res.status === 429 || res.status === 503) {
      const ra = Number(res.headers.get('retry-after')) || 5 * (attempt + 1);
      log.warn(`${new URL(url).host} said ${res.status}, waiting ${ra}s`);
      await sleep(ra * 1000);
      continue;
    }
    if (!res.ok) return { status: res.status, data: null };
    return { status: res.status, data: (await res.json()) as T };
  }
  return { status: 0, data: null };
}

export interface MatchInput {
  title: string;
  author: string | null;
  narrator: string | null;
  duration: number | null;
}

export interface MatchResult {
  product: AudibleProduct;
  diffSec: number;
  confidence: number;
  status: 'matched' | 'probable';
  reason: string;
}

/** Pure scoring so it can be unit tested. */
export function pickEdition(book: MatchInput, products: AudibleProduct[]): MatchResult | null {
  if (!book.duration) return null;
  const dur = book.duration;
  let best: MatchResult | null = null;
  for (const p of products) {
    if (!p.runtime_length_min) continue;
    if (p.content_delivery_type && /PodcastParent|Periodical/i.test(p.content_delivery_type)) continue;
    const diffSec = Math.abs(p.runtime_length_min * 60 - dur);
    const strict = Math.max(180, dur * 0.015);
    const loose = Math.max(600, dur * 0.03);
    if (diffSec > loose) continue;
    const titleSim = Math.max(
      similarity(mainTitle(book.title), mainTitle(p.title ?? '')),
      similarity(book.title, [p.title, p.subtitle].filter(Boolean).join(': ')),
    );
    if (titleSim < 0.6) continue;
    const authorSim = book.author
      ? Math.max(0, ...(p.authors ?? []).map((a) => similarity(book.author!.split(',')[0]!, a.name)))
      : 0.5;
    let narratorOk = true;
    if (book.narrator && p.narrators?.length) {
      const local = book.narrator.split(/,|&| and /).map(normalize).filter(Boolean);
      const remote = p.narrators.map((n) => normalize(n.name));
      narratorOk = local.some((l) => remote.some((r) => similarity(l, r) >= 0.8));
    }
    const durScore = diffSec <= 60 ? 1 : diffSec <= strict ? 0.9 : 0.6;
    const confidence = 0.55 * durScore + 0.25 * titleSim + 0.1 * authorSim + 0.1 * (narratorOk ? 1 : 0);
    const status: MatchResult['status'] = diffSec <= strict && narratorOk && titleSim >= 0.75 ? 'matched' : 'probable';
    const reason = `runtime Δ${Math.round(diffSec)}s, title ${titleSim.toFixed(2)}, author ${authorSim.toFixed(2)}, narrator ${narratorOk ? 'ok' : 'differs'}`;
    if (!best || confidence > best.confidence) best = { product: p, diffSec, confidence, status, reason };
  }
  return best;
}

const GROUPS = 'product_desc,product_attrs,product_details,contributors,series,rating';

async function searchAudible(book: MatchInput): Promise<AudibleProduct[]> {
  const author = (book.author ?? '').split(',')[0]!.trim();
  const tries: Record<string, string>[] = [
    { title: mainTitle(book.title), author },
    { title: mainTitle(book.title) },
    { keywords: `${mainTitle(book.title)} ${author}`.trim() },
  ];
  const seen = new Map<string, AudibleProduct>();
  for (const t of tries) {
    const q = new URLSearchParams({ ...t, num_results: '25', products_sort_by: 'Relevance', response_groups: GROUPS });
    const { data } = await pacer.run(() => getJson<{ products?: AudibleProduct[] }>(`https://api.audible.com/1.0/catalog/products?${q}`));
    for (const p of data?.products ?? []) seen.set(p.asin, p);
    if (pickEdition(book, [...seen.values()])?.status === 'matched') break;
  }
  return [...seen.values()];
}

interface AudnexusChapters {
  chapters?: { startOffsetMs: number; lengthMs: number; title: string }[];
  isAccurate?: boolean;
  runtimeLengthMs?: number;
}

async function fetchChapters(asin: string): Promise<{ chapters: Chapter[]; accurate: boolean } | null> {
  const ax = await pacer.run(() => getJson<AudnexusChapters>(`https://api.audnex.us/books/${asin}/chapters?region=us`));
  let list = ax.data?.chapters;
  let accurate = !!ax.data?.isAccurate;
  if (!list?.length) {
    const au = await pacer.run(() =>
      getJson<{ content_metadata?: { chapter_info?: { chapters?: { start_offset_ms: number; length_ms: number; title: string }[]; is_accurate?: boolean } } }>(
        `https://api.audible.com/1.0/content/${asin}/metadata?response_groups=chapter_info&quality=High&chapter_titles_type=Flat`,
      ),
    );
    const ci = au.data?.content_metadata?.chapter_info;
    list = ci?.chapters?.map((c) => ({ startOffsetMs: c.start_offset_ms, lengthMs: c.length_ms, title: c.title }));
    accurate = !!ci?.is_accurate;
  }
  if (!list?.length) return null;
  return {
    chapters: list.map((c) => ({ start: c.startOffsetMs / 1000, end: (c.startOffsetMs + c.lengthMs) / 1000, title: c.title })),
    accurate,
  };
}

const save = db.prepare(`
  INSERT INTO enrichment (book_id, status, asin, region, isbn, audible_runtime_min, duration_diff_sec, confidence, reason,
    chapters, chapters_accurate, checked_at, retry_after)
  VALUES (?, ?, ?, 'us', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(book_id) DO UPDATE SET status = excluded.status, asin = excluded.asin, isbn = excluded.isbn,
    audible_runtime_min = excluded.audible_runtime_min, duration_diff_sec = excluded.duration_diff_sec,
    confidence = excluded.confidence, reason = excluded.reason, chapters = excluded.chapters,
    chapters_accurate = excluded.chapters_accurate, checked_at = excluded.checked_at, retry_after = excluded.retry_after
`);

const inflight = new Map<string, Promise<void>>();

export function enrichBook(bookId: string): Promise<void> {
  let p = inflight.get(bookId);
  if (!p) {
    p = doEnrich(bookId).finally(() => inflight.delete(bookId));
    inflight.set(bookId, p);
  }
  return p;
}

async function doEnrich(bookId: string) {
  const book = db.prepare('SELECT title, author, narrator, duration FROM books WHERE id = ?').get(bookId) as MatchInput | undefined;
  if (!book) return;
  const now = Date.now();
  try {
    const products = await searchAudible(book);
    const m = pickEdition(book, products);
    if (!m) {
      save.run(bookId, 'nomatch', null, null, null, null, null, `${products.length} candidates, none within runtime`, null, null, now, now + 30 * DAY);
      return;
    }
    const ch = await fetchChapters(m.product.asin);
    // Chapters must cover the file; otherwise they belong to another cut.
    let chapters = ch?.chapters ?? null;
    if (chapters && book.duration) {
      const last = chapters[chapters.length - 1]!.end;
      if (Math.abs(last - book.duration) > Math.max(120, book.duration * 0.02)) chapters = null;
      else chapters[chapters.length - 1]!.end = book.duration;
    }
    save.run(
      bookId,
      m.status,
      m.product.asin,
      m.product.isbn ?? null,
      m.product.runtime_length_min ?? null,
      m.diffSec,
      m.confidence,
      m.reason,
      chapters ? JSON.stringify(chapters) : null,
      ch?.accurate ? 1 : 0,
      now,
      m.status === 'probable' ? now + 60 * DAY : null,
    );
    storeAudibleRating(bookId, m.product);
  } catch (e) {
    log.warn(`book ${bookId} failed`, e);
    save.run(bookId, 'error', null, null, null, null, null, String(e).slice(0, 200), null, null, now, now + 2 * DAY);
  }
}

export function getEnrichment(bookId: string) {
  const r = db.prepare('SELECT * FROM enrichment WHERE book_id = ?').get(bookId) as
    | { status: string; asin: string | null; isbn: string | null; confidence: number | null; reason: string | null; chapters: string | null; chapters_accurate: number }
    | undefined;
  if (!r) return null;
  return {
    status: r.status,
    asin: r.asin,
    isbn: r.isbn,
    confidence: r.confidence,
    reason: r.reason,
    chapters: r.chapters ? (JSON.parse(r.chapters) as Chapter[]) : [],
    chaptersAccurate: !!r.chapters_accurate,
  };
}

export function bumpPriority(bookId: string, score: number) {
  db.prepare(
    `INSERT INTO priority (book_id, score, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(book_id) DO UPDATE SET score = max(score, excluded.score), updated_at = excluded.updated_at`,
  ).run(bookId, score, Date.now());
}

const priorityNext = db.prepare(
  `SELECT b.id FROM priority p JOIN books b ON b.id = p.book_id LEFT JOIN enrichment e ON e.book_id = b.id
   WHERE b.removed_at IS NULL AND b.format = 'audio' AND (e.book_id IS NULL OR (e.retry_after IS NOT NULL AND e.retry_after < ?))
   ORDER BY p.score DESC, p.updated_at DESC LIMIT 1`,
);
const waiting = scanQueue(
  db.prepare(
    `SELECT b.id, NULL first FROM books b LEFT JOIN enrichment e ON e.book_id = b.id
     WHERE b.rowid > ? AND b.rowid <= ? AND b.removed_at IS NULL AND b.format = 'audio' AND (e.book_id IS NULL OR (e.retry_after IS NOT NULL AND e.retry_after < ?))
     ORDER BY b.rowid DESC`,
  ),
);

const stillWaiting = db.prepare(
  `SELECT 1 FROM books b LEFT JOIN enrichment e ON e.book_id = b.id
   WHERE b.id = ? AND b.removed_at IS NULL AND b.format = 'audio' AND (e.book_id IS NULL OR (e.retry_after IS NOT NULL AND e.retry_after < ?))`,
);

async function nextBook(): Promise<string | null> {
  const now = Date.now();
  const p = priorityNext.get(now) as { id: string } | undefined;
  if (p) return p.id;
  // Queued a while ago: skip those looked up since.
  for (let id = await waiting.next(); id; id = await waiting.next()) if (stillWaiting.get(id, now)) return id;
  return null;
}

export function enrichStatus() {
  const rows = db.prepare('SELECT status, count(*) n FROM enrichment GROUP BY status').all() as { status: string; n: number }[];
  const withChapters = (db.prepare('SELECT count(*) n FROM enrichment WHERE chapters IS NOT NULL').get() as { n: number }).n;
  const withIsbn = (db.prepare('SELECT count(*) n FROM enrichment WHERE isbn IS NOT NULL').get() as { n: number }).n;
  return { byStatus: Object.fromEntries(rows.map((r) => [r.status, r.n])), withChapters, withIsbn };
}

export function startEnrichJob() {
  if (!config.jobs.enrich) return;
  (async () => {
    await sleep(30_000);
    for (;;) {
      const id = await nextBook();
      if (!id) {
        await sleep(10 * 60_000);
        continue;
      }
      await enrichBook(id);
    }
  })().catch((e) => log.error('enrich loop crashed', e));
}
