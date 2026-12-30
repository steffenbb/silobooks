import { openDB, type DBSchema, type IDBPDatabase } from 'idb';

export const CHUNK = 4 * 1024 * 1024;
export const AUDIO_CACHE = 'bh-audio-v1';

export interface DlFile {
  url: string; // remote URL (relay)
  size: number;
  mime: string;
  chunks: number;
  done: number[]; // finished chunk indexes
  title?: string;
  duration?: number | null;
}

export interface Download {
  id: string; // abs item id or free book id
  kind: 'abs' | 'free';
  title: string;
  author: string | null;
  status: 'queued' | 'downloading' | 'paused' | 'done' | 'error';
  error?: string;
  files: DlFile[];
  bytesTotal: number;
  bytesDone: number;
  createdAt: number;
  cover?: Blob;
  /** Snapshot of the book for offline use (ABS expanded item or free book). */
  item: unknown;
  chapters?: { start: number; end: number; title: string }[];
  /** Being fetched by the browser in the background (the service worker stores it when done). */
  bg?: boolean;
  /** Texts for the service worker's notifications, in the reader's language. */
  notify?: { done: string; failed: string; body: string; url: string };
}

export interface OutboxSession {
  id: string;
  libraryItemId: string;
  body: Record<string, unknown>;
  updatedAt: number;
}

export interface LocalProgress {
  id: string;
  currentTime: number;
  duration: number;
  isFinished: boolean;
  updatedAt: number;
  track?: number;
}

interface Schema extends DBSchema {
  downloads: { key: string; value: Download };
  outbox: { key: string; value: OutboxSession };
  progress: { key: string; value: LocalProgress };
}

let dbp: Promise<IDBPDatabase<Schema>> | null = null;
export function idb() {
  dbp ??= openDB<Schema>('lantern-books', 1, {
    upgrade(db) {
      db.createObjectStore('downloads', { keyPath: 'id' });
      db.createObjectStore('outbox', { keyPath: 'id' });
      db.createObjectStore('progress', { keyPath: 'id' });
    },
  });
  return dbp;
}

export const chunkKey = (id: string, file: number, chunk: number) => `/offline-chunk/${encodeURIComponent(id)}/${file}/${chunk}`;
export const offlineUrl = (id: string, file: number) => `/offline/${encodeURIComponent(id)}/${file}`;
