/**
 * Arkiv for Dansk Litteratur (Det Kgl. Bibliotek + DSL), via the public TEI
 * sources on GitHub (kb-dk/public-adl-text-sources). Only volumes the ADL
 * copyright list marks "Free" (70 years after the author's death, edition free
 * as well) are used; DSL-edited and typesetting-protected volumes are skipped.
 *
 * A large work (novel, play, long story) becomes its own book with chapters
 * from its sub-headings. Small works in a volume (poems, short pieces) are
 * gathered into one collection book per volume.
 */
import { config } from '../../config.ts';
import { NARRATOR, type Chapter, type Segment, type SourceWork } from '../text.ts';
import { find, isNode, parseXml, textOf, walk, type XNode } from '../xml.ts';

const RAW = 'https://raw.githubusercontent.com/kb-dk/public-adl-text-sources/master';
const LICENSE = 'Tekst: Arkiv for Dansk Litteratur (Det Kgl. Bibliotek og DSL), fri af ophavsret. Oplæst med AI-stemme.';

/** Works shorter than this are gathered into the volume's collection. */
export const OWN_BOOK_CHARS = 15000;
/** Collection chapters and over-long chapters are cut near this size (about 45 minutes). */
export const CHAPTER_CHARS = 38000;

export interface AdlVolume {
  file: string;
  author: string;
  born: number | null;
  died: number | null;
  title: string;
  url: string;
}

const cells = (row: string) =>
  [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map((m) =>
    m[1]!
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
      .replace(/\s+/g, ' ')
      .trim(),
  );

/** The volumes ADL marks Free, from ADL-copyright.html. */
export function parseCopyrightList(html: string): AdlVolume[] {
  const out: AdlVolume[] = [];
  for (const m of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const c = cells(m[1]!);
    if (c[0] !== 'Free' || !/\.xml$/.test(c[6] ?? '')) continue;
    out.push({ file: c[6]!, author: c[1]!, born: Number(c[2]) || null, died: Number(c[3]) || null, title: c[4]!, url: `https://${c[5]}` });
  }
  return out;
}

/** "Aakjær, Jeppe." -> "Jeppe Aakjær" */
export function authorName(s: string): string {
  const t = s.replace(/\.$/, '').trim();
  const [last, first] = t.split(/,\s*/);
  return first ? `${first} ${last}` : t;
}

/** "BONDENS SØN" -> "Bondens søn"; mixed case is kept. */
export function niceTitle(s: string): string {
  const t = s.replace(/\s+/g, ' ').replace(/[.\s]+$/, '').trim();
  if (t !== t.toUpperCase()) return t;
  const lower = t.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/** "FRU ELLA HOLM" -> "Fru Ella Holm" */
export function personName(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim();
  if (t !== t.toUpperCase()) return t;
  return t.toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (_, a: string, b: string) => a + b.toUpperCase());
}

const yearIn = (s: string) => {
  const m = /\((1[5-9]\d\d)\)|\b(1[5-9]\d\d)\b/.exec(s);
  return m ? Number(m[1] ?? m[2]) : null;
};

function headText(n: XNode): string {
  const h = n.children.find((c): c is XNode => isNode(c) && c.tag === 'head');
  return h ? textOf(h).replace(/\s+/g, ' ').trim() : '';
}

/** Segments of a block of TEI: paragraphs, stanzas and speeches. */
function segmentsOf(n: XNode, out: Segment[] = []): Segment[] {
  for (const c of n.children) {
    if (!isNode(c)) continue;
    switch (c.tag) {
      case 'p':
      case 'ab':
      case 'quote':
      case 'item':
      case 'trailer':
      case 'stage': {
        const t = textOf(c).trim();
        if (t) out.push({ text: t });
        break;
      }
      case 'lg': {
        const lines = [...walk(c)].filter((x) => x.tag === 'l').map((l) => textOf(l).trim()).filter(Boolean);
        // A line break is a short pause: end each line with a comma unless it has punctuation.
        const t = lines.length ? lines.map((l, i) => (i < lines.length - 1 && !/[.,!?;:–-]$/.test(l) ? `${l},` : l)).join('\n') : textOf(c).trim();
        if (t) out.push({ text: t });
        break;
      }
      case 'l': {
        const t = textOf(c).trim();
        if (t) out.push({ text: t });
        break;
      }
      case 'sp': {
        const sp = c.children.find((x): x is XNode => isNode(x) && x.tag === 'speaker');
        const who = sp ? textOf(sp).replace(/[.:\s]+$/, '').trim() : '';
        const body: Segment[] = [];
        segmentsOf({ ...c, children: c.children.filter((x) => !(isNode(x) && x.tag === 'speaker')) }, body);
        const text = body.map((b) => b.text).join(' ');
        if (text) out.push(who ? { speaker: personName(who), text } : { text });
        break;
      }
      case 'head':
      case 'speaker':
        break;
      default:
        segmentsOf(c, out);
    }
  }
  return out;
}

const ROMAN: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100 };
/** "IV" -> 4, or null when the text is not a Roman numeral. */
export function roman(s: string): number | null {
  const t = s.replace(/[.\s]+$/, '').toUpperCase();
  if (!/^[IVXLC]{1,7}$/.test(t)) return null;
  let n = 0;
  for (let i = 0; i < t.length; i++) {
    const v = ROMAN[t[i]!]!;
    n += v < (ROMAN[t[i + 1]!] ?? 0) ? -v : v;
  }
  return n;
}

