/**
 * Project Gutenberg's Danish texts. A book is used only when every listed
 * person (authors, translators, editors) died in or before the Danish 70-year
 * line, and all Project Gutenberg header, footer and trademark text is removed.
 */
import { config } from '../../config.ts';
import type { Chapter, Segment, SourceWork } from '../text.ts';
import { CHAPTER_CHARS, chapterName } from './adl.ts';

const CATALOG = 'https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv';
const LICENSE = 'Tekst: Project Gutenberg, fri af ophavsret i Danmark. Oplæst med AI-stemme.';

/** The last death year still free in Denmark this year (70 years after the end of the death year). */
export const freeLine = (now = new Date()) => now.getUTCFullYear() - 71;

/** Minimal CSV reader (quoted fields, embedded newlines). */
export function parseCsv(src: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let f = '';
  let q = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (q) {
      if (ch === '"' && src[i + 1] === '"') (f += '"'), i++;
      else if (ch === '"') q = false;
      else f += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') row.push(f), (f = '');
    else if (ch === '\n') row.push(f.replace(/\r$/, '')), rows.push(row), (row = []), (f = '');
    else f += ch;
  }
  if (f || row.length) row.push(f), rows.push(row);
  return rows;
}

/** Library of Congress classes worth listening to: literature (P), philosophy and religion (B), history (C-F), folklore and travel (G). */
export const LISTENABLE = /^(P|B|C|D|E|F|G)/;

export interface PgEntry {
  id: number;
  title: string;
  author: string | null;
  died: number | null;
}

/** "Bang, Herman, 1857-1912; Smith, J., 1800-1870 [Translator]" -> people with death years. */
export function people(s: string): { name: string; died: number | null }[] {
  return s
    .split(/;\s*/)
    .filter(Boolean)
    .map((p) => {
      const years = /(\d{3,4})\??\s*(?:BCE?)?\s*-\s*(\d{3,4})?/.exec(p);
      const name = p.replace(/,?\s*\d{3,4}\??.*$/, '').replace(/\s*\[[^\]]*\]/, '').trim();
      return { name, died: years?.[2] ? Number(years[2]) : null };
    });
}

export function danishFreeEntries(csv: string, line = freeLine()): PgEntry[] {
  const rows = parseCsv(csv);
  const h = rows[0]!;
  const col = (n: string) => h.indexOf(n);
  const out: PgEntry[] = [];
  for (const r of rows.slice(1)) {
    if (r[col('Type')] !== 'Text' || !(r[col('Language')] ?? '').split('; ').includes('da')) continue;
    // Reference works (gardening guides, dictionaries, manuals) make poor audiobooks.
    const locc = (r[col('LoCC')] ?? '').trim();
    if (locc && !locc.split(/;\s*/).some((c) => LISTENABLE.test(c))) continue;
    const who = people(r[col('Authors')] ?? '');
    // Everyone must be known dead before the line; anonymous or undated works are skipped.
    if (!who.length || who.some((p) => p.died === null || p.died > line)) continue;
    const main = who[0]!;
    const [last, first] = main.name.split(/,\s*/);
    out.push({
      id: Number(r[col('Text#')]),
      title: (r[col('Title')] ?? '').replace(/\s+/g, ' ').trim(),
      author: first ? `${first.replace(/\s*\(.*\)$/, '')} ${last}` : main.name,
      died: Math.max(...who.map((p) => p.died!)),
    });
  }
  return out;
}

/** Body text between the Project Gutenberg start and end markers. */
export function stripGutenberg(txt: string): string {
  const t = txt.replace(/\r\n?/g, '\n');
  const start = /^\*{3}\s*START OF (THE|THIS) PROJECT GUTENBERG.*$/im.exec(t);
  const end = /^\*{3}\s*END OF (THE|THIS) PROJECT GUTENBERG.*$/im.exec(t);
  return t.slice(start ? start.index + start[0].length : 0, end ? end.index : t.length);
}

const HEADING = /^(kapitel|kap\.|capitel|første|anden|andet|tredje|tredie|fjerde|femte|sjette|syvende|ottende|niende|tiende|del|bog|afsnit|indledning|forord|efterskrift)\b/i;

