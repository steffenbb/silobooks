/**
 * "Danske lydbøger": free, legal Danish audiobooks.
 *  - LibriVox (public domain recordings, audio on archive.org)
 *  - lydbog.com (Kristoffer Hunsdahl, CC BY-SA 4.0)
 * Refreshed weekly. Audio streams directly from the source; offline downloads go
 * through /api/free/audio, which only proxies these two hosts.
 */
import { config } from './config.ts';
import { db, kvGet, kvSet, tx } from './db.ts';
import { logger } from './log.ts';
import { Pacer, sleep } from './util.ts';

const log = logger('free');
const pacer = new Pacer(700);

export interface FreeTrack {
  title: string;
  url: string;
  duration: number | null;
}

export interface FreeBook {
  id: string;
  source: 'librivox' | 'lydbog';
  title: string;
  author: string | null;
  reader: string | null;
  description: string | null;
  coverUrl: string | null;
  pageUrl: string;
  license: string;
  tracks: FreeTrack[];
}

export const AUDIO_HOSTS = /(^|\.)(archive\.org|lydbog\.com|librivox\.org)$/i;

async function text(url: string): Promise<string | null> {
  // A stalled connection must never hang the crawl: time out and retry.
  let res: Response | null = null;
  let buf: Uint8Array | null = null;
  for (let attempt = 0; attempt < 3 && !buf; attempt++) {
    if (attempt) await sleep(5000 * attempt);
    res = await pacer
      .run(() => fetch(url, { headers: { 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(90_000) }))
      .catch(() => null);
    if (!res?.ok) {
      if (res && res.status < 500 && res.status !== 429) return null;
      continue;
    }
    buf = await res.arrayBuffer().then((b) => new Uint8Array(b), () => null);
  }
  if (!res || !buf) return null;
  const ct = res.headers.get('content-type') ?? '';
  const head = new TextDecoder('latin1').decode(buf.slice(0, 2048));
  const cs = /charset=([\w-]+)/i.exec(ct)?.[1] ?? /charset=["']?([\w-]+)/i.exec(head)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(cs.toLowerCase() === 'iso-8859-1' ? 'windows-1252' : cs).decode(buf);
  } catch {
    return new TextDecoder('windows-1252').decode(buf);
  }
}

const strip = (h: string) =>
  h
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&([a-z]+);/gi, (m, n) => ({ aelig: 'æ', oslash: 'ø', aring: 'å', AElig: 'Æ', Oslash: 'Ø', Aring: 'Å', eacute: 'é', uuml: 'ü', ouml: 'ö', auml: 'ä', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…' } as Record<string, string>)[n] ?? m)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();

/** Estimate an MP3's duration from its first frame header and file size (CBR assumption). */
export async function mp3Duration(url: string): Promise<number | null> {
  try {
    const res = await pacer.run(() => fetch(url, { headers: { Range: 'bytes=0-16383', 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(30_000) }));
    if (!res.ok) return null;
    const total = Number(/\/(\d+)$/.exec(res.headers.get('content-range') ?? '')?.[1] ?? res.headers.get('content-length'));
    const b = new Uint8Array(await res.arrayBuffer());
    let i = 0;
    if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) i = 10 + ((b[6]! << 21) | (b[7]! << 14) | (b[8]! << 7) | b[9]!);
    const BR = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
    const BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
    for (; i < b.length - 4; i++) {
      if (b[i] === 0xff && (b[i + 1]! & 0xe0) === 0xe0) {
        const mpeg1 = (b[i + 1]! & 0x18) === 0x18;
        const kbps = (mpeg1 ? BR : BR2)[(b[i + 2]! >> 4) & 0x0f];
        if (kbps && total) return Math.round(((total - i) * 8) / (kbps * 1000));
        return null;
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

// ---------------- LibriVox ----------------

interface LvBook {
  id: string;
  title: string;
  description: string;
  language: string;
  url_librivox: string;
  url_zip_file?: string;
  totaltimesecs?: number;
  coverart_jpg?: string;
  coverart_thumbnail?: string;
  authors?: { first_name: string; last_name: string }[];
  sections?: { title: string; listen_url: string; playtime: string; language?: string; readers?: { display_name: string }[] }[];
}

const LV_CHECKPOINT = 'free.librivoxCheckpoint';

async function crawlLibrivox(): Promise<FreeBook[]> {
  // Resume after a restart (deploys) instead of rescanning ~20,000 books.
  const cp = JSON.parse(kvGet(LV_CHECKPOINT) || 'null') as { at: number; offset: number; books: FreeBook[] } | null;
  const fresh = cp && Date.now() - cp.at < 2 * 86400_000;
  const books: FreeBook[] = fresh ? cp.books : [];
  if (fresh) log.info(`LibriVox: resuming at ${cp.offset} (${books.length} Danish found so far)`);
  for (let offset = fresh ? cp.offset : 0; ; offset += 500) {
    const body = await text(`https://librivox.org/api/feed/audiobooks?format=json&extended=1&coverart=1&limit=500&offset=${offset}`);
    if (!body) {
      log.warn(`LibriVox page at offset ${offset} failed; keeping ${books.length} found so far`);
      break;
    }
    let data: { books?: LvBook[] };
    try {
      data = JSON.parse(body);
    } catch {
      break;
    }
    const page = data.books ?? [];
    for (const b of page) {
      const all = b.sections ?? [];
      const danishSections = all.filter((s) => (s.language ?? b.language) === 'Danish' && s.listen_url);
      if (!danishSections.length) continue;
      const whole = b.language === 'Danish';
      const readers = [...new Set(danishSections.flatMap((s) => s.readers?.map((r) => r.display_name) ?? []))];
      books.push({
        id: `librivox:${b.id}`,
        source: 'librivox',
        title: whole ? b.title : `${b.title} (danske afsnit)`,
        author: b.authors?.map((a) => `${a.first_name} ${a.last_name}`.trim()).join(', ') || null,
        reader: readers.slice(0, 4).join(', ') || null,
        description: strip(b.description ?? '') || null,
        coverUrl: b.coverart_jpg || b.coverart_thumbnail || null,
        pageUrl: b.url_librivox,
        license: 'Public domain (LibriVox)',
        tracks: danishSections.map((s) => ({ title: s.title, url: s.listen_url.replace(/^http:/, 'https:'), duration: Number(s.playtime) || null })),
      });
    }
    log.info(`LibriVox: ${offset + page.length} books scanned, ${books.length} with Danish audio`);
    if (page.length < 500) break;
    kvSet(LV_CHECKPOINT, JSON.stringify({ at: Date.now(), offset: offset + 500, books }));
    await sleep(1500);
  }
  return books;
}

// ---------------- lydbog.com ----------------

const LYD = 'https://lydbog.com/';
const SKIP_IMG = /(lydbog_com-sign|Biblooghent|layingbooks|knap|laes%20mere|papirbaggrund|qr_code|zipknap)/i;

function prettyFile(f: string): string {
  return decodeURIComponent(f.split('/').pop()!.replace(/\.mp3$/i, ''))
    .replace(/[-_]+/g, ' ')
    .replace(/\b56\b/, '')
    .replace(/([a-zæøå])([A-ZÆØÅ])/g, '$1 $2')
    .replace(/^\d+\s*/, (m) => m)
    .trim();
}

async function parseLydbogPage(url: string, html: string): Promise<FreeBook | null> {
  const links = [...html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
  const tracks: FreeTrack[] = [];
  const seen = new Set<string>();
  for (const [, href, inner] of links) {
    if (!/\.mp3$/i.test(href!)) continue;
    const abs = new URL(href!, url).toString();
    if (seen.has(abs)) continue;
    seen.add(abs);
    const t = strip(inner!) || /title="([^"]+)"/i.exec(inner!)?.[1] || /alt="([^"]+)"/i.exec(inner!)?.[1] || prettyFile(href!);
    tracks.push({ title: t.length > 2 ? t : prettyFile(href!), url: abs, duration: null });
  }
  if (!tracks.length) return null;
  // Chapter-titled links ("Kapitel 1") on multi-work pages get the file name for context.
  for (const t of tracks) if (/^kapitel \d+$/i.test(t.title)) t.title = `${prettyFile(t.url).replace(/kap(itel)?\s*0*(\d+)$/i, '')} – ${t.title}`.trim();
  const title = strip(/<title>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').replace(/^lydb(ø|o)ger?\s*(efter|af|fra)\s*/i, '') || prettyFile(url);
  const imgs = [...html.matchAll(/<img\b[^>]*src="([^"]+)"/gi)].map((m) => m[1]!).filter((s) => !SKIP_IMG.test(s) && !/-knap\.|knap\//i.test(s));
  const cover = imgs.find((s) => /site|cover|forside/i.test(s)) ?? imgs[0];
  const bodyText = strip(html.replace(/<a\b[\s\S]*?<\/a>/gi, ' '));
  const description = bodyText.replace(title, '').trim().slice(0, 4000) || null;
  const [author] = title.split(/\s+-\s+/);
  return {
    id: `lydbog:${new URL(url).pathname.replace(/^\/+|\.html?$/g, '').replace(/^Lydbogsbiblioteket\//, '')}`,
    source: 'lydbog',
    title,
    author: title.includes(' - ') ? author!.trim() : null,
    reader: null,
    description,
    coverUrl: cover ? new URL(cover, url).toString() : null,
    pageUrl: url,
    license: 'CC BY-SA 4.0 · lydbog.com',
    tracks,
  };
}

async function crawlLydbog(): Promise<FreeBook[]> {
  const queue = [`${LYD}index.htm`, `${LYD}romanbiblioteket.html`];
  const visited = new Set<string>();
  const books = new Map<string, FreeBook>();
  while (queue.length && visited.size < 400) {
    const url = queue.shift()!;
    if (visited.has(url)) continue;
    visited.add(url);
    const html = await text(url);
    if (!html) continue;
    const book = url.endsWith('index.htm') || url.endsWith('romanbiblioteket.html') ? null : await parseLydbogPage(url, html);
    if (book) books.set(book.id, book);
    for (const [, href] of html.matchAll(/href="([^"#]+\.html?)"/gi)) {
      let next: URL;
      try {
        next = new URL(href!, url);
      } catch {
        continue;
      }
      if (next.hostname !== 'lydbog.com' || /kontakt|english|index/i.test(next.pathname)) continue;
      if (!visited.has(next.toString())) queue.push(next.toString());
    }
  }
  const list = [...books.values()];
  log.info(`lydbog.com: ${visited.size} pages read, ${list.length} books; measuring ${list.reduce((n, b) => n + b.tracks.length, 0)} tracks`);
  for (const b of list) for (const t of b.tracks) t.duration = await mp3Duration(t.url);
  return list;
}

// ---------------- store / query ----------------

function store(books: FreeBook[], source: string) {
  const now = Date.now();
  tx(() => {
    const up = db.prepare(`
      INSERT INTO free_books (id, source, title, author, reader, description, cover_url, page_url, license, duration, tracks, updated_at, removed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, author = excluded.author, reader = excluded.reader,
        description = excluded.description, cover_url = excluded.cover_url, page_url = excluded.page_url,
        license = excluded.license, duration = excluded.duration, tracks = excluded.tracks,
        updated_at = excluded.updated_at, removed_at = NULL`);
    for (const b of books) {
      const dur = b.tracks.reduce((s, t) => s + (t.duration ?? 0), 0) || null;
      up.run(b.id, b.source, b.title, b.author, b.reader, b.description, b.coverUrl, b.pageUrl, b.license, dur, JSON.stringify(b.tracks), now);
    }
    if (books.length) db.prepare('UPDATE free_books SET removed_at = ? WHERE source = ? AND updated_at < ? AND removed_at IS NULL').run(now, source, now);
  });
}

export async function refreshFreeShelf() {
  const lv = await crawlLibrivox().catch((e) => (log.warn('librivox failed', e), []));
  store(lv, 'librivox');
  kvSet(LV_CHECKPOINT, '');
  const lb = await crawlLydbog().catch((e) => (log.warn('lydbog failed', e), []));
  store(lb, 'lydbog');
  kvSet('free.lastRefresh', JSON.stringify({ at: Date.now(), librivox: lv.length, lydbog: lb.length }));
  log.info(`free shelf: ${lv.length} LibriVox, ${lb.length} lydbog.com`);
}

interface FreeRow {
  id: string;
  source: string;
  title: string;
  author: string | null;
  reader: string | null;
  description: string | null;
  cover_url: string | null;
  page_url: string;
  license: string;
  duration: number | null;
  tracks: string;
}

interface MetaRow {
  year: number | null;
  meta_cover: string | null;
  subjects: string | null;
  author_bio: string | null;
  author_url: string | null;
  published: number | null;
}

/** Our own address for a free book's cover (resized and kept on disk), or null when there is none. */
export const freeCoverPath = (id: string) => `/api/free/cover/${encodeURIComponent(id)}`;

const toFree = (r: FreeRow & Partial<MetaRow>, full = false) => {
  const parsedTracks = JSON.parse(r.tracks) as FreeTrack[];
  return {
    id: r.id,
    source: r.source,
    title: r.title,
    author: r.author,
    reader: r.reader,
    description: full ? r.description : (r.description?.slice(0, 280) ?? null),
    coverUrl: r.cover_url || r.meta_cover ? freeCoverPath(r.id) : null,
    pageUrl: r.page_url,
    license: r.license,
    duration: r.duration,
    year: r.published ?? r.year ?? null,
    subjects: r.subjects ? (JSON.parse(r.subjects) as string[]) : [],
    authorBio: full ? (r.author_bio ?? null) : undefined,
    authorUrl: full ? (r.author_url ?? null) : undefined,
    tracks: full ? parsedTracks : undefined,
    trackCount: parsedTracks.length,
  };
};

const WITH_META = `SELECT f.*, m.year, m.cover_url meta_cover, m.subjects, m.author_bio, m.author_url, w.published
  FROM free_books f LEFT JOIN free_meta m ON m.book_id = f.id
  LEFT JOIN tts_works w ON f.source = 'ai' AND w.id = substr(f.id, 4)`;

export function listFree() {
  const rows = db.prepare(`${WITH_META} WHERE f.removed_at IS NULL ORDER BY f.source DESC, f.title COLLATE NOCASE`).all() as unknown as (FreeRow & MetaRow)[];
  return rows.map((r) => toFree(r));
}

export function getFree(id: string) {
  const r = db.prepare(`${WITH_META} WHERE f.id = ?`).get(id) as (FreeRow & MetaRow) | undefined;
  return r ? toFree(r, true) : null;
}

/** The original cover image of a free book: the source's own, or one found for it. */
export function freeCoverSource(id: string): string | null {
  const r = db.prepare('SELECT f.cover_url, m.cover_url meta FROM free_books f LEFT JOIN free_meta m ON m.book_id = f.id WHERE f.id = ?').get(id) as
    | { cover_url: string | null; meta: string | null }
    | undefined;
  return r?.cover_url || r?.meta || null;
}

function fractionFromTracks(tracks: FreeTrack[], duration: number | null, track: number, position: number) {
  const total = duration || tracks.reduce((n, t) => n + (t.duration ?? 0), 0);
  if (!total) return null;
  const before = tracks.slice(0, Math.max(0, track)).reduce((n, t) => n + (t.duration ?? 0), 0);
  const at = before + Math.max(0, position);
  return { fraction: Math.max(0, Math.min(1, at / total)), at, duration: total };
}

/** Where a reader is in a free book, as a fraction of the whole (positions are kept per track). */
export function freeFraction(id: string, track: number, position: number): { fraction: number; at: number; duration: number } | null {
  const r = db.prepare('SELECT tracks, duration FROM free_books WHERE id = ?').get(id) as { tracks: string; duration: number | null } | undefined;
  if (!r) return null;
  return fractionFromTracks(JSON.parse(r.tracks) as FreeTrack[], r.duration, track, position);
}

/** Free books the reader is in the middle of (and has not taken off "Continue" since). */
export function freeListening(userId: string, limit = 50) {
  const lim = Math.max(1, Math.min(Math.trunc(limit) || 50, 200));
  const rows = db
    .prepare(
      `SELECT f.*, m.year, m.cover_url meta_cover, m.subjects, m.author_bio, m.author_url, w.published,
              p.track, p.position, p.updated_at AS p_updated_at
       FROM free_progress p
       JOIN free_books f ON f.id = p.book_id
       LEFT JOIN free_meta m ON m.book_id = f.id
       LEFT JOIN tts_works w ON f.source = 'ai' AND w.id = substr(f.id, 4)
       WHERE p.abs_user_id = ? AND p.finished = 0 AND (p.track > 0 OR p.position > 5) AND f.removed_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM continue_hidden h WHERE h.abs_user_id = p.abs_user_id AND h.book_id = p.book_id AND h.hidden_at >= p.updated_at)
       ORDER BY p.updated_at DESC LIMIT ?`,
    )
    .all(userId, lim) as unknown as (FreeRow & MetaRow & { track: number; position: number; p_updated_at: number })[];
  return rows.flatMap((r) => {
    const tracks = JSON.parse(r.tracks) as FreeTrack[];
    const f = fractionFromTracks(tracks, r.duration, r.track, r.position);
    if (!f) return [];
    const { tracks: _t, authorBio: _b, authorUrl: _u, ...card } = toFree(r, false);
    return [{ book: { ...card, description: null }, progress: f.fraction, currentTime: f.at, duration: f.duration, updatedAt: r.p_updated_at }];
  });
}

// ---------------- more about each free book ----------------

const metaPacer = new Pacer(1100);
const norm = (t: string) => t.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9æøå ]/g, ' ').replace(/\s+/g, ' ').trim();
const titlesAgree = (a: string, b: string) => {
  const x = norm(a.split(/[:(\[]/)[0]!);
  const y = norm(b.split(/[:(\[]/)[0]!);
  return !!x && !!y && (x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `));
};
const KINDS: [RegExp, string][] = [
  [/^(fairy tales|folklore|eventyr)/i, 'Eventyr'],
  [/^(short stories|noveller)/i, 'Noveller'],
  [/^(poetry|poems|digte)/i, 'Digte'],
  [/^(drama|plays)\b/i, 'Drama'],
  [/^love stories|^romance/i, 'Kærlighed'],
  [/^historical fiction/i, 'Historisk roman'],
  [/^(children|juvenile)/i, 'Børnebøger'],
  [/^(humou?r|humorous)/i, 'Humor'],
  [/^(adventure)/i, 'Eventyr og spænding'],
  [/^(detective|mystery|crime)/i, 'Krimi'],
  [/^(biography|autobiography)/i, 'Biografi'],
  [/^(philosophy)/i, 'Filosofi'],
];

async function getJson<T>(url: string): Promise<T | null> {
  const res = await metaPacer.run(() => fetch(url, { headers: { 'User-Agent': config.userAgent, Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) })).catch(() => null);
  if (!res?.ok) return null;
  return (await res.json().catch(() => null)) as T | null;
}

/** First publication year, a cover and subjects from Open Library; who the author was from Danish Wikipedia. */
async function lookupFreeMeta(b: { id: string; title: string; author: string | null }) {
  let year: number | null = null;
  let cover: string | null = null;
  let subjects: string[] = [];
  const q = new URLSearchParams({ title: b.title.split(/[:(]/)[0]!.trim(), limit: '5', fields: 'title,author_name,first_publish_year,cover_i,subject' });
  if (b.author) q.set('author', b.author.split(/[,;&]| og /)[0]!.trim());
  type Doc = { title: string; author_name?: string[]; first_publish_year?: number; cover_i?: number; subject?: string[] };
  const ol = await getJson<{ docs: Doc[] }>(`https://openlibrary.org/search.json?${q}`);
  let hit = ol?.docs.find((d) => titlesAgree(b.title, d.title));
  if (!hit && b.author) {
    // Authors are written many ways ("J.P. Jacobsen"): by title alone, with the same surname
    const surname = norm(b.author.split(/[,;&]| og /)[0]!).split(' ').pop() ?? '';
    q.delete('author');
    const again = await getJson<{ docs: Doc[] }>(`https://openlibrary.org/search.json?${q}`);
    hit = again?.docs.find((d) => titlesAgree(b.title, d.title) && (d.author_name ?? []).some((a) => norm(a).split(' ').pop() === surname));
  }
  if (hit) {
    year = hit.first_publish_year ?? null;
    if (hit.cover_i) cover = `https://covers.openlibrary.org/b/id/${hit.cover_i}-L.jpg`;
    // Open Library's subjects are noisy: only the plain kinds of book, in Danish
    const kinds = new Set<string>();
    for (const x of hit.subject ?? []) for (const [re, da] of KINDS) if (re.test(x)) kinds.add(da);
    subjects = [...kinds].slice(0, 4);
  }
  let bio: string | null = null;
  let url: string | null = null;
  const author = b.author?.split(/[,;&]| og /)[0]?.trim();
  if (author && !/ukendt|unknown|various|anonym/i.test(author)) {
    const cachedBio = kvGet(`free.author.${author}`);
    if (cachedBio != null) ({ bio, url } = JSON.parse(cachedBio) as { bio: string | null; url: string | null });
    else {
      const w = await getJson<{ type?: string; extract?: string; description?: string; content_urls?: { desktop?: { page?: string } } }>(
        `https://da.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(author.replace(/ /g, '_'))}`,
      );
      // Only a page about a writer (not a place or a namesake)
      if (w?.type === 'standard' && w.extract && /forfatter|digter|skribent|dramatiker|romanforfatter|lyriker|eventyr|filosof|præst|journalist|novelle/i.test(`${w.description ?? ''} ${w.extract}`)) {
        bio = w.extract.slice(0, 1200);
        url = w.content_urls?.desktop?.page ?? null;
      }
      kvSet(`free.author.${author}`, JSON.stringify({ bio, url }));
    }
  }
  db.prepare(
    `INSERT INTO free_meta (book_id, year, cover_url, subjects, author_bio, author_url, looked_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(book_id) DO UPDATE SET year = excluded.year, cover_url = excluded.cover_url, subjects = excluded.subjects,
       author_bio = excluded.author_bio, author_url = excluded.author_url, looked_at = excluded.looked_at`,
  ).run(b.id, year, cover, subjects.length ? JSON.stringify(subjects) : null, bio, url, Date.now());
}

let metaRunning = false;
/** Look up what is missing, a few books at a time, newest-looked-at last. */
export async function enrichFreeBooks(max = 400) {
  if (metaRunning) return;
  metaRunning = true;
  try {
    const todo = db
      .prepare(
        `SELECT f.id, f.title, f.author FROM free_books f LEFT JOIN free_meta m ON m.book_id = f.id
         WHERE f.removed_at IS NULL AND (m.looked_at IS NULL OR m.looked_at < ?) ORDER BY m.looked_at IS NOT NULL, m.looked_at LIMIT ?`,
      )
      .all(Date.now() - 90 * 86400_000, max) as { id: string; title: string; author: string | null }[];
    for (const b of todo) await lookupFreeMeta(b).catch((e) => log.warn(`meta for ${b.id} failed`, e));
    if (todo.length) log.info(`free shelf: looked up ${todo.length} books`);
  } finally {
    metaRunning = false;
  }
}

export function startFreeShelfJob() {
  if (!config.jobs.freeShelf) return;
  const tick = async () => {
    const last = JSON.parse(kvGet('free.lastRefresh') ?? 'null') as { at: number } | null;
    if (!last || Date.now() - last.at > 7 * 86400_000) await refreshFreeShelf().catch((e) => log.error('refresh failed', e));
  };
  setTimeout(tick, 20_000);
  setInterval(tick, 6 * 3600_000);
  // New books (and AI-read ones as they are published) get their year, cover and author in the background
  setTimeout(() => void enrichFreeBooks(), 60_000);
  setInterval(() => void enrichFreeBooks(), 3 * 3600_000);
}
