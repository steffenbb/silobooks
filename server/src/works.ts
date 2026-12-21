// Versions and series.
//
// A "work" is one book regardless of edition. Books with a numbered place in
// a series are grouped by series, number and first author, so different
// narrators, dramatised adaptations split into parts, and editions in other
// languages become versions of one book. Other books are grouped by the same
// title (and subtitle) by the same first author; there, part markers such as
// "(1 of 2)" are kept, because those are different books.

import { db, kvGet, kvSet, tx } from './db.ts';
import { logger } from './log.ts';

const log = logger('works');

const PART = /\b(\d+\s+of\s+\d+|part\s+\d+|book\s+\d+|vol(?:ume)?\.?\s*\d+|bind\s+\d+|del\s+\d+)\b/g;

export function norm(s: string | null | undefined): string {
  let t = (s ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
  const parts = t.match(PART)?.join(' ') ?? '';
  t = t
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/\b(unabridged|abridged|dramati[sz]ed( adaptation)?|full cast|a novel|uforkortet|forkortet|lydbog)\b/g, ' ');
  return `${t} ${parts}`.replace(/[^a-z0-9æøå]+/g, ' ').trim();
}

const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'to', 'og', 'i', 'af', 'en', 'et', 'den', 'det', 'de', 'der', 'til', 'paa', 'pa', 'på']);

/** The first two meaningful words of the main title: guards against books wrongly sharing a series number. */
function titleStem(title: string): string {
  return (title.split(':')[0] ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(PART, ' ')
    .replace(/\b(unabridged|abridged|dramati[sz]ed( adaptation)?|full cast( edition)?|uforkortet|forkortet)\b/g, ' ')
    .split(/[^a-z0-9æøå]+/)
    .filter((w) => w && !STOP.has(w))
    .slice(0, 2)
    .join(' ');
}

export const firstAuthor = (a: string | null | undefined) => norm((a ?? '').split(/,|&|;|\band\b|\bog\b/)[0]);

/**
 * Each author of a list, as a key that ignores case, accents, spacing and
 * punctuation ("J.K. Rowling" = "J. K. Rowling", "Jussi Adler-Olsen" =
 * "Jussi Adler Olsen", "Jo Nesbø" = "Jo Nesbo"), so audiobook and e-book credits meet.
 */
const keyMemo = new Map<string, string[]>();
export function authorKeys(a: string | null | undefined): string[] {
  if (!a) return [];
  const hit = keyMemo.get(a);
  if (hit) return hit;
  const keys = computeAuthorKeys(a);
  if (keyMemo.size > 50_000) keyMemo.clear();
  keyMemo.set(a, keys);
  return keys;
}

function computeAuthorKeys(a: string): string[] {
  const out = new Set<string>();
  // "Rowling, J.K." (surname first, as libraries write it) is also "J.K. Rowling"
  const flipped = /^\s*([^,&;]+),\s*([^,&;]+?)\s*$/.exec(a);
  if (flipped && flipped[2]!.split(/\s+/).length <= 3 && flipped[1]!.split(/\s+/).length <= 2) {
    const k = `${flipped[2]} ${flipped[1]}`.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/ø/g, 'o').replace(/æ/g, 'ae').replace(/[^a-z0-9]+/g, '');
    if (k.length > 1) out.add(k);
  }
  for (const part of a.split(/,|&|;|\band\b|\bog\b/)) {
    const k = part
      .replace(/\(.*?\)/g, ' ')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/ø/g, 'o')
      .replace(/æ/g, 'ae')
      .replace(/[^a-z0-9]+/g, '');
    if (k.length > 1) out.add(k);
  }
  return [...out];
}

/** Do two author lists share an author? */
export function sameAuthor(a: string | null | undefined, b: string | null | undefined): boolean {
  const ka = authorKeys(a);
  if (!ka.length) return false;
  const kb = new Set(authorKeys(b));
  return ka.some((k) => kb.has(k));
}

// Usable in SQL: author_match(b.author, ?) for author pages across formats.
db.function('author_match', { deterministic: true }, (a: unknown, b: unknown) => (sameAuthor(a as string | null, b as string | null) ? 1 : 0));

export interface SeriesRef {
  name: string;
  seq: number | null;
  label: string | null;
}

