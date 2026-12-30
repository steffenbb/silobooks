/**
 * AI-read Danish classics: free texts -> Gemini TTS -> chapter MP3s in Cloud
 * Storage -> the free shelf ("Danske lydbøger"), streamed through /api/free/audio.
 *
 * Every few minutes the job:
 *  1. imports texts (ADL, Project Gutenberg) once a month,
 *  2. queues the newest books first while the budget allows (TTS_BUDGET_USD),
 *  3. sends chunks to the Gemini API as batch jobs (GEMINI_API_KEY, batch price);
 *     when it runs out (quota, credit, billing) Vertex AI takes over with online
 *     requests at twice the price, and the Gemini API is tried again 6 h later.
 *     (Vertex AI has no batch mode for the TTS model.)
 *  4. polls running jobs; audio is decoded per chunk and kept as small Opus
 *     parts, and each chapter is stitched (0.6 s gaps, -16 LUFS, MP3) and
 *     uploaded as soon as all its chunks are in,
 *  5. publishes a book when every chapter has audio.
 * Failed or missing chunks are retried in a later run, up to three times.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.ts';
import { db, kvGet, kvSet, tx } from '../db.ts';
import { logger } from '../log.ts';
import { Pacer, sleep } from '../util.ts';
import { stitchParts, toPcm, writePart, SAMPLE_RATE } from './audio.ts';
import { ApiError, ensureCredentials, geminiBatchCreate, geminiBatchGet, geminiDelete, geminiDownload, geminiGenerate, geminiUpload, upload, vertexGenerate } from './gcp.ts';
import { buildRequest, chunkKey, costUsd, estimateUsd, geminiLine, NARRATOR_STYLE, parseOutputLine, tooLong, type ParsedOutput, type TtsRequest } from './gemini.ts';
import * as adl from './sources/adl.ts';
import * as gutenberg from './sources/gutenberg.ts';
import { chunkChapters, type Chapter, type SourceWork } from './text.ts';

const log = logger('tts');
const PARTS = () => join(config.dataDir, 'tts-parts');
const MAX_ATTEMPTS = 3;
const IMPORT_EVERY = 30 * 86400_000;
const TERMINAL = new Set(['JOB_STATE_SUCCEEDED', 'JOB_STATE_PARTIALLY_SUCCEEDED', 'JOB_STATE_FAILED', 'JOB_STATE_CANCELLED', 'JOB_STATE_EXPIRED']);
// Gemini API batch states arrive mapped to these names by @google/genai.
/** Newest books first: first publication year, then the author's death year. */
const PRIORITY = 'w.published IS NULL, w.published DESC, w.author_died DESC, w.title COLLATE NOCASE ASC';

