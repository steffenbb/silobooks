/**
 * Danish metadata from the Royal Danish Library's public catalogue (SRU, MARCXML).
 * Only Danish-language records are used (national bibliography data, CC0).
 * An English book is linked to its Danish edition through the "Originaltitel:" note.
 * Nothing is machine translated: books without a Danish edition simply have none.
 */
import { config } from './config.ts';
import { db } from './db.ts';
import { indexBook } from './catalog.ts';
import { logger } from './log.ts';
import { mainTitle, normalize, Pacer, similarity, sleep } from './util.ts';
import { scanQueue } from './scanQueue.ts';

const log = logger('danish');
const SRU = 'https://kbdk-kgl.alma.exlibrisgroup.com/view/sru/45KBDK_KGL';
const pacer = new Pacer(config.danishIntervalSec * 1000);
const DAY = 86400_000;

export interface MarcRecord {
  fields: { tag: string; subfields: [string, string][] }[];
}

const decode = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');

export function parseMarcXml(xml: string): MarcRecord[] {
  const out: MarcRecord[] = [];
  for (const rec of xml.split(/<recordData>/).slice(1)) {
    const body = rec.split('</recordData>')[0]!;
    const fields: MarcRecord['fields'] = [];
    for (const m of body.matchAll(/<datafield([^>]*)>([\s\S]*?)<\/datafield>/g)) {
      const tag = /tag="(\d+)"/.exec(m[1]!)?.[1];
      if (!tag) continue;
      const subfields: [string, string][] = [];
      for (const s of m[2]!.matchAll(/<subfield code="(.)">([\s\S]*?)<\/subfield>/g)) subfields.push([s[1]!, decode(s[2]!).trim()]);
      fields.push({ tag, subfields });
    }
    out.push({ fields });
  }
  return out;
}

const sub = (r: MarcRecord, tag: string, code: string) =>
  r.fields.filter((f) => f.tag === tag).flatMap((f) => f.subfields.filter(([c]) => c === code).map(([, v]) => v));

export interface DanishEdition {
  title: string;
  publisher: string | null;
  year: string | null;
  abstract: string | null;
  subjects: string[];
  faust: string | null;
  originalTitle: string | null;
  author: string | null;
}

export function toEdition(r: MarcRecord): DanishEdition | null {
  const langs = sub(r, '041', 'a');
  if (langs.length && !langs.includes('dan')) return null;
  // MARC titles carry ISBD punctuation ("Titel :", "Titel /"): drop it from each part before joining.
  const isbd = (v: string | undefined) => v?.replace(/\s*[/:;=,.]\s*$/, '').trim();
  const title = [isbd(sub(r, '245', 'a')[0]), isbd(sub(r, '245', 'b')[0])].filter(Boolean).join(': ');
  if (!title) return null;
  const note = sub(r, '500', 'a').find((n) => /^Originaltitel/i.test(n));
  const publisher = (sub(r, '264', 'b')[0] ?? sub(r, '260', 'b')[0] ?? null)?.replace(/[,;:]\s*$/, '') ?? null;
  const year = (sub(r, '264', 'c')[0] ?? sub(r, '260', 'c')[0] ?? '').match(/\d{4}/)?.[0] ?? null;
  const subjects = [...new Set(r.fields.filter((f) => (f.tag === '650' || f.tag === '655') && f.subfields.some(([c, v]) => c === '2' && v === 'dbcsh')).map((f) => f.subfields.find(([c]) => c === 'a')?.[1]).filter((x): x is string => !!x).map((s) => s.replace(/[.,]$/, '')))];
  const faust = sub(r, '035', 'a').find((v) => v.startsWith('(DK-870970)'))?.slice(11) ?? null;
  return {
    title,
    publisher,
    year,
    abstract: sub(r, '520', 'a')[0] ?? null,
    subjects,
    faust,
    originalTitle: note ? note.replace(/^Originaltitel\s*:\s*/i, '').replace(/[.;]\s*$/, '') : null,
    author: sub(r, '100', 'a')[0] ?? null,
  };
}

