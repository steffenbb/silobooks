/**
 * Text model for AI-read books, and the chunker that cuts chapters into
 * synthesis requests.
 *
 * A chapter is a list of segments: a paragraph of narration, or a turn spoken
 * by a named character (plays). Chunks end on segment boundaries, aim for
 * 3,500-4,500 characters (well under 10 minutes / 16,384 audio tokens) and
 * never hold more than two distinct speakers, the TTS model's limit.
 */

export const NARRATOR = 'Fortæller';

export interface Segment {
  /** Character name; undefined is the narrator. */
  speaker?: string;
  text: string;
}

export interface Chapter {
  title: string;
  segments: Segment[];
}

export interface SourceWork {
  id: string;
  source: 'adl' | 'gutenberg';
  title: string;
  author: string | null;
  authorDied: number | null;
  published: number | null;
  license: string;
  pageUrl: string | null;
  description: string | null;
  chapters: Chapter[];
}

export interface Chunk {
  chapter: number;
  seq: number;
  segments: Segment[];
  chars: number;
}

export const CHUNK_TARGET = 4000;
export const CHUNK_MIN = 3500;
export const CHUNK_MAX = 4500;

/** Tidy text for reading aloud: whitespace, soft hyphens, stray markup characters. */
export function clean(text: string): string {
  return text
    .replace(/\u00ad/g, '')
    .replace(/(\w)-\s*\n\s*(\w)/g, '$1$2')
    .replace(/[*_#|<>[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
}

/** Split one over-long segment at sentence ends, then at commas, then at spaces. */
export function splitLong(seg: Segment, max = CHUNK_MAX): Segment[] {
  if (seg.text.length <= max) return [seg];
  const out: Segment[] = [];
  let rest = seg.text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = -1;
    for (const re of [/[.!?…»"”]\s/g, /[;:,–-]\s/g, /\s/g]) {
      let m: RegExpExecArray | null;
      let last = -1;
      while ((m = re.exec(window))) if (m.index >= CHUNK_MIN * 0.5) last = m.index + 1;
      if (last > 0) {
        cut = last;
        break;
      }
    }
    if (cut <= 0) cut = max;
    out.push({ speaker: seg.speaker, text: rest.slice(0, cut).trim() });
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push({ speaker: seg.speaker, text: rest });
  return out;
}

const speakerOf = (s: Segment) => s.speaker ?? NARRATOR;

/** Cut every chapter into chunks; chapter and seq numbers start at 0. */
export function chunkChapters(chapters: Chapter[]): Chunk[] {
  const chunks: Chunk[] = [];
  chapters.forEach((ch, ci) => {
    let cur: Segment[] = [];
    let chars = 0;
    let seq = 0;
    const flush = () => {
      if (cur.length) chunks.push({ chapter: ci, seq: seq++, segments: cur, chars });
      cur = [];
      chars = 0;
    };
    const segs = ch.segments.flatMap((s) => splitLong({ speaker: s.speaker, text: clean(s.text) })).filter((s) => s.text);
    for (const s of segs) {
      const speakers = new Set(cur.map(speakerOf));
      const third = !speakers.has(speakerOf(s)) && speakers.size >= 2;
      if (cur.length && (third || chars + s.text.length > CHUNK_MAX || (chars >= CHUNK_TARGET && !third))) flush();
      cur.push(s);
      chars += s.text.length + 1;
    }
    flush();
  });
  return chunks;
}

/** Narrator speed, characters per second of audio (measured 15.2-15.5 on Danish prose, December 2026). */
export const CHARS_PER_SECOND = 15;
/** Audio tokens per second of output (model spec). */
export const AUDIO_TOKENS_PER_SECOND = 25;
export const MAX_OUTPUT_TOKENS = 16384;

export function expectedSeconds(chars: number): number {
  return chars / CHARS_PER_SECOND;
}

/** Output cap proportional to expected duration, with headroom for slow passages; stops runaway loops. */
export function maxOutputTokens(chars: number): number {
  return Math.min(MAX_OUTPUT_TOKENS, Math.max(256, Math.ceil(expectedSeconds(chars) * AUDIO_TOKENS_PER_SECOND * 1.5)));
}