const norm = (s: string | null) => (s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const slug = (id: string) => id.replace(/[^A-Za-z0-9_-]+/g, '-');
const pad = (n: number) => String(n + 1).padStart(3, '0');

// ---------------- import ----------------

function workKey(title: string, author: string | null) {
  return `${norm(title)}|${norm(author)}`;
}

function knownKeys(): Set<string> {
  const rows = db.prepare('SELECT title, author FROM tts_works').all() as { title: string; author: string | null }[];
  return new Set(rows.map((r) => workKey(r.title, r.author)));
}

export function insertWork(w: SourceWork): boolean {
  const chars = w.chapters.reduce((n, c) => n + c.segments.reduce((m, s) => m + s.text.length, 0), 0);
  if (chars < 1500) return false;
  const r = db
    .prepare(
      `INSERT OR IGNORE INTO tts_works (id, source, title, author, author_died, published, license, page_url, description, chapters, chars, added_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(w.id, w.source, w.title, w.author, w.authorDied, w.published, w.license, w.pageUrl, w.description, JSON.stringify(w.chapters), chars, Date.now());
  return r.changes > 0;
}

export async function importSources() {
  const pacer = new Pacer(1000);
  let added = 0;
  const known = knownKeys();
  try {
    const vols = await adl.freeVolumes();
    for (const v of vols) {
      const works = await pacer.run(() => adl.fetchVolume(v)).catch((e) => (log.warn(`ADL ${v.file}`, e), []));
      for (const w of works) if (!known.has(workKey(w.title, w.author)) && insertWork(w)) (known.add(workKey(w.title, w.author)), added++);
    }
  } catch (e) {
    log.warn('ADL import failed', e);
  }
  try {
    const listed = await gutenberg.entries();
    // Texts the importer no longer accepts (reference works) are left out of the queue.
    const keep = new Set(listed.map((e) => `gutenberg:${e.id}`));
    for (const r of db.prepare(`SELECT id FROM tts_works WHERE source = 'gutenberg' AND status = 'new'`).all() as { id: string }[])
      if (!keep.has(r.id)) db.prepare(`UPDATE tts_works SET status = 'skipped' WHERE id = ?`).run(r.id);
    for (const e of listed) {
      if (known.has(workKey(e.title, e.author)) || db.prepare('SELECT 1 FROM tts_works WHERE id = ?').get(`gutenberg:${e.id}`)) continue;
      const w = await pacer.run(() => gutenberg.fetchBook(e)).catch((err) => (log.warn(`Gutenberg ${e.id}`, err), null));
      if (w && insertWork(w)) (known.add(workKey(w.title, w.author)), added++);
    }
  } catch (e) {
    log.warn('Gutenberg import failed', e);
  }
  kvSet('tts.lastImport', JSON.stringify({ at: Date.now(), added }));
  log.info(`imported ${added} new texts`);
}

// ---------------- budget and queue ----------------

/** Money spent or committed: finished batches' real cost, running batches' estimate, queued chunks' estimate. */
/** Spent by finished jobs, plus the estimate (or, if higher, the spend so far) of running ones. */
function batchesUsd(): number {
  return (db.prepare(`SELECT coalesce(sum(CASE WHEN finished_at IS NULL THEN max(est_usd, cost_usd) ELSE cost_usd END), 0) v FROM tts_batches`).get() as { v: number }).v;
}

export function committedUsd(): number {
  const b = { v: batchesUsd() };
  const q = db.prepare(`SELECT coalesce(sum(chars), 0) c FROM tts_chunks WHERE status = 'pending'`).get() as { c: number };
  return b.v + (q.c ? estimateUsd(q.c, Date.now(), onlineNow()) : 0);
}

/** Queue whole books, newest first, while they fit in the budget. */
export function plan(limitChunks = config.tts.batchChunks * 2) {
  let pending = (db.prepare(`SELECT count(*) n FROM tts_chunks WHERE status = 'pending'`).get() as { n: number }).n;
  let room = config.tts.budgetUsd - committedUsd();
  const works = db.prepare(`SELECT w.id, w.chapters, w.chars FROM tts_works w WHERE w.status = 'new' ORDER BY ${PRIORITY} LIMIT 200`).all() as {
    id: string;
    chapters: string;
    chars: number;
  }[];
  for (const w of works) {
    if (pending >= limitChunks) break;
    const est = estimateUsd(w.chars, Date.now(), onlineNow());
    if (est > room) break; // keep the order: never skip ahead to a cheaper, older book
    const chunks = chunkChapters(JSON.parse(w.chapters) as Chapter[]);
    tx(() => {
      const ins = db.prepare(`INSERT OR REPLACE INTO tts_chunks (work_id, chapter, seq, request, chars, status) VALUES (?, ?, ?, ?, ?, 'pending')`);
      for (const c of chunks) ins.run(w.id, c.chapter, c.seq, JSON.stringify(buildRequest(w.id, c)), c.chars);
      db.prepare(`UPDATE tts_works SET status = 'queued' WHERE id = ?`).run(w.id);
    });
    room -= est;
    pending += chunks.length;
    log.info(`queued ${w.id} (${chunks.length} chunks, ~$${est.toFixed(2)})`);
  }
}

interface ChunkRow {
  work_id: string;
  chapter: number;
  seq: number;
  request: string;
  chars: number;
  attempts: number;
}

// ---------------- provider: Gemini API first, Vertex AI when it runs out ----------------

type Provider = 'gemini' | 'vertex-online';
const RAN_OUT_PAUSE = 6 * 3600_000;
const PROBE_EVERY = 6 * 3600_000;
/** Last good Gemini API check, and whether it takes speechMetadata. */
let probe: { at: number; metadata: boolean } | null = null;

/** Out of quota, credit or billing (429, 402 payment required): the signal to hand the queue to Vertex AI for a while. */
export function ranOut(e: unknown): boolean {
  if (e instanceof ApiError && (e.status === 429 || e.status === 402)) return true;
  return /RESOURCE_EXHAUSTED|quota|billing|credit|prepa(id|y)|spend(ing)? (cap|limit)/i.test(String(e));
}

function pauseGemini(reason: string, ms = RAN_OUT_PAUSE) {
  kvSet('tts.geminiPausedUntil', String(Date.now() + ms));
  kvSet('tts.geminiReason', reason.slice(0, 300));
  probe = null;
  log.warn(`Gemini API not used for ${Math.round(ms / 3600_000)} h, Vertex AI takes over: ${reason.replace(/\s+/g, ' ').slice(0, 400)}`);
}

/** Forget the last Gemini API check (tests). */
export function resetProvider() {
  probe = null;
}

const geminiPaused = () => Date.now() < Number(kvGet('tts.geminiPausedUntil') ?? 0);
const onlineNow = () => !config.tts.geminiApiKey || geminiPaused();

function probeBody(metadata: boolean) {
  return {
    contents: [{ role: 'user', parts: [{ text: 'Hej.', ...(metadata ? { speechMetadata: { style: NARRATOR_STYLE } } : {}) }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: { languageCode: 'da-DK', voiceConfig: { prebuiltVoiceConfig: { voiceName: config.tts.narratorVoice } } },
    },
  };
}

/** Which service takes the next chunks. A tiny online request checks the key and quota every few hours. */
export async function provider(): Promise<Provider> {
  if (onlineNow()) return 'vertex-online';
  if (probe && Date.now() - probe.at < PROBE_EVERY) return 'gemini';
  try {
    await geminiGenerate(probeBody(true));
    probe = { at: Date.now(), metadata: true };
  } catch (e) {
    if (ranOut(e)) return (pauseGemini(String(e)), 'vertex-online');
    if (!(e instanceof ApiError && e.status === 400)) return (pauseGemini(String(e), 3600_000), 'vertex-online');
    try {
      // A refused field: try once more with text and voice only.
      await geminiGenerate(probeBody(false));
      probe = { at: Date.now(), metadata: false };
      log.warn(`Gemini API refuses speechMetadata, sending text and voice only: ${String(e).slice(0, 200)}`);
    } catch (e2) {
      return (pauseGemini(String(e2), ranOut(e2) ? RAN_OUT_PAUSE : 3600_000), 'vertex-online');
    }
  }
  log.info(`Gemini API ready${probe.metadata ? '' : ' (without speechMetadata)'}`);
  return 'gemini';
}

// ---------------- submit ----------------

function record(id: string, prov: Provider, jobName: string | null, state: string, rows: ChunkRow[], est: number, inputRef: string | null) {
  tx(() => {
    db.prepare(`INSERT INTO tts_batches (id, job_name, state, chunks, est_usd, created_at, provider, input_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, jobName, state, rows.length, est, Date.now(), prov, inputRef);
    const up = db.prepare(`UPDATE tts_chunks SET status = 'sent', batch_id = ?, attempts = attempts + 1 WHERE work_id = ? AND chapter = ? AND seq = ?`);
    for (const r of rows) up.run(id, r.work_id, r.chapter, r.seq);
  });
}

