/**
 * What Lantern Track asks Lantern Books for, server to server, with the shared secret
 * (LANTERN_TRACK_BOOK_SECRET). Readers are named by their Silo username.
 *
 *   POST /api/integration/home-row   books for its "Lyt eller læs" row (and the digest)
 *   GET  /api/integration/year       a reader's year in books, for Wrapped
 *   GET  /api/integration/days       minutes listened and read per day, for stats
 *   GET  /api/integration/active     does this reader use Lantern Books?
 *   GET  /api/integration/follows    authors, series and narrators they follow here
 *   GET  /api/integration/works      every work, for matching films and series to books
 *   GET  /api/integration/health     jobs and sync, for its admin page
 */
import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { config } from './config.ts';
import { db } from './db.ts';
import { isMood, moodName, moodsOf } from './moods.ts';
import { follows, followedNew } from './social.ts';

const PUBLIC = config.bookPublicUrl;
const isEbookId = (id: string) => id.startsWith('eb-');

/** The reader with this Silo username (as they sign in here, or Silo's own login name). */
export function readerBySilo(name: string): string | null {
  const n = name.trim().toLowerCase();
  if (!n) return null;
  const r = db
    .prepare(
      `SELECT abs_user_id FROM known_readers WHERE lower(username) = ? OR lower(login_name) = ?
       UNION SELECT abs_user_id FROM sessions WHERE lower(username) = ? LIMIT 1`,
    )
    .get(n, n, n) as { abs_user_id: string } | undefined;
  return r?.abs_user_id ?? null;
}

