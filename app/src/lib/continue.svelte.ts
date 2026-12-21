/**
 * Taking a book off "Continue" / "I gang". It stays off until the reader plays or
 * reads on: anything with newer progress than when it was hidden comes back.
 * Audiobooks also get Silo's own flag, so other Silo apps agree.
 */
import { abs, api, invalidate } from './api.ts';
import { progress } from './progress.svelte.ts';
import { toast } from './toast.svelte.ts';
import { t } from './i18n.svelte.ts';

const KEY = 'bh.continue.hidden';
export const hidden = $state<{ map: Record<string, number> }>({
  map: (() => {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, number>;
    } catch {
      return {};
    }
  })(),
});
const keep = () => localStorage.setItem(KEY, JSON.stringify(hidden.map));

/** Merge what the server knows (newest wins per book). */
export function applyHidden(server: Record<string, number>) {
  hidden.map = { ...server, ...Object.fromEntries(Object.entries(hidden.map).filter(([id, at]) => (server[id] ?? 0) < at)) };
  keep();
}

export function loadHidden() {
  api
    .get<{ hidden: Record<string, number> }>('/api/continue/hidden')
    .then((r) => applyHidden(r.hidden))
    .catch(() => {});
}

/** Is this book (with progress last moved at `at`) taken off the list? */
export const isHidden = (id: string, at: number) => (hidden.map[id] ?? 0) >= at;

export async function hideFromContinue(id: string) {
  hidden.map = { ...hidden.map, [id]: Date.now() };
  keep();
  const p = progress.map[id];
  if (p?.id) {
    p.hideFromContinueListening = true;
    abs.get(`/api/me/progress/${encodeURIComponent(p.id)}/remove-from-continue-listening`).catch(() => {});
  }
  invalidate('home.');
  invalidate('lib.reading');
  try {
    await api.put(`/api/continue/hidden/${encodeURIComponent(id)}`);
    toast(t('continue.removed'), 'check', 4000, { label: t('common.undo'), run: () => showInContinue(id) });
  } catch {
    toast(t('common.error'), 'error');
  }
}

/** Undo taking a book off the list. */
export async function showInContinue(id: string) {
  const { [id]: _, ...rest } = hidden.map;
  hidden.map = rest;
  keep();
  const p = progress.map[id];
  if (p) p.hideFromContinueListening = false;
  invalidate('home.');
  invalidate('lib.reading');
  await api.del(`/api/continue/hidden/${encodeURIComponent(id)}`).catch(() => {});
}