export async function submit() {
  const prov = await provider();
  const running = (db.prepare(`SELECT count(*) n FROM tts_batches WHERE finished_at IS NULL AND provider = ?`).get(prov) as { n: number }).n;
  if (prov === 'gemini' ? running >= config.tts.maxRunningBatches : running > 0 || online) return;
  const rows = db
    .prepare(
      `SELECT c.work_id, c.chapter, c.seq, c.request, c.chars, c.attempts FROM tts_chunks c JOIN tts_works w ON w.id = c.work_id
       WHERE c.status = 'pending' ORDER BY ${PRIORITY}, c.chapter, c.seq LIMIT ?`,
    )
    .all(prov === 'gemini' ? config.tts.batchChunks : config.tts.onlineChunks) as unknown as ChunkRow[];
  // The budget is a hard cap: spent plus running jobs plus this one. Queued chunks wait when it is reached
  // (queued at batch price, they can cost twice that on Vertex AI).
  let room = config.tts.budgetUsd - batchesUsd();
  const fits: ChunkRow[] = [];
  for (const r of rows) {
    const e = estimateUsd(r.chars, Date.now(), prov !== 'gemini');
    if (e > room) break;
    room -= e;
    fits.push(r);
  }
  if (!fits.length) {
    if (kvGet('tts.budgetNote') !== String(config.tts.budgetUsd)) log.info(`budget of $${config.tts.budgetUsd} reached; ${rows.length}+ chunks wait`);
    kvSet('tts.budgetNote', String(config.tts.budgetUsd));
    return;
  }
  rows.splice(0, rows.length, ...fits);
  const id = `b${Date.now()}`;
  const est = rows.reduce((n, r) => n + estimateUsd(r.chars, Date.now(), prov !== 'gemini'), 0);
  if (prov === 'vertex-online') return startOnline(id, rows, est);

  let file: string | null = null;
  try {
    const jsonl = rows.map((r) => geminiLine(JSON.parse(r.request) as TtsRequest, probe?.metadata ?? true)).join('\n') + '\n';
    file = await geminiUpload(`lantern-books-${id}`, jsonl);
    const job = await geminiBatchCreate(file, `lantern-books-${id}`);
    record(id, 'gemini', job.name ?? null, String(job.state ?? 'JOB_STATE_PENDING'), rows, est, file);
    log.info(`submitted Gemini API batch ${id}: ${rows.length} chunks, ~$${est.toFixed(2)} (${job.name})`);
  } catch (e) {
    if (file) await geminiDelete(file);
    if (ranOut(e)) return pauseGemini(String(e)); // the next tick goes to Vertex AI
    kvSet('tts.pauseUntil', String(Date.now() + 3600_000));
    throw e;
  }
}

