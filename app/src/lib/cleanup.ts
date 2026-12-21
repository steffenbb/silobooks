import { settings } from './settings.svelte.ts';
import { listDownloads, removeDownload } from './downloads.svelte.ts';
import { progress, loadProgress } from './progress.svelte.ts';
import { toast } from './toast.svelte.ts';
import { t } from './i18n.svelte.ts';

/**
 * Finished books leave the device after the days chosen in Settings (off unless chosen),
 * so space is not kept for books you are done with. Never one that is playing.
 */
export async function removeFinishedDownloads(playingId?: string | null) {
  const days = settings.removeFinishedAfter;
  if (!days) return;
  await loadProgress();
  const cutoff = Date.now() - days * 86_400_000;
  const gone: string[] = [];
  for (const d of await listDownloads()) {
    if (d.kind !== 'abs' || d.status !== 'done' || d.id === playingId) continue;
    const p = progress.map[d.id];
    const at = p?.finishedAt ?? p?.lastUpdate ?? 0;
    if (p?.isFinished && at && at < cutoff) {
      await removeDownload(d.id);
      gone.push(d.title);
    }
  }
  if (gone.length) toast(t('downloads.autoRemoved', { n: gone.length }), 'check', 4000);
}
