/**
 * Gemini 3.8 Flash TTS requests, batch-file lines, output parsing and prices.
 *
 * Schema rules (model spec):
 *  - `text` is synthesized verbatim: no stage directions or speaker labels in it.
 *  - Turn-level delivery (speaker, style) goes in `speechMetadata` on each part;
 *    inline tags such as <sigh> or <short pause> are only for momentary events.
 *  - At most two speakers per request (multiSpeakerVoiceConfig).
 *  - Vertex AI refuses maxOutputTokens for this model (HTTP 400, checked
 *    December 2026), so runaway audio is caught after the fact instead: the
 *    pipeline rejects and retries a chunk whose audio is far longer than its
 *    text could take (see tooLong).
 */
import { createHash } from 'node:crypto';
import { config } from '../config.ts';
import { NARRATOR, type Chunk, type Segment, AUDIO_TOKENS_PER_SECOND, expectedSeconds } from './text.ts';

export const NARRATOR_STYLE = 'Rolig, varm og levende oplæsning af en dansk lydbog, i et naturligt tempo med små pauser ved afsnit.';
export const CHARACTER_STYLE = 'Levende replik i et dansk hørespil, med karakterens følelser, men uden at overspille.';

/** Prebuilt voices for characters in plays; the narrator voice is configured separately. */
const CHARACTER_VOICES = ['Kore', 'Puck', 'Aoede', 'Fenrir', 'Leda', 'Orus', 'Zephyr', 'Iapetus', 'Despina', 'Algenib', 'Erinome', 'Rasalgethi', 'Achernar', 'Schedar', 'Gacrux', 'Sulafat'];

/** A stable voice for a character within a work, never the narrator's. */
export function voiceFor(workId: string, speaker: string): string {
  if (speaker === NARRATOR) return config.tts.narratorVoice;
  const pool = CHARACTER_VOICES.filter((v) => v !== config.tts.narratorVoice);
  const h = createHash('sha1').update(`${workId}|${speaker.toLowerCase()}`).digest();
  return pool[h.readUInt32BE(0) % pool.length]!;
}

const speakerOf = (s: Segment) => s.speaker ?? NARRATOR;

export interface TtsRequest {
  contents: { role: 'user'; parts: { text: string; speechMetadata: { speaker?: string; style: string } }[] }[];
  generationConfig: {
    responseModalities: ['AUDIO'];
    speechConfig: Record<string, unknown>;
  };
  labels: Record<string, string>;
}

/** Key that ties an output line back to its chunk (label values: lowercase, digits, dashes). */
export function chunkKey(workId: string, chapter: number, seq: number): string {
  return 'c' + createHash('sha1').update(`${workId}|${chapter}|${seq}`).digest('hex').slice(0, 24);
}

export function buildRequest(workId: string, chunk: Chunk): TtsRequest {
  const speakers = [...new Set(chunk.segments.map(speakerOf))];
  if (speakers.length > 2) throw new Error(`chunk ${workId}/${chunk.chapter}/${chunk.seq} has ${speakers.length} speakers`);
  const multi = speakers.length === 2;
  // Two characters must not share a voice inside one request.
  const voices = speakers.map((s) => voiceFor(workId, s));
  if (multi && voices[0] === voices[1]) voices[1] = CHARACTER_VOICES.find((v) => v !== voices[0] && v !== config.tts.narratorVoice)!;
  const parts = chunk.segments.map((s) => {
    const who = speakerOf(s);
    return { text: s.text, speechMetadata: { ...(multi ? { speaker: who } : {}), style: who === NARRATOR ? NARRATOR_STYLE : CHARACTER_STYLE } };
  });
  const speechConfig: Record<string, unknown> = multi
    ? {
        languageCode: 'da-DK',
        multiSpeakerVoiceConfig: {
          speakerVoiceConfigs: speakers.map((s, i) => ({ speaker: s, voiceConfig: { prebuiltVoiceConfig: { voiceName: voices[i] } } })),
        },
      }
    : { languageCode: 'da-DK', voiceConfig: { prebuiltVoiceConfig: { voiceName: voices[0] } } };
  return {
    contents: [{ role: 'user', parts }],
    generationConfig: { responseModalities: ['AUDIO'], speechConfig },
    labels: { bh_chunk: chunkKey(workId, chunk.chapter, chunk.seq) },
  };
}