// ---------------- results ----------------

const partFile = (workId: string, chapter: number, seq: number) => join(PARTS(), slug(workId), `${pad(chapter)}-${String(seq).padStart(4, '0')}.ogg`);

/** Read a response body line by line without holding it all (batch outputs are gigabytes of base64 audio). */
async function* lines(res: Response): AsyncGenerator<string> {
  if (!res.body) return;
  const dec = new TextDecoder();
  let buf = '';
  for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(part, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) yield line;
    }
  }
  if (buf.trim()) yield buf.trim();
}

function retryOrFail(workId: string, chapter: number, seq: number, attempts: number, error: string) {
  if (attempts >= MAX_ATTEMPTS) {
    db.prepare(`UPDATE tts_chunks SET status = 'failed', error = ? WHERE work_id = ? AND chapter = ? AND seq = ?`).run(error, workId, chapter, seq);
    db.prepare(`UPDATE tts_works SET status = 'failed', error = ? WHERE id = ?`).run(`chapter ${chapter + 1}: ${error}`, workId);
  } else db.prepare(`UPDATE tts_chunks SET status = 'pending', batch_id = NULL, error = ? WHERE work_id = ? AND chapter = ? AND seq = ?`).run(error, workId, chapter, seq);
}

/** Back in the queue without using up a retry (rate limits, outages, restarts). */
function requeue(c: { work_id: string; chapter: number; seq: number }, error: string) {
  db.prepare(`UPDATE tts_chunks SET status = 'pending', batch_id = NULL, attempts = max(0, attempts - 1), error = ? WHERE work_id = ? AND chapter = ? AND seq = ?`).run(error, c.work_id, c.chapter, c.seq);
}

