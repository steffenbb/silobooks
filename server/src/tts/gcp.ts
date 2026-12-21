/**
 * Google Cloud access for the TTS pipeline: credentials, the Gen AI client
 * (Vertex AI, v1beta1), the Gemini API (batches with an AI Studio key) and a
 * small Cloud Storage client over the JSON API.
 *
 * The service account key comes from GOOGLE_CREDENTIALS_JSON (an environment
 * secret) and is written to a private temp file that GOOGLE_APPLICATION_CREDENTIALS
 * points at; it is never stored on the data volume or logged.
 */
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { GoogleAuth } from 'google-auth-library';
import { config } from '../config.ts';

let ready: boolean | null = null;

/** Make GOOGLE_APPLICATION_CREDENTIALS usable; false when TTS is not configured. */
export function ensureCredentials(): boolean {
  if (ready !== null) return ready;
  const c = config.tts;
  if (!c.project || !c.bucket) return (ready = false);
  if (c.credentialsJson && !process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    const dir = mkdtempSync(join(tmpdir(), 'gcp-'));
    const file = join(dir, 'key.json');
    writeFileSync(file, c.credentialsJson, { mode: 0o600 });
    chmodSync(dir, 0o700);
    process.env.GOOGLE_APPLICATION_CREDENTIALS = file;
  }
  process.env.GOOGLE_CLOUD_PROJECT ||= c.project;
  return (ready = !!process.env.GOOGLE_APPLICATION_CREDENTIALS);
}

let genai: GoogleGenAI | null = null;
export function genaiClient(): GoogleGenAI {
  // Vertex AI serves v1 and v1beta1; "v1beta" is a Gemini API name that 404s here.
  genai ??= new GoogleGenAI({ vertexai: true, project: config.tts.project, location: config.tts.location, apiVersion: 'v1beta1' });
  return genai;
}

/** An HTTP error from a Google API, with its status so callers can tell quota from bad requests. */
export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function postJson(url: string, headers: Record<string, string>, body: unknown): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(600_000),
  });
  const text = await res.text();
  if (!res.ok) throw new ApiError(`HTTP ${res.status} ${text.replace(/\s+/g, ' ').slice(0, 400)}`, res.status);
  return JSON.parse(text);
}

/** One online request to Vertex AI, sent exactly as stored (raw REST, so no field is dropped on the way). */
export async function vertexGenerate(body: unknown): Promise<unknown> {
  const { project, location, model } = config.tts;
  const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
  return postJson(`https://${host}/v1beta1/projects/${project}/locations/${location}/publishers/google/models/${model}:generateContent`, { Authorization: `Bearer ${await token()}` }, body);
}

// ---------------- Gemini API (AI Studio key) ----------------

const GEMINI = 'https://generativelanguage.googleapis.com';
let gemini: GoogleGenAI | null = null;
const geminiClient = () => (gemini ??= new GoogleGenAI({ apiKey: config.tts.geminiApiKey }));

/** One online request to the Gemini API (used to check the key and quota before a batch). */
export async function geminiGenerate(body: unknown): Promise<unknown> {
  return postJson(`${GEMINI}/v1beta/models/${config.tts.model}:generateContent`, { 'x-goog-api-key': config.tts.geminiApiKey }, body);
}

/** Upload a JSONL batch input to the Gemini Files API; returns the file name (files/...). */
export async function geminiUpload(displayName: string, jsonl: string): Promise<string> {
  const f = await geminiClient().files.upload({ file: new Blob([jsonl], { type: 'application/jsonl' }), config: { mimeType: 'jsonl', displayName } });
  if (!f.name) throw new Error('Gemini upload returned no file name');
  return f.name;
}

export async function geminiBatchCreate(file: string, displayName: string): Promise<{ name?: string; state?: string }> {
  return geminiClient().batches.create({ model: config.tts.model, src: file, config: { displayName } });
}

export async function geminiBatchGet(name: string): Promise<{ state?: string; error?: { message?: string }; dest?: { fileName?: string } }> {
  return geminiClient().batches.get({ name });
}

/** Stream a Gemini API file (batch output) without holding it in memory. */
export async function geminiDownload(file: string): Promise<Response> {
  const res = await fetch(`${GEMINI}/download/v1beta/${file}:download?alt=media`, { headers: { 'x-goog-api-key': config.tts.geminiApiKey }, signal: AbortSignal.timeout(3600_000) });
  if (!res.ok) throw new ApiError(`Gemini download ${file}: HTTP ${res.status} ${(await res.text()).replace(/\s+/g, ' ').slice(0, 300)}`, res.status);
  return res;
}

export async function geminiDelete(file: string) {
  await geminiClient().files.delete({ name: file }).catch(() => undefined);
}

// ---------------- Cloud Storage ----------------

let auth: GoogleAuth | null = null;
async function token(): Promise<string> {
  auth ??= new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
  const t = await auth.getAccessToken();
  if (!t) throw new Error('no Google access token');
  return t;
}

const API = 'https://storage.googleapis.com';
const enc = encodeURIComponent;

export const gsUri = (name: string) => `gs://${config.tts.bucket}/${name}`;

async function gcs(path: string, init: RequestInit = {}, ok = [200]): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${await token()}`);
  const res = await fetch(`${API}${path}`, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(300_000) });
  if (!ok.includes(res.status)) throw new Error(`GCS ${init.method ?? 'GET'} ${path.split('?')[0]}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res;
}

export async function upload(name: string, body: Uint8Array | string, contentType: string, cacheControl?: string) {
  const meta = { name, contentType, ...(cacheControl ? { cacheControl } : {}) };
  const boundary = `bh${Date.now()}`;
  const head = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`;
  const data = typeof body === 'string' ? Buffer.from(body) : Buffer.from(body);
  const payload = Buffer.concat([Buffer.from(head), data, Buffer.from(`\r\n--${boundary}--`)]);
  await gcs(`/upload/storage/v1/b/${enc(config.tts.bucket)}/o?uploadType=multipart`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body: payload,
  });
}

export async function list(prefix: string): Promise<{ name: string; size: number }[]> {
  const out: { name: string; size: number }[] = [];
  let page = '';
  do {
    const res = await gcs(`/storage/v1/b/${enc(config.tts.bucket)}/o?prefix=${enc(prefix)}&fields=items(name,size),nextPageToken${page ? `&pageToken=${enc(page)}` : ''}`);
    const j = (await res.json()) as { items?: { name: string; size: string }[]; nextPageToken?: string };
    for (const i of j.items ?? []) out.push({ name: i.name, size: Number(i.size) });
    page = j.nextPageToken ?? '';
  } while (page);
  return out;
}

export async function download(name: string): Promise<Buffer> {
  const res = await gcs(`/storage/v1/b/${enc(config.tts.bucket)}/o/${enc(name)}?alt=media`);
  return Buffer.from(await res.arrayBuffer());
}

/** Raw response for streaming to a listener, passing Range through. */
export async function stream(name: string, range?: string): Promise<Response> {
  return gcs(`/storage/v1/b/${enc(config.tts.bucket)}/o/${enc(name)}?alt=media`, { headers: range ? { Range: range } : {}, signal: AbortSignal.timeout(60_000) }, [200, 206, 404, 416]);
}

export async function remove(name: string) {
  await gcs(`/storage/v1/b/${enc(config.tts.bucket)}/o/${enc(name)}`, { method: 'DELETE' }, [204, 404]);
}

export async function removePrefix(prefix: string) {
  for (const o of await list(prefix)) await remove(o.name);
}
