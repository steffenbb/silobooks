/**
 * End to end with Cloud Storage, the Gemini API and Vertex AI mocked: a book is
 * queued, submitted as a Gemini API batch, the "model" answers with WAV audio,
 * chapters are stitched to MP3, and the book lands on the free shelf with
 * tts:// tracks. When the Gemini API runs out, Vertex AI online takes over.
 * Run with --experimental-test-module-mocks (see package.json).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'bh-pipe-'));
process.env.GOOGLE_CLOUD_PROJECT = 'test-project';
process.env.TTS_GCS_BUCKET = 'test-bucket';
process.env.TTS_BUDGET_USD = '5';
process.env.TTS_BATCH_CHUNKS = '50';
process.env.TTS_ONLINE_CHUNKS = '50';
process.env.GEMINI_API_KEY = 'test-key';

class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const objects = new Map<string, Buffer>(); // Cloud Storage
const files = new Map<string, string>(); // Gemini Files API
const jobs = new Map<string, { state: string; src: string; out: string }>();
const probes: unknown[] = [];
let probeFails: ((body: { contents: { parts: { speechMetadata?: unknown }[] }[] }) => Error | null) = () => null;
let createFails: Error | null = null;
let vertexCalls = 0;

const audioResponse = () => ({
  candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: wav(0.5).toString('base64') } }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 12 },
});

mock.module('../src/tts/gcp.ts', {
  namedExports: {
    ApiError,
    ensureCredentials: () => true,
    upload: async (name: string, body: Uint8Array | string) => void objects.set(name, Buffer.from(body)),
    stream: async (name: string) => new Response(objects.has(name) ? new Uint8Array(objects.get(name)!) : null, { status: objects.has(name) ? 200 : 404 }),
    vertexGenerate: async () => (vertexCalls++, audioResponse()),
    geminiGenerate: async (body: { contents: { parts: { speechMetadata?: unknown }[] }[] }) => {
      probes.push(body);
      const e = probeFails(body);
      if (e) throw e;
      return audioResponse();
    },
    geminiUpload: async (displayName: string, jsonl: string) => {
      const name = `files/${displayName}`;
      files.set(name, jsonl);
      return name;
    },
    geminiBatchCreate: async (file: string) => {
      if (createFails) throw createFails;
      const name = `batches/${jobs.size + 1}`;
      jobs.set(name, { state: 'JOB_STATE_RUNNING', src: file, out: `files/out-${jobs.size + 1}` });
      return { name, state: 'JOB_STATE_PENDING' };
    },
    geminiBatchGet: async (name: string) => {
      const j = jobs.get(name)!;
      return { state: j.state, dest: { fileName: j.out } };
    },
    geminiDownload: async (file: string) => new Response(files.get(file) ?? ''),
    geminiDelete: async (file: string) => void files.delete(file),
  },
});

const wav = (seconds: number) => {
  const n = Math.round(24000 * seconds);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin(i / 20) * 2000), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(24000, 24);
  h.writeUInt32LE(48000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
};

/** Pretend to be the Gemini API: finish each running job and write its responses file. */
function finishJobs(failKey?: string) {
  for (const job of jobs.values()) {
    if (job.state !== 'JOB_STATE_RUNNING') continue;
    const input = files.get(job.src)!.trim().split('\n');
    const out = input
      .map((l) => JSON.parse(l) as { key: string })
      .filter((l) => l.key !== failKey)
      .map((l) => JSON.stringify({ key: l.key, response: audioResponse() }));
    files.set(job.out, out.join('\n') + '\n');
    job.state = 'JOB_STATE_SUCCEEDED';
  }
}

const para = (n: number) => Array.from({ length: n }, (_, i) => `ord${i}`).join(' ') + '.';

const { db, kvGet } = await import('../src/db.ts');
const pipeline = await import('../src/tts/pipeline.ts');