/** Keep one chunk's audio as an Opus part; false (and retried or failed) when it is unusable. */
async function storeOutput(c: ChunkRow, attempts: number, out: ParsedOutput): Promise<boolean> {
  if (out.error || !out.audio.length) {
    retryOrFail(c.work_id, c.chapter, c.seq, attempts, out.error ?? 'no audio');
    return false;
  }
  try {
    const decoded = out.audio.map((a) => toPcm(a, out.mime));
    const rate = decoded[0]?.rate ?? SAMPLE_RATE;
    const seconds = decoded.reduce((n, d) => n + d.pcm.length / 2 / d.rate, 0);
    if (tooLong(seconds, c.chars)) throw new Error(`runaway audio: ${Math.round(seconds)} s for ${c.chars} characters`);
    const file = partFile(c.work_id, c.chapter, c.seq);
    mkdirSync(join(file, '..'), { recursive: true });
    await writePart(Buffer.concat(decoded.map((d) => d.pcm)), rate, file);
    db.prepare(`UPDATE tts_chunks SET status = 'done', audio_tokens = ?, error = NULL WHERE work_id = ? AND chapter = ? AND seq = ?`).run(out.outputTokens, c.work_id, c.chapter, c.seq);
    return true;
  } catch (e) {
    retryOrFail(c.work_id, c.chapter, c.seq, attempts, String(e).slice(0, 300));
    return false;
  }
}

async function completeTouched(touched: Set<string>) {
  for (const t of touched) {
    const [w, ch] = t.split('\u0000');
    await completeChapter(w!, Number(ch)).catch((e) => log.error(`stitch ${w} ch ${ch}`, e));
  }
}
const touchKey = (c: ChunkRow) => `${c.work_id}\u0000${c.chapter}`;

async function processBatch(b: { id: string; created_at: number }, failed: string | null, output: Response | null) {
  const chunks = db.prepare(`SELECT work_id, chapter, seq, request, chars, attempts FROM tts_chunks WHERE batch_id = ? AND status = 'sent'`).all(b.id) as unknown as ChunkRow[];
  const byKey = new Map(chunks.map((c) => [chunkKey(c.work_id, c.chapter, c.seq), c]));
  const byText = new Map(chunks.map((c) => [(JSON.parse(c.request) as TtsRequest).contents[0]!.parts.map((p) => p.text).join('\n'), c]));
  const seen = new Set<ChunkRow>();
  let cost = 0;
  const touched = new Set<string>();
  if (!failed && output) {
    for await (const line of lines(output)) {
      let out;
      try {
        out = parseOutputLine(line);
      } catch {
        continue;
      }
      const c = (out.key && byKey.get(out.key)) || byText.get(out.text);
      if (!c || seen.has(c)) continue;
      seen.add(c);
      cost += costUsd(out.promptTokens, out.outputTokens, b.created_at);
      if (await storeOutput(c, c.attempts, out)) touched.add(touchKey(c));
    }
  }
  if (failed) {
    // The whole job failed: requeue without using up retries. Out of quota hands over to Vertex AI.
    for (const c of chunks) requeue(c, failed);
    if (ranOut(failed)) pauseGemini(failed);
    else kvSet('tts.pauseUntil', String(Date.now() + 3600_000));
    kvSet('tts.lastError', failed);
  } else {
    // Anything the job did not return goes back in the queue.
    for (const c of chunks) if (!seen.has(c)) retryOrFail(c.work_id, c.chapter, c.seq, c.attempts, 'missing from batch output');
  }
  db.prepare(`UPDATE tts_batches SET cost_usd = ?, finished_at = ?, error = ? WHERE id = ?`).run(cost, Date.now(), failed, b.id);
  await completeTouched(touched);
  log.info(`batch ${b.id} done: ${seen.size}/${chunks.length} returned, $${cost.toFixed(2)}`);
}