function secretOk(header: string | undefined) {
  const want = config.lanternTrackSecret;
  const got = header?.startsWith('Bearer ') ? header.slice(7) : '';
  if (!want || !got) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------- works and cards ----------------

interface WorkRow {
  id: string;
  work_key: string | null;
  title: string;
  author: string | null;
  format: string;
  popularity: number | null;
}

const workOfBook = db.prepare('SELECT work_key FROM books WHERE id = ?');
/** The version to show for a work: its most popular audiobook, else its most popular e-book. */
const bestOfWork = db.prepare(
  `SELECT id, work_key, title, author, format, popularity FROM books WHERE work_key = ? AND removed_at IS NULL
   ORDER BY format = 'audio' DESC, popularity DESC LIMIT 1`,
);
const formatsOfWork = db.prepare('SELECT DISTINCT format FROM books WHERE work_key = ? AND removed_at IS NULL');

function workKeyOf(bookId: string): string {
  return (workOfBook.get(bookId) as { work_key: string | null } | undefined)?.work_key ?? bookId;
}

function card(bookId: string | null, workKey: string | null, extra: { reason: string; reason_kind: string; progress?: number | null }) {
  const b = (bookId ? (db.prepare('SELECT id, work_key, title, author, format, popularity FROM books WHERE id = ? AND removed_at IS NULL').get(bookId) as WorkRow | undefined) : undefined) ??
    (workKey ? (bestOfWork.get(workKey) as WorkRow | undefined) : undefined);
  if (!b) return null;
  const formats = b.work_key ? (formatsOfWork.all(b.work_key) as { format: string }[]).map((f) => f.format) : [b.format];
  const readNow = extra.reason_kind === 'progress' && isEbookId(b.id);
  return {
    id: b.id,
    work_key: b.work_key ?? b.id,
    title: b.title,
    author: b.author,
    cover: `${PUBLIC}/api/cover/${encodeURIComponent(b.id)}?w=400`,
    formats: formats.sort(),
    reason: extra.reason,
    reason_kind: extra.reason_kind,
    url: `${PUBLIC}/${readNow ? 'read' : 'book'}/${encodeURIComponent(b.id)}`,
    progress: extra.progress ?? null,
  };
}

/** Works the reader started or finished here (by book in th_sync, so every format counts). */
function touchedWorks(userId: string | null) {
  if (!userId) return new Set<string>();
  const rows = db.prepare('SELECT book_id FROM th_sync WHERE abs_user_id = ? AND (progress > 0.01 OR finished = 1)').all(userId) as { book_id: string }[];
  return new Set(rows.map((r) => workKeyOf(r.book_id)));
}

// ---------------- home row ----------------

type Lang = 'da' | 'en';
const T = {
  progress: { da: 'I gang: {pct}', en: 'In progress: {pct}' },
  adaptation: { da: 'Bogen bag {title}', en: 'The book behind {title}' },
  follow: { da: 'Ny fra {name}', en: 'New from {name}' },
  taste: { da: 'Din smag: {tags}', en: 'Your taste: {tags}' },
  popular: { da: 'Populært på serveren', en: 'Popular on the server' },
};
const say = (k: keyof typeof T, lang: Lang, v: Record<string, string> = {}) => T[k][lang].replace(/\{(\w+)\}/g, (_, n: string) => v[n] ?? '');

export interface HomeRowInput {
  silo_username: string;
  tags?: { key: string; weight: number }[];
  liked?: { title: string; year?: number | null; tmdb_id?: number | null; kind?: string | null }[];
}

export function homeRow(input: HomeRowInput, lang: Lang = 'da', limit = 12) {
  const userId = readerBySilo(input.silo_username);
  const touched = touchedWorks(userId);
  const used = new Set<string>();
  const out: NonNullable<ReturnType<typeof card>>[] = [];
  const add = (c: ReturnType<typeof card>) => {
    if (!c || used.has(c.work_key) || out.length >= limit) return false;
    used.add(c.work_key);
    out.push(c);
    return true;
  };

  // 1. What they are in the middle of here (at most two).
  if (userId) {
    const rows = db
      .prepare(
        `SELECT book_id, progress FROM th_sync WHERE abs_user_id = ? AND finished = 0 AND progress BETWEEN 0.01 AND 0.97 AND updated_at > ?
         ORDER BY updated_at DESC LIMIT 6`,
      )
      .all(userId, Date.now() - 45 * 86400_000) as { book_id: string; progress: number }[];
    let n = 0;
    for (const r of rows) if (n < 2 && add(card(r.book_id, null, { reason: say('progress', lang, { pct: `${Math.round(r.progress * 100)} %` }), reason_kind: 'progress', progress: r.progress }))) n++;
  }

  // 2. Books behind the films and series they liked (Lantern Track's matches).
  let n = 0;
  for (const l of input.liked ?? []) {
    if (n >= 3 || !l.tmdb_id) continue;
    const a = db
      .prepare("SELECT work_key FROM adaptations WHERE tmdb_id = ? AND (? IS NULL OR kind = ?) AND confidence >= 0.8 ORDER BY confidence DESC LIMIT 1")
      .get(l.tmdb_id, l.kind ?? null, l.kind ?? null) as { work_key: string } | undefined;
    if (a && !touched.has(a.work_key) && add(card(null, a.work_key, { reason: say('adaptation', lang, { title: l.title }), reason_kind: 'adaptation' }))) n++;
  }

  // 3. New from people they follow here.
  if (userId) {
    n = 0;
    for (const b of followedNew(userId, 10)) {
      if (n >= 2) break;
      if (!touched.has(workKeyOf(b.id)) && add(card(b.id, null, { reason: say('follow', lang, { name: b.because.name }), reason_kind: 'follow' }))) n++;
    }
  }

  // 4. Their taste in moods.
  const tags = (input.tags ?? []).filter((t) => isMood(t.key) && t.weight > 0).sort((a, b) => b.weight - a.weight).slice(0, 8);
  if (tags.length && out.length < limit) {
    const score = new Map<string, { s: number; why: Map<string, number> }>();
    const q = db.prepare(
      `SELECT t.work_key, max(t.weight) w, max(b.popularity) pop FROM work_tags t JOIN books b ON b.work_key = t.work_key AND b.removed_at IS NULL
       WHERE t.tag = ? AND t.weight >= 0.5 GROUP BY t.work_key ORDER BY pop DESC LIMIT 250`,
    );
    for (const t of tags) {
      for (const r of q.all(t.key) as { work_key: string; w: number; pop: number | null }[]) {
        if (touched.has(r.work_key) || used.has(r.work_key)) continue;
        const e = score.get(r.work_key) ?? { s: 0, why: new Map() };
        const part = t.weight * r.w;
        e.s += part * Math.log10(10 + (r.pop ?? 0));
        e.why.set(t.key, part);
        score.set(r.work_key, e);
      }
    }
    const ranked = [...score].sort((a, b) => b[1].s - a[1].s);
    for (const [wk, e] of ranked) {
      if (out.length >= limit - 1) break; // leave room for one popular pick
      const why = [...e.why].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([k]) => moodName(k, lang).toLowerCase());
      add(card(null, wk, { reason: say('taste', lang, { tags: why.join(', ') }), reason_kind: 'taste' }));
    }
  }

  // 5. Popular books to fill the row (for readers we know nothing about yet).
  if (out.length < limit) {
    const pop = db
      .prepare("SELECT work_key FROM books WHERE removed_at IS NULL AND format = 'audio' AND work_key IS NOT NULL ORDER BY popularity DESC LIMIT 80")
      .all() as { work_key: string }[];
    for (const p of pop) {
      if (out.length >= limit) break;
      if (!touched.has(p.work_key)) add(card(null, p.work_key, { reason: say('popular', lang), reason_kind: 'popular' }));
    }
  }
  return { items: out, known_reader: !!userId };
}