test('a book goes from text to published chapters, newest first, within budget', async (t) => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  } catch {
    t.skip('no ffmpeg');
    return;
  }
  const chapters = (n: number) => Array.from({ length: n }, (_, i) => ({ title: `Kapitel ${i + 1}`, segments: [{ text: `Kapitel ${i + 1}.` }, { text: para(900) }, { text: para(900) }] }));
  const base = { source: 'adl' as const, license: 'test', pageUrl: null, description: null };
  pipeline.insertWork({ ...base, id: 'adl:old:1', title: 'Gammel', author: 'A', authorDied: 1850, published: 1840, chapters: chapters(2) });
  pipeline.insertWork({ ...base, id: 'adl:new:1', title: 'Ny', author: 'B', authorDied: 1938, published: 1936, chapters: chapters(2) });
  pipeline.insertWork({ ...base, id: 'adl:huge:1', title: 'Kæmpe', author: 'C', authorDied: 1900, published: 1890, chapters: chapters(400) });

  pipeline.plan();
  const queued = db.prepare(`SELECT id FROM tts_works WHERE status = 'queued'`).all() as { id: string }[];
  // Newest first; the huge book does not fit in the $5 budget, and the old one waits behind it.
  assert.deepEqual(queued.map((r) => r.id), ['adl:new:1']);

  await pipeline.submit();
  const sent = db.prepare(`SELECT count(*) n FROM tts_chunks WHERE status = 'sent'`).get() as { n: number };
  assert.ok(sent.n > 0);
  assert.equal(probes.length, 1, 'the key was checked once');
  const input = [...files.keys()][0]!;
  const firstLine = JSON.parse(files.get(input)!.split('\n')[0]!) as { key: string; request: { labels?: unknown; contents: { parts: { speechMetadata?: unknown }[] }[]; generationConfig: { responseModalities: string[] } } };
  assert.deepEqual(firstLine.request.generationConfig.responseModalities, ['AUDIO']);
  assert.equal(firstLine.request.labels, undefined);
  assert.ok(firstLine.request.contents[0]!.parts[0]!.speechMetadata);

  // One chunk comes back missing: it is retried in the next batch.
  finishJobs(firstLine.key);
  await pipeline.poll();
  assert.equal((db.prepare(`SELECT count(*) n FROM tts_chunks WHERE status = 'pending'`).get() as { n: number }).n, 1);
  assert.equal((db.prepare(`SELECT status FROM tts_works WHERE id = 'adl:new:1'`).get() as { status: string }).status, 'queued');
  assert.equal(files.size, 0, 'input and output files deleted');

  await pipeline.submit();
  finishJobs();
  await pipeline.poll();

  const book = db.prepare(`SELECT * FROM free_books WHERE id = 'ai:adl:new:1'`).get() as { source: string; tracks: string; duration: number } | undefined;
  assert.ok(book, 'published');
  assert.equal(book.source, 'ai');
  const tracks = JSON.parse(book.tracks) as { title: string; url: string; duration: number }[];
  assert.deepEqual(tracks.map((x) => x.title), ['Kapitel 1', 'Kapitel 2']);
  for (const tr of tracks) {
    assert.match(tr.url, /^tts:\/\/audio\/adl-new-1\/00\d\.mp3$/);
    assert.ok(objects.get(tr.url.slice('tts://'.length))!.length > 1000, 'mp3 uploaded');
    assert.ok(tr.duration > 0.5);
  }
  const status = pipeline.ttsStatus();
  assert.equal(status.works.done?.books, 1);
  assert.ok(status.spentUsd >= 0);
  assert.equal(status.provider, 'gemini');
  assert.equal(vertexCalls, 0);
});

const pending = () => (db.prepare(`SELECT count(*) n FROM tts_chunks WHERE status = 'pending'`).get() as { n: number }).n;
const requeueOne = () => db.prepare(`UPDATE tts_chunks SET status = 'pending', attempts = 0 WHERE rowid = (SELECT min(rowid) FROM tts_chunks)`).run();

