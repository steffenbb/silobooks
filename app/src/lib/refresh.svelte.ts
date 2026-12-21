import { invalidate } from './api.ts';
import { loadProgress } from './progress.svelte.ts';

/** Bumped to load the current screen afresh (pull to refresh). */
export const refresh = $state({ n: 0 });

export async function refreshAll() {
  invalidate('');
  await loadProgress(true).catch(() => {});
  refresh.n++;
}

/**
 * Back in the app after a while (you may have listened or read elsewhere): load the lists
 * again, so "I gang" and progress are current. Home and My books redraw in place.
 */
let hiddenAt = 0;
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      return;
    }
    if (!hiddenAt || Date.now() - hiddenAt < 5 * 60_000 || !navigator.onLine) return;
    hiddenAt = 0;
    invalidate('');
    void loadProgress(true).catch(() => {});
    const path = location.pathname;
    if (path === '/' || path === '/library') refresh.n++;
  });
}