// ---------------- Vertex AI online (fallback) ----------------

let online: Promise<void> | null = null;
/** Resolves when the running online run (if any) has finished; for tests and shutdown. */
export const onlineSettled = () => online ?? Promise.resolve();

function startOnline(id: string, rows: ChunkRow[], est: number) {
  record(id, 'vertex-online', null, 'JOB_STATE_RUNNING', rows, est, null);
  log.info(`Vertex AI online run ${id}: ${rows.length} chunks, ~$${est.toFixed(2)}`);
  online = runOnline(id, rows)
    .catch((e) => log.error(`online run ${id}`, e))
    .finally(() => {
      online = null;
    });
}

async function runOnline(id: string, rows: ChunkRow[]) {
  const created = Date.now();
  const queue = [...rows];
  const touched = new Set<string>();
  let stop: string | null = null;
  let done = 0;
  let firstError: string | null = null;
  const addCost = db.prepare(`UPDATE tts_batches SET cost_usd = cost_usd + ? WHERE id = ?`);
  const worker = async () => {
    for (let c = queue.shift(); c && !stop; c = queue.shift()) {
      const req = JSON.parse(c.request) as TtsRequest;
      let out: ParsedOutput;
      try {
        out = parseOutputLine(JSON.stringify({ key: req.labels.bh_chunk, response: await vertexGenerate(req) }));
      } catch (e) {
        firstError ??= String(e).slice(0, 400);
        // Refused (billing, permissions, quota) or overloaded: the text is fine, try again later
        if (e instanceof ApiError && (e.status === 429 || e.status === 401 || e.status === 403 || e.status >= 500)) {
          requeue(c, String(e).slice(0, 300));
          if (e.status !== 500 && e.status !== 503) stop = String(e);
        } else retryOrFail(c.work_id, c.chapter, c.seq, c.attempts + 1, String(e).slice(0, 300));
        continue;
      }
      addCost.run(costUsd(out.promptTokens, out.outputTokens, created, true), id);
      if (await storeOutput(c, c.attempts + 1, out)) (touched.add(touchKey(c)), done++);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, config.tts.onlineConcurrency) }, worker));
  for (const c of queue) requeue(c, stop ?? 'not run');
  // Rate limited: slow down. Refused outright (billing, access): wait longer before asking again.
  if (stop) kvSet('tts.pauseUntil', String(Date.now() + (/HTTP (401|403)/.test(stop) ? 60 : 10) * 60_000));
  if (firstError) log.warn(`online run ${id}: ${firstError}`);
  db.prepare(`UPDATE tts_batches SET state = 'JOB_STATE_SUCCEEDED', finished_at = ?, error = ? WHERE id = ?`).run(Date.now(), stop, id);
  await completeTouched(touched);
  const cost = (db.prepare('SELECT cost_usd FROM tts_batches WHERE id = ?').get(id) as { cost_usd: number }).cost_usd;
  log.info(`online run ${id} done: ${done}/${rows.length} chunks, $${cost.toFixed(2)}`);
}

/** Stitch and upload a chapter once all its chunks are in; publish the book when all chapters are. */
export async function completeChapter(workId: string, chapter: number) {
  if (db.prepare('SELECT 1 FROM tts_tracks WHERE work_id = ? AND chapter = ?').get(workId, chapter)) return;
  const rows = db.prepare('SELECT seq, status FROM tts_chunks WHERE work_id = ? AND chapter = ? ORDER BY seq').all(workId, chapter) as { seq: number; status: string }[];
  if (!rows.length || rows.some((r) => r.status !== 'done')) return;
  const files = rows.map((r) => partFile(workId, chapter, r.seq));
  const missing = files.findIndex((f) => !existsSync(f));
  if (missing >= 0) {
    // Lost part (volume wiped): synthesize it again.
    db.prepare(`UPDATE tts_chunks SET status = 'pending', batch_id = NULL WHERE work_id = ? AND chapter = ? AND seq = ?`).run(workId, chapter, rows[missing]!.seq);
    return;
  }
  const { mp3, seconds } = await stitchParts(files);
  const object = `audio/${slug(workId)}/${pad(chapter)}.mp3`;
  await upload(object, mp3, 'audio/mpeg', 'public, max-age=31536000, immutable');
  db.prepare('INSERT OR REPLACE INTO tts_tracks (work_id, chapter, object, seconds, bytes) VALUES (?, ?, ?, ?, ?)').run(workId, chapter, object, seconds, mp3.length);
  for (const f of files) rmSync(f, { force: true });
  await publishIfComplete(workId);
}