async function sru(query: string): Promise<MarcRecord[]> {
  const url = `${SRU}?${new URLSearchParams({ version: '1.2', operation: 'searchRetrieve', recordSchema: 'marcxml', maximumRecords: '20', query })}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await pacer.run(() => fetch(url, { headers: { 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(30_000) })).catch(() => null);
    if (res?.ok) return parseMarcXml(await res.text());
    await sleep(5000 * (attempt + 1));
  }
  throw new Error('SRU unavailable');
}

const quote = (s: string) => s.replace(/["\\]/g, ' ').trim();

function surname(author: string | null): string {
  const first = (author ?? '').split(/,|&| and /)[0]!.trim();
  return normalize(first.split(' ').pop() ?? '');
}

/** Choose the best Danish edition for a book from candidate records. Pure, for tests. */
export function pickDanish(book: { title: string; author: string | null; language: string | null }, records: MarcRecord[]): DanishEdition | null {
  const isDanish = /^(da|danish|dansk)$/i.test(book.language ?? '');
  const want = surname(book.author);
  const cands = records
    .map(toEdition)
    .filter((e): e is DanishEdition => !!e)
    .filter((e) => !want || normalize(e.author ?? '').includes(want))
    .map((e) => {
      const ref = isDanish ? e.title : (e.originalTitle ?? '');
      const sim = Math.max(similarity(mainTitle(book.title), mainTitle(ref)), similarity(book.title, ref));
      return { e, sim };
    })
    .filter((c) => c.sim >= 0.8)
    .sort((a, b) => b.sim - a.sim || Number(!!b.e.abstract) - Number(!!a.e.abstract) || Number(b.e.year ?? 0) - Number(a.e.year ?? 0));
  return cands[0]?.e ?? null;
}

const save = db.prepare(`
  INSERT INTO danish (book_id, status, title, publisher, year, abstract, subjects, faust, checked_at, retry_after)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(book_id) DO UPDATE SET status = excluded.status, title = excluded.title, publisher = excluded.publisher,
    year = excluded.year, abstract = excluded.abstract, subjects = excluded.subjects, faust = excluded.faust,
    checked_at = excluded.checked_at, retry_after = excluded.retry_after
`);

export async function lookupDanish(bookId: string) {
  const b = db.prepare('SELECT title, author, language FROM books WHERE id = ?').get(bookId) as
    | { title: string; author: string | null; language: string | null }
    | undefined;
  if (!b) return;
  const now = Date.now();
  try {
    const t = quote(mainTitle(b.title));
    const isDanish = /^(da|danish|dansk)$/i.test(b.language ?? '');
    const q = isDanish
      ? `alma.title="${t}" AND alma.language=dan`
      : `alma.general_note="Originaltitel: ${t}" AND alma.language=dan`;
    const ed = pickDanish(b, await sru(q));
    if (ed) {
      save.run(bookId, 'found', ed.title, ed.publisher, ed.year, ed.abstract, JSON.stringify(ed.subjects), ed.faust, now, null);
      indexBook(bookId);
    } else save.run(bookId, 'none', null, null, null, null, null, null, now, now + 120 * DAY);
  } catch (e) {
    log.warn(`book ${bookId} failed`, e);
    save.run(bookId, 'error', null, null, null, null, null, null, now, now + 3 * DAY);
  }
}

export function getDanish(bookId: string) {
  const r = db.prepare("SELECT * FROM danish WHERE book_id = ? AND status = 'found'").get(bookId) as
    | { title: string; publisher: string | null; year: string | null; abstract: string | null; subjects: string | null }
    | undefined;
  return r ? { title: r.title, publisher: r.publisher, year: r.year, abstract: r.abstract, subjects: JSON.parse(r.subjects ?? '[]') as string[], source: 'Det Kgl. Bibliotek / DBC (CC0)' } : null;
}

export function danishStatus() {
  const rows = db.prepare('SELECT status, count(*) n FROM danish GROUP BY status').all() as { status: string; n: number }[];
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

const priorityNext = db.prepare(
  `SELECT b.id FROM priority p JOIN books b ON b.id = p.book_id LEFT JOIN danish d ON d.book_id = b.id
   WHERE b.removed_at IS NULL AND (d.book_id IS NULL OR (d.retry_after IS NOT NULL AND d.retry_after < ?))
   ORDER BY p.score DESC, p.updated_at DESC LIMIT 1`,
);
// Danish books first, then the newest.
const waiting = scanQueue(
  db.prepare(
    `SELECT b.id, (lower(b.language) IN ('danish','da')) first FROM books b LEFT JOIN danish d ON d.book_id = b.id
     WHERE b.rowid > ? AND b.rowid <= ? AND b.removed_at IS NULL AND (d.book_id IS NULL OR (d.retry_after IS NOT NULL AND d.retry_after < ?))
     ORDER BY b.rowid DESC`,
  ),
);

const stillWaiting = db.prepare(
  `SELECT 1 FROM books b LEFT JOIN danish d ON d.book_id = b.id
   WHERE b.id = ? AND b.removed_at IS NULL AND (d.book_id IS NULL OR (d.retry_after IS NOT NULL AND d.retry_after < ?))`,
);

async function nextBook(): Promise<string | null> {
  const now = Date.now();
  const p = priorityNext.get(now) as { id: string } | undefined;
  if (p) return p.id;
  // Queued a while ago: skip those looked up since.
  for (let id = await waiting.next(); id; id = await waiting.next()) if (stillWaiting.get(id, now)) return id;
  return null;
}

export function startDanishJob() {
  if (!config.jobs.danish) return;
  (async () => {
    await sleep(45_000);
    for (;;) {
      const id = await nextBook();
      if (!id) {
        await sleep(15 * 60_000);
        continue;
      }
      await lookupDanish(id);
    }
  })().catch((e) => log.error('danish loop crashed', e));
}