/** "Stormlight Archive #2.5, Cosmere #7" → [{name: 'Stormlight Archive', seq: 2.5}, …] */
export function parseSeries(series: string | null | undefined): SeriesRef[] {
  if (!series) return [];
  return series
    .split(/,\s+(?=[^,]*?#[\d.]+\s*$|[^,#]+$)/)
    .map((part) => {
      const m = /^(.*?)\s*#\s*([\d.]+)\s*$/.exec(part.trim());
      const name = (m ? m[1] : part).trim();
      const seq = m ? Number(m[2]) : null;
      return { name, seq: seq != null && Number.isFinite(seq) ? seq : null, label: m ? m[2]! : null };
    })
    .filter((s) => s.name);
}

export function workKey(b: { title: string; subtitle: string | null; author: string | null; series: string | null }): string | null {
  const s = parseSeries(b.series)[0];
  if (s && s.seq != null && norm(s.name)) return `s|${norm(s.name)}|${s.seq}|${firstAuthor(b.author)}|${titleStem(b.title)}`;
  const t = norm(b.title);
  if (t.length < 2) return null;
  return `${t}|${norm(b.subtitle)}|${firstAuthor(b.author)}`;
}

const setDerived = db.prepare('UPDATE books SET work_key = ?, series_name = ?, series_seq = ? WHERE id = ?');

export function updateDerived(b: { id: string; title: string; subtitle: string | null; author: string | null; series: string | null }) {
  const s = parseSeries(b.series)[0];
  setDerived.run(workKey(b), s?.name ?? null, s?.seq ?? null, b.id);
}

/** Bump when the grouping rules change, to regroup every book once. */
const RULES = '3';

/** Fill the columns for books stored before they existed, or under older rules. */
export function backfillWorks() {
  if (kvGet('works.rules') === RULES) return;
  const rows = db
    .prepare("SELECT id, title, subtitle, author, series FROM books WHERE format = 'audio'") // e-books are matched by the e-book sync
    .all() as { id: string; title: string; subtitle: string | null; author: string | null; series: string | null }[];
  const started = Date.now();
  for (let i = 0; i < rows.length; i += 5000) tx(() => rows.slice(i, i + 5000).forEach(updateDerived));
  kvSet('works.rules', RULES);
  log.info(`grouped ${rows.length} books into works and series in ${Date.now() - started} ms`);
}

// ---------------- queries ----------------

export interface Versioned {
  id: string;
  title?: string;
  author?: string | null;
  workKey?: string | null;
  rating?: { count: number; average: number | null } | null;
  format?: string | null;
}

/**
 * The key a card is grouped under. Books matched to the same Audible product
 * (same rating count and average) are one book even when their titles differ,
 * e.g. with and without a long subtitle.
 */
const groupKey = (c: Versioned) =>
  c.rating && c.rating.count >= 50 ? `r|${c.rating.count}|${c.rating.average}` : (c.workKey ?? null);

/**
 * The same book filed under different series by Silo ("Wizarding World #2",
 * "Harry Potter #2", none at all): one card in a list when the first author
 * and the title, without "Book 2" and edition notes, are the same. Short
 * titles are left alone, and "(1 of 2)" parts stay apart.
 */
export function titleGroup(c: Versioned): string | null {
  if (!c.title || /\b\d+\s+of\s+\d+\b/i.test(c.title)) return null;
  const t = norm(c.title.replace(/[,:]?\s*\b(book|bog|bind|vol(ume)?\.?)\s*\d+\s*$/i, '').replace(/\b(full[- ]cast|dramati[sz]ed)( edition| adaptation)?\b/gi, ' '));
  const a = firstAuthor(c.author);
  return t.split(' ').length >= 3 && a ? `t|${a}|${t}` : null;
}

/**
 * The same book filed as other works (an edition without its series, under another
 * series name): same first author and the same title once "Book 7" and edition notes
 * are set aside. Returns their ids, formats and work keys.
 */
const sameTitleStmt = db.prepare(
  `SELECT id, title, author, format, work_key FROM books
   WHERE removed_at IS NULL AND title COLLATE NOCASE >= ? AND title COLLATE NOCASE < ? AND work_key != ? LIMIT 200`,
);
export function sameBookElsewhere(c: Versioned, workKey: string): { id: string; format: string | null; work_key: string }[] {
  const group = titleGroup(c);
  if (!group || !c.title) return [];
  const prefix = c.title.split(/[,(:[]/)[0]!.trim();
  if (prefix.length < 6) return [];
  const titleOf = (g: string | null) => g?.slice(g.indexOf('|', 2) + 1) ?? null;
  const rows = sameTitleStmt.all(prefix, `${prefix}\uffff`, workKey) as { id: string; title: string; author: string | null; format: string | null; work_key: string }[];
  return rows.filter((r) => titleOf(titleGroup(r)) === titleOf(group) && sameAuthor(c.author, r.author));
}

const related = new Map<string, { at: number; n: number; f: Set<'audio' | 'ebook'> }>();
/** Forget cached version counts (after e-books were regrouped). */
export function resetRelated() {
  related.clear();
}
/** Versions and formats a work's card should show, counting editions filed as other works (cached a while). */
function relatedCount(c: Versioned, key: string) {
  const hit = related.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit;
  if (related.size > 20_000) related.clear();
  const rows = sameBookElsewhere(c, key);
  const v = { at: Date.now(), n: rows.length, f: new Set(rows.map((r) => (r.format === 'ebook' ? 'ebook' : 'audio')) as ('audio' | 'ebook')[]) };
  related.set(key, v);
  return v;
}

/** A dramatised edition split into parts ("(1 of 5)") is a poorer face for a work than the whole book. */
const isPart = (c: Versioned) => /\b\d+\s+of\s+\d+\b/i.test(c.title ?? '');
/** In an audiobook app, a work with a recording shows the recording; the e-book is one of its versions. */
const isEbook = (c: Versioned) => c.format === 'ebook';

const prefStmt = db.prepare('SELECT work_key, book_id FROM version_pref WHERE abs_user_id = ?');

export function preferences(userId: string): Map<string, string> {
  return new Map((prefStmt.all(userId) as { work_key: string; book_id: string }[]).map((r) => [r.work_key, r.book_id]));
}

export function setPreference(userId: string, key: string, bookId: string) {
  db.prepare(
    `INSERT INTO version_pref (abs_user_id, work_key, book_id, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(abs_user_id, work_key) DO UPDATE SET book_id = excluded.book_id, updated_at = excluded.updated_at`,
  ).run(userId, key, bookId, Date.now());
}

const countStmt = (n: number) =>
  db.prepare(
    `SELECT work_key, count(*) n, max(format = 'ebook') e, max(format = 'audio') a FROM books
     WHERE removed_at IS NULL AND work_key IN (${Array(n).fill('?').join(',')}) GROUP BY work_key`,
  );

/**
 * Show each work once in a result list: the user's preferred version where
 * it is in the list, otherwise the first one. Adds `versions` (how many
 * versions exist in the whole catalogue).
 */
export function collapseVersions<T extends Versioned>(cards: T[], userId?: string): (T & { versions: number; formats: ('audio' | 'ebook')[] })[] {
  const keys = [...new Set(cards.map((c) => c.workKey).filter((k): k is string => !!k))];
  const counts = new Map<string, number>();
  const formats = new Map<string, ('audio' | 'ebook')[]>();
  for (let i = 0; i < keys.length; i += 400) {
    const chunk = keys.slice(i, i + 400);
    for (const r of countStmt(chunk.length).all(...chunk) as { work_key: string; n: number; e: number; a: number }[]) {
      counts.set(r.work_key, r.n);
      formats.set(r.work_key, [...(r.a ? (['audio'] as const) : []), ...(r.e ? (['ebook'] as const) : [])]);
    }
  }
  const prefs = userId ? preferences(userId) : new Map<string, string>();
  const out: (T & { versions: number; formats: ('audio' | 'ebook')[] })[] = [];
  const at = new Map<string, number>();
  const byGroup = new Map<string, string>(); // rating group → first work key seen
  for (const c of cards) {
    const g = groupKey(c);
    let k = c.workKey ?? g;
    for (const alias of [g && g.startsWith('r|') ? g : null, titleGroup(c)]) {
      if (!alias) continue;
      const first = byGroup.get(alias);
      if (first) k = first;
      else if (k) byGroup.set(alias, k);
    }
    // Which formats the work comes in, so a card can say "audiobook and e-book".
    let fs: ('audio' | 'ebook')[] = (c.workKey && formats.get(c.workKey)) || [isEbook(c) ? 'ebook' : 'audio'];
    let n = (c.workKey && counts.get(c.workKey)) || 1;
    if (c.workKey) {
      const more = relatedCount(c, c.workKey);
      n += more.n;
      fs = (['audio', 'ebook'] as const).filter((f) => fs.includes(f) || more.f.has(f));
    }
    const card = { ...c, versions: n, formats: fs };
    if (!k) {
      out.push(card);
      continue;
    }
    const i = at.get(k);
    if (i == null) {
      at.set(k, out.length);
      out.push(card);
    } else if (prefs.get(k) === c.id) {
      out[i] = card; // the user's chosen version
    } else if (prefs.get(k) !== out[i]!.id && isPart(out[i]!) && !isPart(c)) {
      out[i] = card; // a whole book rather than one part of it
    } else if (prefs.get(k) !== out[i]!.id && isEbook(out[i]!) && !isEbook(c)) {
      out[i] = card; // the audiobook rather than the e-book
    }
  }
  return out;
}