// ---------------- year and days ----------------

function finishedIn(userId: string, from: number, to: number) {
  return db
    .prepare('SELECT book_id, updated_at FROM th_sync WHERE abs_user_id = ? AND finished = 1 AND updated_at >= ? AND updated_at < ? ORDER BY updated_at')
    .all(userId, from, to) as { book_id: string; updated_at: number }[];
}

function minutes(userId: string, from: string, to: string) {
  const rows = db.prepare('SELECT day, kind, seconds FROM activity_days WHERE abs_user_id = ? AND day >= ? AND day <= ?').all(userId, from, to) as { day: string; kind: string; seconds: number }[];
  const days: Record<string, { listen: number; read: number }> = {};
  for (const r of rows) {
    const d = (days[r.day] ??= { listen: 0, read: 0 });
    if (r.kind === 'read') d.read += r.seconds / 60;
    else d.listen += r.seconds / 60; // Silo's own listening ("listen") and the free books ("free")
  }
  for (const d of Object.values(days)) {
    d.listen = Math.round(d.listen);
    d.read = Math.round(d.read);
  }
  return days;
}

export function yearOf(userId: string, year: number) {
  const from = new Date(year, 0, 1).getTime();
  const to = new Date(year + 1, 0, 1).getTime();
  const fin = finishedIn(userId, from, to);
  const seen = new Set<string>();
  const books: { id: string; work_key: string; title: string; author: string | null; cover: string; finished_at: number }[] = [];
  for (const f of fin) {
    const wk = workKeyOf(f.book_id);
    if (seen.has(wk)) continue;
    seen.add(wk);
    const b = db.prepare('SELECT id, title, author FROM books WHERE id = ?').get(f.book_id) as { id: string; title: string; author: string | null } | undefined;
    const free = b ? null : (db.prepare('SELECT id, title, author FROM free_books WHERE id = ?').get(f.book_id) as { id: string; title: string; author: string | null } | undefined);
    const x = b ?? free;
    if (x) books.push({ id: x.id, work_key: wk, title: x.title, author: x.author, cover: `${PUBLIC}/api/${b ? 'cover' : 'free/cover'}/${encodeURIComponent(x.id)}`, finished_at: f.updated_at });
  }
  const authors = new Map<string, number>();
  for (const b of books) if (b.author) for (const a of b.author.split(/,\s*|\s+&\s+/)) authors.set(a, (authors.get(a) ?? 0) + 1);
  const tagCount = new Map<string, number>();
  for (const list of moodsOf(books.map((b) => b.work_key)).values()) for (const t of list.slice(0, 4)) tagCount.set(t.tag, (tagCount.get(t.tag) ?? 0) + 1);
  const pairs = books.length
    ? (db
        .prepare(`SELECT work_key, tmdb_id, kind, title FROM adaptations WHERE confidence >= 0.8 AND work_key IN (${books.map(() => '?').join(',')})`)
        .all(...books.map((b) => b.work_key)) as { work_key: string; tmdb_id: number; kind: string; title: string }[])
    : [];
  const days = minutes(userId, `${year}-01-01`, `${year}-12-31`);
  const top = (m: Map<string, number>, n: number) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n);
  return {
    books_finished: books.length,
    minutes_listened: Object.values(days).reduce((s, d) => s + d.listen, 0),
    minutes_read: Object.values(days).reduce((s, d) => s + d.read, 0),
    pages: null,
    top_authors: top(authors, 5).map(([name, n]) => ({ name, n })),
    top_tags: top(tagCount, 5).map(([key, n]) => ({ key, n })),
    books: books.map(({ work_key: _w, ...b }) => b),
    book_screen: pairs.map((p) => ({ book_id: books.find((b) => b.work_key === p.work_key)!.id, title: p.title, tmdb_id: p.tmdb_id, kind: p.kind })),
  };
}

// ---------------- routes ----------------

export const integration = new Hono();

integration.use('*', async (c, next) => {
  if (!secretOk(c.req.header('authorization'))) return c.json({ error: 'unauthorized' }, 401);
  await next();
});

const day = (s: string | undefined) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);

integration.post('/home-row', async (c) => {
  const body = await c.req.json<HomeRowInput>().catch(() => null);
  if (!body?.silo_username) return c.json({ error: 'silo_username missing' }, 400);
  const lang: Lang = c.req.query('lang') === 'en' ? 'en' : 'da';
  return c.json(homeRow(body, lang, Math.min(Number(c.req.query('limit')) || 12, 24)));
});