export async function publishIfComplete(workId: string) {
  const w = db.prepare('SELECT * FROM tts_works WHERE id = ?').get(workId) as
    | { id: string; title: string; author: string | null; license: string; page_url: string | null; description: string | null; chapters: string; status: string }
    | undefined;
  if (!w || w.status === 'done') return;
  const chapters = JSON.parse(w.chapters) as Chapter[];
  const tracks = db.prepare('SELECT chapter, object, seconds FROM tts_tracks WHERE work_id = ? ORDER BY chapter').all(workId) as { chapter: number; object: string; seconds: number }[];
  const expected = new Set(chunkChapters(chapters).map((c) => c.chapter));
  if (tracks.length < expected.size) return;
  const list = tracks.map((t) => ({ title: chapters[t.chapter]?.title ?? `Kapitel ${t.chapter + 1}`, url: `tts://${t.object}`, duration: t.seconds }));
  const duration = list.reduce((n, t) => n + t.duration, 0);
  const cost = (db.prepare(`SELECT coalesce(sum(audio_tokens), 0) t, coalesce(sum(chars), 0) c FROM tts_chunks WHERE work_id = ?`).get(workId) as { t: number; c: number });
  tx(() => {
    db.prepare(
      `INSERT INTO free_books (id, source, title, author, reader, description, cover_url, page_url, license, duration, tracks, updated_at, removed_at)
       VALUES (?, 'ai', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(id) DO UPDATE SET tracks = excluded.tracks, duration = excluded.duration, updated_at = excluded.updated_at, removed_at = NULL`,
    ).run(`ai:${w.id}`, w.title, w.author, 'AI-stemme', w.description, w.page_url ?? '', w.license, duration, JSON.stringify(list), Date.now());
    db.prepare(`UPDATE tts_works SET status = 'done', done_at = ?, cost_usd = ?, error = NULL WHERE id = ?`).run(Date.now(), costUsd(cost.c / 3.5, cost.t), w.id);
  });
  log.info(`published ${w.title} (${Math.round(duration / 60)} min)`);
}

export async function poll() {
  const running = db.prepare(`SELECT id, job_name, created_at, provider, input_ref FROM tts_batches WHERE finished_at IS NULL`).all() as {
    id: string;
    job_name: string | null;
    created_at: number;
    provider: string;
    input_ref: string | null;
  }[];
  for (const b of running) {
    if (b.provider === 'vertex-online') {
      if (online) continue;
      // Interrupted by a restart: what finished is kept, the rest goes back in the queue.
      const left = db.prepare(`SELECT work_id, chapter, seq FROM tts_chunks WHERE batch_id = ? AND status = 'sent'`).all(b.id) as { work_id: string; chapter: number; seq: number }[];
      for (const c of left) requeue(c, 'interrupted');
      db.prepare(`UPDATE tts_batches SET finished_at = ?, error = 'interrupted' WHERE id = ?`).run(Date.now(), b.id);
      continue;
    }
    if (b.provider !== 'gemini' || !b.job_name) {
      await processBatch(b, 'job was not created', null);
      continue;
    }
    const job = await geminiBatchGet(b.job_name);
    const state = String(job.state ?? 'UNKNOWN');
    db.prepare('UPDATE tts_batches SET state = ? WHERE id = ?').run(state, b.id);
    if (!TERMINAL.has(state)) continue;
    const outFile = job.dest?.fileName ?? null;
    let failed = state === 'JOB_STATE_SUCCEEDED' || state === 'JOB_STATE_PARTIALLY_SUCCEEDED' ? null : `${state}: ${job.error?.message ?? ''}`.slice(0, 300);
    if (!failed && !outFile) failed = `${state}: no output file`;
    await processBatch(b, failed, failed ? null : await geminiDownload(outFile!));
    if (b.input_ref) await geminiDelete(b.input_ref);
    if (outFile) await geminiDelete(outFile);
  }
}

