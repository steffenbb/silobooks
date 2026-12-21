import { toast } from './toast.svelte.ts';
import { t } from './i18n.svelte.ts';

/** Share a page of the app (or a passage) with the phone's share sheet; elsewhere copy the link. */
export async function share(opts: { title: string; text?: string; path?: string }) {
  const url = opts.path ? new URL(opts.path, location.origin).href : undefined;
  const data = { title: opts.title, text: opts.text, url };
  try {
    if (navigator.share && (!navigator.canShare || navigator.canShare(data))) {
      await navigator.share(data);
      return;
    }
  } catch (e) {
    if ((e as Error).name === 'AbortError') return;
  }
  try {
    await navigator.clipboard.writeText([opts.text, url].filter(Boolean).join('\n'));
    toast(t('share.copied'), 'check');
  } catch {
    toast(t('common.error'), 'error');
  }
}