integration.get('/year', (c) => {
  const userId = readerBySilo(c.req.query('user') ?? '');
  const year = Number(c.req.query('year')) || new Date().getFullYear();
  if (!userId) return c.json({ error: 'unknown reader' }, 404);
  return c.json(yearOf(userId, year));
});

integration.get('/days', (c) => {
  const userId = readerBySilo(c.req.query('user') ?? '');
  if (!userId) return c.json({ error: 'unknown reader' }, 404);
  const to = day(c.req.query('to')) ?? new Date().toISOString().slice(0, 10);
  const from = day(c.req.query('from')) ?? `${to.slice(0, 4)}-01-01`;
  return c.json({ days: minutes(userId, from, to) });
});

integration.get('/active', (c) => {
  const userId = readerBySilo(c.req.query('user') ?? '');
  if (!userId) return c.json({ active: false, follows: 0, last_seen: null });
  const seen = db.prepare('SELECT max(last_seen_at) s FROM sessions WHERE abs_user_id = ?').get(userId) as { s: number | null };
  const known = db.prepare('SELECT seen_at FROM known_readers WHERE abs_user_id = ?').get(userId) as { seen_at: number } | undefined;
  const lastSeen = Math.max(seen.s ?? 0, known?.seen_at ?? 0) || null;
  return c.json({ active: !!lastSeen && Date.now() - lastSeen < 90 * 86400_000, follows: follows(userId).length, last_seen: lastSeen });
});

integration.get('/follows', (c) => {
  const userId = readerBySilo(c.req.query('user') ?? '');
  if (!userId) return c.json({ follows: [] });
  return c.json({
    follows: follows(userId).map((f) => ({
      kind: f.kind,
      name: f.name,
      url: `${PUBLIC}/discover?${f.kind === 'series' ? `series=${encodeURIComponent(f.name)}&sort=series` : `${f.kind}=${encodeURIComponent(f.name)}`}`,
    })),
  });
});

/**
 * Every work once (its most popular version speaks for it), in work-key order, a page at a time.
 * Three range queries a page (not three per work): the whole catalogue is paged through nightly.
 */
const worksEnd = db.prepare('SELECT max(work_key) k FROM (SELECT DISTINCT work_key FROM books WHERE work_key > ? ORDER BY work_key LIMIT ?)');
const worksRows = db.prepare(
  `SELECT work_key, id, title, author, published_year, series_name, format, popularity FROM books
   WHERE work_key > ? AND work_key <= ? AND removed_at IS NULL ORDER BY work_key`,
);
const worksIsbns = db.prepare(
  `SELECT b.work_key, e.isbn FROM books b JOIN enrichment e ON e.book_id = b.id
   WHERE b.work_key > ? AND b.work_key <= ? AND e.isbn IS NOT NULL`,
);
integration.get('/works', (c) => {
  const after = c.req.query('after') ?? '';
  const limit = Math.max(1, Math.min(Math.trunc(Number(c.req.query('limit'))) || 2000, 2000));
  const end = (worksEnd.get(after, limit) as { k: string | null }).k;
  if (!end) return c.json({ works: [], next: null });
  type R = { work_key: string; id: string; title: string; author: string | null; published_year: string | null; series_name: string | null; format: string; popularity: number | null };
  const byWork = new Map<string, { best: R; formats: Set<string>; isbns: Set<string> }>();
  for (const r of worksRows.all(after, end) as R[]) {
    const w = byWork.get(r.work_key);
    if (!w) {
      byWork.set(r.work_key, { best: r, formats: new Set([r.format]), isbns: new Set() });
      continue;
    }
    w.formats.add(r.format);
    const better = (r.format === 'audio') !== (w.best.format === 'audio') ? r.format === 'audio' : (r.popularity ?? 0) > (w.best.popularity ?? 0);
    if (better) w.best = r;
  }
  for (const r of worksIsbns.all(after, end) as { work_key: string; isbn: string }[]) byWork.get(r.work_key)?.isbns.add(r.isbn);
  const works = [...byWork].map(([work_key, w]) => ({
    work_key,
    title: w.best.title,
    author: w.best.author,
    year: w.best.published_year ? Number(w.best.published_year.slice(0, 4)) || null : null,
    isbns: [...w.isbns],
    series: w.best.series_name,
    formats: [...w.formats].sort(),
    url: `${PUBLIC}/book/${encodeURIComponent(w.best.id)}`,
  }));
  return c.json({ works, next: end });
});

let healthOf: () => unknown = () => ({});
/** index.ts hands over its job statuses (they live there, and importing them here would loop). */
export function setHealth(f: () => unknown) {
  healthOf = f;
}
integration.get('/health', (c) => c.json({ ok: true, ...(healthOf() as object) }));