/** One line of a Vertex AI batch input file. */
export const batchLine = (req: TtsRequest) => JSON.stringify({ request: req });

/**
 * One line of a Gemini API batch input file: the chunk key travels as `key`
 * (the Gemini API has no request labels). speechMetadata is dropped only if a
 * probe showed the Gemini API refuses it.
 */
export function geminiRequest(req: TtsRequest, withMetadata = true) {
  const contents = withMetadata ? req.contents : req.contents.map((c) => ({ ...c, parts: c.parts.map((p) => ({ text: p.text })) }));
  return { contents, generationConfig: req.generationConfig };
}
export const geminiLine = (req: TtsRequest, withMetadata = true) => JSON.stringify({ key: req.labels.bh_chunk, request: geminiRequest(req, withMetadata) });

/** Audio far longer than the text could take means the model looped: reject it. */
export function tooLong(seconds: number, chars: number): boolean {
  return seconds > Math.max(30, expectedSeconds(chars) * 2.5);
}

// ---------------- prices (USD per 1M tokens) ----------------

const PRICE_SWITCH = Date.UTC(2027, 0, 1);
/** Batch prices; online requests (Vertex AI fallback) cost twice as much. */
export function batchPrices(at = Date.now(), online = false) {
  const p = at < PRICE_SWITCH ? { input: 0.25, output: 4.5 } : { input: 0.5, output: 9.0 };
  return online ? { input: p.input * 2, output: p.output * 2 } : p;
}

export function estimateUsd(chars: number, at = Date.now(), online = false) {
  const p = batchPrices(at, online);
  const inTokens = chars / 3.1 + 60; // measured: 4,298 characters were 1,395 prompt tokens
  const outTokens = expectedSeconds(chars) * AUDIO_TOKENS_PER_SECOND;
  return (inTokens * p.input + outTokens * p.output) / 1e6;
}

export function costUsd(promptTokens: number, outputTokens: number, at = Date.now(), online = false) {
  const p = batchPrices(at, online);
  return (promptTokens * p.input + outputTokens * p.output) / 1e6;
}

// ---------------- output ----------------

export interface ParsedOutput {
  key: string | null;
  text: string;
  /** One buffer per inline audio part (each may carry its own WAV header). */
  audio: Buffer[];
  mime: string | null;
  promptTokens: number;
  outputTokens: number;
  error: string | null;
}

/** Parse one line of a batch output file (Vertex AI or Gemini API) or a wrapped online response. */
export function parseOutputLine(line: string): ParsedOutput {
  const j = JSON.parse(line) as {
    key?: string;
    request?: TtsRequest;
    response?: {
      candidates?: { content?: { parts?: { inlineData?: { data?: string; mimeType?: string } }[] }; finishReason?: string }[];
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    status?: unknown;
    error?: unknown;
  };
  const key = j.key ?? j.request?.labels?.bh_chunk ?? null;
  const text = (j.request?.contents?.[0]?.parts ?? []).map((p) => p.text).join('\n');
  const cand = j.response?.candidates?.[0];
  const datas = (cand?.content?.parts ?? []).map((p) => p.inlineData).filter((d): d is { data: string; mimeType?: string } => !!d?.data);
  const usage = j.response?.usageMetadata ?? {};
  let error: string | null = null;
  if (j.status && !datas.length) error = typeof j.status === 'string' ? j.status : JSON.stringify(j.status).slice(0, 300);
  else if (j.error) error = JSON.stringify(j.error).slice(0, 300);
  else if (!datas.length) error = `no audio (finish ${cand?.finishReason ?? 'unknown'})`;
  else if (cand?.finishReason === 'MAX_TOKENS') error = 'hit maxOutputTokens';
  return {
    key,
    text,
    audio: datas.map((d) => Buffer.from(d.data, 'base64')),
    mime: datas[0]?.mimeType ?? null,
    promptTokens: usage.promptTokenCount ?? 0,
    outputTokens: usage.candidatesTokenCount ?? 0,
    error,
  };
}