/** After a restart: stitch chapters whose parts are all in, publish complete books. */
async function resume() {
  const open = db
    .prepare(`SELECT DISTINCT c.work_id, c.chapter FROM tts_chunks c LEFT JOIN tts_tracks t USING (work_id, chapter) WHERE t.object IS NULL AND c.status = 'done'`)
    .all() as { work_id: string; chapter: number }[];
  for (const o of open) await completeChapter(o.work_id, o.chapter).catch((e) => log.error(`resume ${o.work_id}`, e));
}

// ---------------- job and status ----------------

let busy = false;
export async function tick() {
  if (busy || !ensureCredentials()) return;
  busy = true;
  try {
    const last = JSON.parse(kvGet('tts.lastImport') ?? 'null') as { at: number } | null;
    if (!last || Date.now() - last.at > IMPORT_EVERY) await importSources();
    await poll();
    await resume();
    if (Date.now() > Number(kvGet('tts.pauseUntil') ?? 0)) {
      plan();
      await submit();
    }
  } catch (e) {
    log.error('tick failed', e);
    kvSet('tts.lastError', String(e).slice(0, 500));
  } finally {
    busy = false;
  }
}

export function startTtsJob() {
  if (!config.jobs.tts || !ensureCredentials()) {
    log.info('AI audiobooks off (needs GOOGLE_CLOUD_PROJECT, TTS_GCS_BUCKET and credentials)');
    return;
  }
  (async () => {
    await sleep(60_000);
    for (;;) {
      await tick();
      await sleep(5 * 60_000);
    }
  })();
}

export function ttsStatus() {
  const works = Object.fromEntries((db.prepare('SELECT status, count(*) n, sum(chars) c FROM tts_works GROUP BY status').all() as { status: string; n: number; c: number }[]).map((r) => [r.status, { books: r.n, hours: Math.round(r.c / 14 / 360) / 10 }]));
  const chunks = Object.fromEntries((db.prepare('SELECT status, count(*) n FROM tts_chunks GROUP BY status').all() as { status: string; n: number }[]).map((r) => [r.status, r.n]));
  const spent = (db.prepare('SELECT coalesce(sum(cost_usd), 0) v FROM tts_batches WHERE finished_at IS NOT NULL').get() as { v: number }).v;
  const running = db.prepare('SELECT id, state, chunks, est_usd, created_at FROM tts_batches WHERE finished_at IS NULL').all();
  const next = db.prepare(`SELECT w.title, w.author, w.published FROM tts_works w WHERE w.status IN ('new', 'queued') ORDER BY ${PRIORITY} LIMIT 5`).all();
  return {
    enabled: ensureCredentials(),
    budgetUsd: config.tts.budgetUsd,
    spentUsd: Math.round(spent * 100) / 100,
    committedUsd: Math.round(committedUsd() * 100) / 100,
    works,
    chunks,
    running,
    next,
    lastImport: JSON.parse(kvGet('tts.lastImport') ?? 'null'),
    lastError: kvGet('tts.lastError') || null,
    provider: !config.tts.geminiApiKey ? 'vertex-online' : geminiPaused() ? 'vertex-online (Gemini API paused)' : 'gemini',
    geminiPausedUntil: geminiPaused() ? new Date(Number(kvGet('tts.geminiPausedUntil'))).toISOString() : null,
    geminiReason: kvGet('tts.geminiReason') || null,
  };
}