test('a refused batch job leaves no input file behind and pauses the queue', async () => {
  requeueOne();
  createFails = new ApiError('HTTP 400 bad request', 400);
  await assert.rejects(pipeline.submit(), /bad request/);
  createFails = null;
  assert.equal(files.size, 0, 'input removed');
  assert.ok(Number(kvGet('tts.pauseUntil')) > Date.now(), 'paused');
  assert.equal(pending(), 1, 'chunk still pending');
  assert.equal(pipeline.ttsStatus().provider, 'gemini', 'a bad request is not running out');
});

test('without speechMetadata support the Gemini API still gets text and voice', async () => {
  pipeline.resetProvider();
  probeFails = (body) => (body.contents[0]!.parts[0]!.speechMetadata ? new ApiError('HTTP 400 Unknown name "speechMetadata"', 400) : null);
  await pipeline.submit();
  probeFails = () => null;
  const job = [...jobs.values()].at(-1)!;
  const line = JSON.parse(files.get(job.src)!.split('\n')[0]!) as { request: { contents: { parts: object[] }[] } };
  assert.deepEqual(Object.keys(line.request.contents[0]!.parts[0]!), ['text']);
  finishJobs();
  await pipeline.poll();
  assert.equal(pending(), 0);
});

test('when the Gemini API runs out, Vertex AI online takes over at twice the price', async () => {
  requeueOne();
  requeueOne();
  db.prepare(`UPDATE tts_chunks SET status = 'pending', attempts = 0 WHERE rowid = (SELECT max(rowid) FROM tts_chunks WHERE status = 'done')`).run();
  assert.equal(pending(), 2);
  createFails = new ApiError('HTTP 429 RESOURCE_EXHAUSTED: quota exceeded', 429);
  await pipeline.submit(); // refused: hands over, nothing thrown
  createFails = null;
  assert.match(pipeline.ttsStatus().provider, /vertex-online/);
  assert.equal(pending(), 2);

  await pipeline.submit();
  await pipeline.onlineSettled();
  assert.equal(vertexCalls, 2);
  assert.equal(pending(), 0);
  const b = db.prepare(`SELECT provider, cost_usd, finished_at FROM tts_batches ORDER BY created_at DESC LIMIT 1`).get() as { provider: string; cost_usd: number; finished_at: number };
  assert.equal(b.provider, 'vertex-online');
  assert.ok(b.finished_at);
  // 2 chunks x (100 in, 12 out) at online prices.
  const at = Date.now() < Date.UTC(2027, 0, 1) ? { i: 0.5, o: 9 } : { i: 1, o: 18 };
  assert.ok(Math.abs(b.cost_usd - (2 * (100 * at.i + 12 * at.o)) / 1e6) < 1e-9);
  assert.ok(pipeline.ranOut(new Error('Your prepayment credits are depleted')));
  assert.ok(pipeline.ranOut(new ApiError('HTTP 402 {}', 402)));
  assert.ok(!pipeline.ranOut(new ApiError('HTTP 400 bad request', 400)));
});

test('queued chunks wait once the budget is reached, whatever they were queued at', async () => {
  const { config } = await import('../src/config.ts');
  const before = config.tts.budgetUsd;
  const spent = (db.prepare(`SELECT coalesce(sum(cost_usd), 0) v FROM tts_batches`).get() as { v: number }).v;
  requeueOne();
  config.tts.budgetUsd = spent + 1e-7; // no room for even one chunk
  const calls = vertexCalls;
  await pipeline.submit();
  await pipeline.onlineSettled();
  assert.equal(vertexCalls, calls, 'nothing sent');
  assert.equal(pending(), 1);
  config.tts.budgetUsd = before;
  await pipeline.submit();
  await pipeline.onlineSettled();
  assert.equal(pending(), 0);
});
