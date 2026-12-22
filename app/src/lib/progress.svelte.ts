import { loadMe } from './api.ts';
import type { Progress } from './types.ts';

export const progress = $state<{ map: Record<string, Progress>; loaded: boolean }>({ map: {}, loaded: false });

let inflight: Promise<void> | null = null;
let lastMe: Awaited<ReturnType<typeof loadMe>> | null = null;
export function loadProgress(force = false) {
  if (inflight && !force) return inflight;
  inflight = (async () => {
    try {
      const me = await loadMe(force);
      if (me === lastMe && progress.loaded) return;
      lastMe = me;
      const map: Record<string, Progress> = {};
      for (const p of me.mediaProgress ?? []) map[p.libraryItemId] = p;
      progress.map = map;
      localStorage.setItem('bh.progress', JSON.stringify(map));
    } catch {
      if (!progress.loaded) progress.map = JSON.parse(localStorage.getItem('bh.progress') ?? '{}');
    } finally {
      progress.loaded = true;
      inflight = null;
    }
  })();
  return inflight;
}

export function inProgress(): Progress[] {
  return Object.values(progress.map)
    .filter((p) => !p.isFinished && !p.hideFromContinueListening && p.currentTime > 5)
    .sort((a, b) => b.lastUpdate - a.lastUpdate);
}
export function finished(): Progress[] {
  return Object.values(progress.map)
    .filter((p) => p.isFinished)
    .sort((a, b) => b.lastUpdate - a.lastUpdate);
}