function isHeading(p: string): boolean {
  if (p.length > 70) return false;
  if (/[a-zæøå][.,;:!?]\s*$/.test(p) && !HEADING.test(p)) return false;
  if (/^[IVXLC]{1,7}\.?$/.test(p) || /^\d{1,3}\.?$/.test(p)) return true;
  if (HEADING.test(p)) return true;
  const letters = p.replace(/[^\p{L}]/gu, '');
  return letters.length >= 3 && letters === letters.toUpperCase();
}

/** Paragraphs read aloud: underscores, footnote marks and illustration notes removed. */
function paragraphs(body: string): string[] {
  return body
    .split(/\n\s*\n/)
    .map((p) =>
      p
        .replace(/\[(Illustration|Ill\.|Note|Fodnote)[^\]]*\]/gi, ' ')
        .replace(/\[\d+\]/g, '')
        .replace(/_/g, '')
        .replace(/--/g, ' – ')
        .replace(/\s*\n\s*/g, ' ')
        .trim(),
    )
    .filter((p) => p && !/^[*\s.]+$/.test(p));
}

export function parseBook(txt: string, e: PgEntry): SourceWork | null {
  const body = stripGutenberg(txt);
  const raw = body.split(/\n\s*\n/);
  // Editorial front matter in italics (_..._) before the text proper is dropped.
  // Editorial front matter (mostly in _italics_) before the text proper is dropped.
  const italic = (p: string) => {
    const all = p.replace(/[^\p{L}]/gu, '').length || 1;
    const it = [...p.matchAll(/_([^_]+)_/g)].reduce((n, m) => n + m[1]!.replace(/[^\p{L}]/gu, '').length, 0);
    return it / all;
  };
  let skip = 0;
  for (let i = 0; i < Math.min(raw.length, 30); i++) if (italic(raw[i]!) > 0.3) skip = i + 1;
  // Title-page lines (the title, "af", the author's name, a year) are not read.
  const same = (a: string, b: string) => a.toLowerCase().replace(/[^\p{L}]/gu, '') === b.toLowerCase().replace(/[^\p{L}]/gu, '');
  const titlePage = (p: string) => same(p, e.title) || same(p, e.author ?? '') || /^(af|by)$/i.test(p) || /^1[5-9]\d\d\.?$/.test(p);
  const paras = paragraphs(raw.slice(skip).join('\n\n')).filter((p, i) => i > 12 || !titlePage(p));
  if (paras.join(' ').length < 5000) return null;

  const chapters: Chapter[] = [];
  let cur: Segment[] = [];
  let title = 'Indledning';
  const headings = paras.filter(isHeading).length;
  const useHeadings = headings >= 3;
  for (const p of paras) {
    if (useHeadings && isHeading(p)) {
      if (cur.some((s) => s.text.length > 40)) chapters.push({ title, segments: cur });
      title = chapterName(p, chapters.length);
      cur = [{ text: `${title}.` }];
      continue;
    }
    cur.push({ text: p });
  }
  if (cur.length) chapters.push({ title, segments: cur });
  if (chapters.length === 1 && chapters[0]!.title === 'Indledning') chapters[0]!.title = e.title;

  // Long stretches without headings are cut into parts.
  const out: Chapter[] = [];
  for (const ch of chapters) {
    let part: Segment[] = [];
    let n = 0;
    let k = 1;
    for (const s of ch.segments) {
      part.push(s);
      n += s.text.length;
      if (n >= CHAPTER_CHARS * 1.3) {
        out.push({ title: `${ch.title} (${k++})`, segments: part });
        part = [];
        n = 0;
      }
    }
    if (part.length) out.push({ title: k > 1 ? `${ch.title} (${k})` : ch.title, segments: part });
  }
  return {
    id: `gutenberg:${e.id}`,
    source: 'gutenberg',
    title: e.title,
    author: e.author,
    authorDied: e.died,
    published: e.died,
    license: LICENSE,
    pageUrl: `https://www.gutenberg.org/ebooks/${e.id}`,
    description: `${e.title}${e.author ? ` af ${e.author}` : ''}.`,
    chapters: out,
  };
}

async function get(url: string): Promise<string> {
  const res = await fetch(url, { headers: { 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

export async function entries(): Promise<PgEntry[]> {
  return danishFreeEntries(await get(CATALOG));
}

export async function fetchBook(e: PgEntry): Promise<SourceWork | null> {
  return parseBook(await get(`https://www.gutenberg.org/cache/epub/${e.id}/pg${e.id}.txt`), e);
}
