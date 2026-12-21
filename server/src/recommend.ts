/**
 * Recommendations from what a reader finished or is in the middle of: books by the
 * same authors and narrators, and popular, well-rated books in the genres they
 * like, never one they already have, and a series from its start (or the next one).
 */
import { db } from './db.ts';
import { authorKeys } from './works.ts';
import { LIST_COLS, LIST_FROM, toCard, type BookRow } from './catalog.ts';
import { collapseVersions } from './works.ts';

type Seed = { id: string; title: string; author: string | null; narrator: string | null; genres: string | null; work_key: string | null; series_name: string | null; series_seq: number | null; language: string | null };

const byTag = db.prepare('SELECT book FROM book_tags WHERE kind = ? AND value = ? LIMIT 400');
const genreTop = db.prepare(
  `SELECT t.book FROM book_tags t JOIN books b ON b.rowid = t.book
   WHERE t.kind = 'g' AND t.value = ? AND b.removed_at IS NULL ORDER BY b.popularity DESC LIMIT 300`,
);

function genresOf(g: string | null): string[] {
  try {
    const v = JSON.parse(g || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function seedsOf(ids: string[]): Seed[] {
  const want = ids.filter((x) => /^[\w-]+$/.test(x)).slice(0, 60);
  if (!want.length) return [];
  return db
    .prepare(`SELECT id, title, author, narrator, genres, work_key, series_name, series_seq, language FROM books WHERE id IN (${want.map(() => '?').join(',')})`)
    .all(...want) as Seed[];
}

function score(seeds: Seed[], have: Set<string>, limit: number, userId?: string) {
  const points = new Map<number, number>();
  const add = (rowid: number, p: number) => points.set(rowid, (points.get(rowid) ?? 0) + p);
  const genreWeight = new Map<string, number>();
  for (const s of seeds) {
    for (const a of authorKeys(s.author)) for (const r of byTag.all('a', a) as { book: number }[]) add(r.book, 3);
    for (const n of authorKeys(s.narrator).slice(0, 2)) for (const r of byTag.all('n', n) as { book: number }[]) add(r.book, 0.8);
    for (const g of genresOf(s.genres)) genreWeight.set(g, (genreWeight.get(g) ?? 0) + 1);
  }
  const topGenres = [...genreWeight.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
  const gMax = topGenres[0]?.[1] ?? 1;
  for (const [g, w] of topGenres) for (const r of genreTop.all(g) as { book: number }[]) add(r.book, 0.9 * (w / gMax));
  if (!points.size) return [];

  // Where the reader is in each series: only the next book of a series they read, the first of one they did not.
  const seriesAt = new Map<string, number>();
  for (const s of seeds) if (s.series_name && s.series_seq != null) seriesAt.set(s.series_name, Math.max(seriesAt.get(s.series_name) ?? 0, s.series_seq));

  const ids = [...points.entries()].sort((a, b) => b[1] - a[1]).slice(0, 500).map(([r]) => r);
  const rows = db.prepare(`SELECT ${LIST_COLS}, b.rowid AS rid FROM ${LIST_FROM} WHERE b.rowid IN (${ids.map(() => '?').join(',')}) AND b.removed_at IS NULL`).all(...ids) as unknown as (BookRow & { rid: number })[];
  // Only in the languages the reader reads (no language on a seed: no limit).
  const langs = new Set(seeds.map((s) => s.language?.toLowerCase()).filter((l): l is string => !!l));
  const ranked = rows
    .filter((r) => {
      if (langs.size && r.language && !langs.has(r.language.toLowerCase())) return false;
      if (have.has(r.id) || (r.work_key && have.has(r.work_key))) return false;
      if (r.series_name && r.series_seq != null) {
        const at = seriesAt.get(r.series_name);
        if (at != null) return r.series_seq > at && r.series_seq <= at + 1;
        return r.series_seq <= 1;
      }
      return true;
    })
    .map((r) => {
      const rating = r.audible_ratings && r.audible_ratings >= 30 && r.audible_avg ? (r.audible_avg - 4.2) * 2 : 0;
      return { r, s: (points.get(r.rid) ?? 0) + Math.log1p(Math.max(0, r.popularity ?? 0)) * 0.35 + rating };
    })
    .sort((a, b) => b.s - a.s)
    .map((x) => toCard(x.r));
  return collapseVersions(ranked, userId).slice(0, limit);
}

/**
 * Two shelves: "because you finished <latest>" and "for you" from everything.
 * `finished` newest first; `reading` is what is in progress (not suggested again).
 */
export function recommend(opts: { finished: string[]; reading: string[]; userId?: string; exclude?: { id: string; workKey?: string | null }[] }) {
  const seeds = seedsOf([...opts.finished, ...opts.reading]);
  if (!seeds.length) return { because: null, forYou: [] };
  const have = new Set<string>();
  // Read before, elsewhere (TrackHyggeren): not suggested again.
  for (const e of opts.exclude ?? []) {
    have.add(e.id);
    if (e.workKey) have.add(e.workKey);
  }
  for (const s of seeds) {
    have.add(s.id);
    if (s.work_key) have.add(s.work_key);
  }
  const latest = seeds.find((s) => s.id === opts.finished[0]) ?? null;
  const because = latest ? { book: { id: latest.id, title: latest.title }, results: score([latest], have, 16, opts.userId) } : null;
  const shown = new Set((because?.results ?? []).map((c) => c.workKey ?? c.id));
  const forYou = score(seeds, have, 40, opts.userId).filter((c) => !shown.has(c.workKey ?? c.id)).slice(0, 20);
  return { because: because && because.results.length >= 3 ? because : null, forYou };
}
