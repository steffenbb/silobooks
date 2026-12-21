/**
 * "Up next": audiobooks to play when the current one ends, kept on this device.
 * With nothing queued, the next book in the series is offered instead.
 */
import { api } from './api.ts';
import { toast } from './toast.svelte.ts';
import { t } from './i18n.svelte.ts';
import type { BookCard } from './types.ts';

export interface QueueItem {
  id: string;
  title: string;
  author: string | null;
}

const KEY = 'bh.queue';
const read = (): QueueItem[] => {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '[]') as QueueItem[];
  } catch {
    return [];
  }
};

export const queue = $state<{ items: QueueItem[]; next: BookCard | null; nextFor: string | null; offer: BookCard | null }>({ items: read(), next: null, nextFor: null, offer: null });
const keep = () => localStorage.setItem(KEY, JSON.stringify(queue.items));

export const inQueue = (id: string) => queue.items.some((q) => q.id === id);

export function enqueue(b: QueueItem, first = false) {
  const rest = queue.items.filter((q) => q.id !== b.id);
  queue.items = first ? [b, ...rest] : [...rest, b];
  keep();
  toast(first ? t('queue.playNextDone', { title: b.title }) : t('queue.added', { title: b.title }), 'check', 2200);
}

export function dequeue(id: string) {
  queue.items = queue.items.filter((q) => q.id !== id);
  keep();
}

export function moveInQueue(id: string, by: -1 | 1) {
  const i = queue.items.findIndex((q) => q.id === id);
  const j = i + by;
  if (i < 0 || j < 0 || j >= queue.items.length) return;
  const list = [...queue.items];
  [list[i], list[j]] = [list[j]!, list[i]!];
  queue.items = list;
  keep();
}

export function clearQueue() {
  queue.items = [];
  keep();
}

/** Take the first book off the queue (skipping the one now playing). */
export function shiftQueue(current?: string): QueueItem | null {
  const list = queue.items.filter((q) => q.id !== current);
  const first = list[0] ?? null;
  queue.items = list.slice(1);
  keep();
  return first;
}

/** The next book in the series of `id`, if there is one you have not finished (cached per book). */
export async function nextInSeries(id: string): Promise<BookCard | null> {
  if (queue.nextFor === id) return queue.next;
  const r = await api.get<{ next: BookCard | null }>(`/api/books/${encodeURIComponent(id)}/next`).catch(() => ({ next: null }));
  queue.next = r.next;
  queue.nextFor = id;
  return r.next;
}
