import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (fallback === undefined) throw new Error(`Missing environment variable ${name}`);
    return fallback;
  }
  return v;
}

function flag(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

export const config = {
  port: Number(env('PORT', '8080')),
  /** Silo's Audiobookshelf-compatible endpoint. */
  absUrl: env('ABS_URL', process.env.NODE_ENV === 'production' ? undefined : 'https://abs.example.com').replace(/\/+$/, ''),
  dataDir: resolve(env('DATA_DIR', './data')),
  /** Folder with the built PWA (app/dist). */
  staticDir: resolve(env('STATIC_DIR', '../app/dist')),
  /** 32+ random bytes (hex or any string) used to encrypt stored Silo tokens. */
  secret: env('BOOKHYGGEREN_SECRET', process.env.NODE_ENV === 'production' ? undefined : 'dev-only-secret-change-me'),
  /** Mark cookies Secure (true behind HTTPS). */
  secureCookies: flag('SECURE_COOKIES', process.env.NODE_ENV === 'production'),
  jobs: {
    catalog: flag('JOB_CATALOG', true),
    enrich: flag('JOB_ENRICH', true),
    danish: flag('JOB_DANISH', true),
    freeShelf: flag('JOB_FREE_SHELF', true),
    trackhyggeren: flag('JOB_TRACKHYGGEREN', true),
    popularity: flag('JOB_POPULARITY', true),
    tts: flag('JOB_TTS', true),
    ebooks: flag('JOB_EBOOKS', true),
  },
  /** Silo's own address (API v2), where readers' login sessions open e-book files. */
  siloUrl: env('SILO_URL', '').replace(/\/+$/, ''),
  /** Whose Silo key (via TrackHyggeren) lists the e-book library for everyone. Defaults to the latest signed-in reader. */
  ebookSyncUser: env('EBOOK_SYNC_USER', ''),
  /** Danish time hour (0-23) for the nightly catalogue sync. */
  catalogSyncHour: Number(env('CATALOG_SYNC_HOUR', '4')),
  /** Seconds between background metadata lookups (Audible/Audnexus). */
  enrichIntervalSec: Number(env('ENRICH_INTERVAL_SEC', '1.2')),
  /** Seconds between Royal Danish Library lookups. */
  danishIntervalSec: Number(env('DANISH_INTERVAL_SEC', '1.5')),
  /** TrackHyggeren (Yamtrack fork) bridge for book progress. Optional. */
  trackhyggerenUrl: env('TRACKHYGGEREN_URL', '').replace(/\/+$/, ''),
  /** TrackHyggeren's public address, tried when the internal one does not answer. */
  trackhyggerenPublicUrl: env('TRACKHYGGEREN_PUBLIC_URL', '').replace(/\/+$/, ''),
  trackhyggerenSecret: env('TRACKHYGGEREN_BOOK_SECRET', ''),
  /** Public URL of this BookHyggeren instance (used in links, User-Agent and VAPID contact). */
  bookPublicUrl: env('BOOK_PUBLIC_URL', '').replace(/\/+$/, ''),
  /** Contact URL or mailto: for Web Push (VAPID). Defaults to BOOK_PUBLIC_URL or an example URL. */
  vapidSubject: env('VAPID_SUBJECT', env('BOOK_PUBLIC_URL', 'https://books.example.com')),
  userAgent: env('BOOK_USER_AGENT', env('BOOK_PUBLIC_URL', '') ? `BookHyggeren/1.0 (+${env('BOOK_PUBLIC_URL', '').replace(/\/+$/, '')})` : 'BookHyggeren/1.0'),
  /** AI-read Danish classics (Vertex AI Gemini TTS, see tts/). Off until a project and bucket are set. */
  tts: {
    project: env('GOOGLE_CLOUD_PROJECT', ''),
    /** Service account key JSON; written to a private temp file at boot. */
    credentialsJson: env('GOOGLE_CREDENTIALS_JSON', ''),
    bucket: env('TTS_GCS_BUCKET', '').replace(/^gs:\/\//, '').replace(/\/+$/, ''),
    model: env('TTS_MODEL', 'gemini-3.8-flash-tts'),
    location: env('TTS_LOCATION', 'global'),
    /** Hard cap on total spend in USD, counted from the token usage Vertex reports. */
    budgetUsd: Number(env('TTS_BUDGET_USD', '10')),
    /** Chunks per batch job and how many jobs may run at once. */
    batchChunks: Number(env('TTS_BATCH_CHUNKS', '400')),
    maxRunningBatches: Number(env('TTS_MAX_RUNNING', '2')),
    narratorVoice: env('TTS_NARRATOR_VOICE', 'Charon'),
    /** Gemini API key (AI Studio). Batches go there first; Vertex AI (online, twice the price) takes over when it runs out. */
    geminiApiKey: env('GEMINI_API_KEY', ''),
    /** Chunks per Vertex online run and how many requests it keeps in flight. */
    onlineChunks: Number(env('TTS_ONLINE_CHUNKS', '24')),
    onlineConcurrency: Number(env('TTS_ONLINE_CONCURRENCY', '4')),
  },
};

mkdirSync(config.dataDir, { recursive: true });