/** Chapter name from a heading: bare numbers become "Kapitel n". */
export function chapterName(head: string, index: number): string {
  const h = head.replace(/\(\d{4}\)\.?/, '').trim();
  if (!h) return `Kapitel ${index + 1}`;
  const r = roman(h) ?? (/^\d+\.?$/.test(h) ? parseInt(h, 10) : null);
  return r ? `Kapitel ${r}` : niceTitle(h);
}

const charsOf = (segs: Segment[]) => segs.reduce((n, s) => n + s.text.length, 0);

/** Cut a long run of segments into parts near CHAPTER_CHARS. */
function cut(title: string, segs: Segment[]): Chapter[] {
  const total = charsOf(segs);
  if (total <= CHAPTER_CHARS * 1.3) return [{ title, segments: segs }];
  const parts = Math.ceil(total / CHAPTER_CHARS);
  const size = total / parts;
  const out: Chapter[] = [];
  let cur: Segment[] = [];
  let n = 0;
  for (const s of segs) {
    cur.push(s);
    n += s.text.length;
    if (n >= size && out.length < parts - 1) {
      out.push({ title: `${title} (${out.length + 1})`, segments: cur });
      cur = [];
      n = 0;
    }
  }
  if (cur.length) out.push({ title: out.length ? `${title} (${out.length + 1})` : title, segments: cur });
  return out;
}

/** Chapters of one work: its headed sub-divisions, or the whole work cut into parts. */
function chaptersOf(work: XNode, title: string): Chapter[] {
  const subs = work.children.filter((c): c is XNode => isNode(c) && c.tag === 'div');
  const headed = subs.filter((d) => headText(d));
  if (headed.length >= 2) {
    const out: Chapter[] = [];
    // Text before the first sub-division (a preface or opening) is its own chapter.
    const lead = segmentsOf({ ...work, children: work.children.filter((c) => !(isNode(c) && c.tag === 'div')) });
    if (charsOf(lead) > 200) out.push(...cut(title, lead));
    subs.forEach((d, i) => {
      const h = headText(d);
      const segs = segmentsOf(d);
      if (!segs.length) return;
      const name = chapterName(h, i);
      // The chapter heading is read aloud, as a narrator would.
      out.push(...cut(name, h ? [{ text: `${name}.` }, ...segs] : segs));
    });
    return out;
  }
  return cut(title, segmentsOf(work));
}

/** Turn one TEI volume into books. */
export function parseVolume(xml: string, vol: AdlVolume): SourceWork[] {
  const root = parseXml(xml);
  const header = find(root, 'teiHeader');
  const biblTitle = new Map<string, string>();
  if (header) for (const b of walk(header)) if (b.tag === 'bibl' && b.attrs['xml:id']) biblTitle.set(b.attrs['xml:id'], textOf(b, new Set(['note'])).replace(/\s+/g, ' ').trim());
  const editionYear = yearIn(header ? [...walk(header)].filter((x) => x.tag === 'date').map((d) => textOf(d)).join(' ') : '') ?? yearIn(vol.title);
  // A volume may hold several <text> parts, each with its own <body>.
  const bodies = [...walk(root)].filter((n) => n.tag === 'body');
  if (!bodies.length) return [];
  // A whole <text> marked as a work: its body holds the chapters.
  const unwrap = (w: XNode) => (w.tag === 'text' ? (w.children.find((c): c is XNode => isNode(c) && c.tag === 'body') ?? w) : w);
  const isWork = (d: XNode) => (d.tag === 'div' || d.tag === 'text') && /^#biblid/.test(d.attrs.decls ?? '');
  // Outermost works only: a work inside a work is read as part of it.
  const works: XNode[] = [];
  const collect = (n: XNode) => {
    for (const c of n.children) if (isNode(c) && c.tag !== 'teiHeader') (isWork(c) ? works.push(c) : collect(c));
  };
  collect(root);
  // No work markup: each inner <text> (or the single body) is a work.
  if (!works.length) {
    const inner = [...walk(root)].filter((n) => n.tag === 'text' && n.children.some((c) => isNode(c) && c.tag === 'body'));
    works.push(...(inner.length ? inner : bodies));
  }
  const author = authorName(vol.author);
  const fileId = vol.file.replace(/\.xml$/, '');
  const books: SourceWork[] = [];
  const small: { title: string; year: number | null; segs: Segment[] }[] = [];

  for (const wk of works) {
    const w = unwrap(wk);
    const head = headText(w) || headText(wk);
    const rawTitle = biblTitle.get((wk.attrs.decls ?? '').slice(1)) || head || vol.title;
    const title = niceTitle(rawTitle.replace(/\(\d{4}\)\.?/, ''));
    const year = yearIn(head) ?? yearIn(rawTitle);
    const segs = segmentsOf(w);
    const chars = charsOf(segs);
    if (!chars) continue;
    if (chars < OWN_BOOK_CHARS) {
      small.push({ title, year, segs: [{ text: `${title}.` }, ...segs] });
      continue;
    }
    const chapters = chaptersOf(w, title);
    books.push({
      id: `adl:${fileId}:${wk.attrs['xml:id'] ?? books.length}`,
      source: 'adl',
      title,
      author,
      authorDied: vol.died,
      published: year ?? (vol.died && editionYear ? Math.min(vol.died, editionYear) : (vol.died ?? editionYear)),
      license: LICENSE,
      pageUrl: vol.url,
      description: `${title} af ${author}${year ? ` (${year})` : ''}. Fra ${vol.title.replace(/\s+-\s+\d{4}\..*$/, '')}`,
      chapters,
    });
  }

  if (small.length) {
    // Poems and short pieces: one collection per volume, chapters near CHAPTER_CHARS.
    const chapters: Chapter[] = [];
    let cur: Segment[] = [];
    let first = '';
    for (const s of small) {
      if (!cur.length) first = s.title;
      cur.push(...s.segs);
      if (charsOf(cur) >= CHAPTER_CHARS) {
        chapters.push({ title: first, segments: cur });
        cur = [];
      }
    }
    if (cur.length) chapters.push({ title: first, segments: cur });
    const volTitle = niceTitle(vol.title.split(/\s+-\s+\d{4}\.|\.\s+Kbh|\.\s+\w+\.,/)[0]!.split(' : ')[0]!);
    const years = small.map((s) => s.year).filter((y): y is number => !!y);
    books.push({
      id: `adl:${fileId}:samling`,
      source: 'adl',
      title: volTitle,
      author,
      authorDied: vol.died,
      published: years.length ? Math.max(...years) : (vol.died && editionYear ? Math.min(vol.died, editionYear) : (vol.died ?? editionYear)),
      license: LICENSE,
      pageUrl: vol.url,
      description: `${small.length} digte og kortere tekster af ${author}.`,
      chapters,
    });
  }
  return books;
}

async function get(url: string): Promise<string> {
  const res = await fetch(url, { headers: { 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

export async function freeVolumes(): Promise<AdlVolume[]> {
  return parseCopyrightList(await get(`${RAW}/ADL-copyright.html`));
}

export async function fetchVolume(vol: AdlVolume): Promise<SourceWork[]> {
  return parseVolume(await get(`${RAW}/texts/${encodeURIComponent(vol.file)}`), vol);
}

export { NARRATOR };
