<script lang="ts">
  import { downloads, downloadAbs, downloadFree, pause, resume, removeDownload, askNotifications } from '../lib/downloads.svelte.ts';
  import { t } from '../lib/i18n.svelte.ts';
  import { haptic } from '../lib/haptics.ts';
  import { ArrowDownToLine, Check, Pause as PauseIcon, RotateCw, Trash2 } from '@lucide/svelte';

  let { id, start, compact = false }: { id: string; start: () => Promise<void>; compact?: boolean } = $props();
  const st = $derived(downloads.map[id]);
  let confirmRemove = $state(false);
  const R = 15;
  const C = 2 * Math.PI * R;

  async function click() {
    if (!st || st.status === 'error') {
      // Asked first, while the tap still counts as the reader's own (browsers require that).
      const asking = askNotifications();
      await asking;
      await start();
    }
    else if (st.status === 'downloading' || st.status === 'queued') await pause(id);
    else if (st.status === 'paused') await resume(id);
    else if (st.status === 'done') {
      if (confirmRemove) {
        await removeDownload(id);
        confirmRemove = false;
      } else {
        confirmRemove = true;
        setTimeout(() => (confirmRemove = false), 3000);
      }
    }
  }
  const label = $derived(
    !st || st.status === 'error'
      ? t('book.download')
      : st.status === 'done'
        ? confirmRemove
          ? t('book.removeDownload')
          : t('book.downloaded')
        : st.status === 'paused'
          ? t('book.paused')
          : st.status === 'queued'
            ? t('book.queued')
            : t('book.downloading', { pct: Math.round(st.progress * 100) }),
  );
</script>

<button
  {@attach haptic()}
  class="glass flex items-center gap-2.5 rounded-2xl text-sm font-semibold transition-transform active:scale-95 {compact ? 'h-12 w-12 justify-center' : 'px-4 py-3'} {confirmRemove ? 'text-red-300' : st?.status === 'done' ? 'text-ember-300' : 'text-cream-100'}"
  onclick={click}
  aria-label={label}
>
  <span class="relative grid h-6 w-6 place-items-center">
    {#if st && st.status !== 'done' && st.status !== 'error'}
      <svg class="absolute inset-0 -rotate-90" viewBox="0 0 36 36">
        <circle cx="18" cy="18" r={R} fill="none" stroke="currentColor" stroke-opacity="0.18" stroke-width="3" />
        <circle cx="18" cy="18" r={R} fill="none" stroke="var(--color-ember-400)" stroke-width="3" stroke-linecap="round" stroke-dasharray={C} stroke-dashoffset={C * (1 - st.progress)} class="transition-[stroke-dashoffset] duration-500" />
      </svg>
      {#if st.status === 'paused'}<RotateCw size={11} />{:else}<PauseIcon size={11} fill="currentColor" />{/if}
    {:else if st?.status === 'done'}
      {#if confirmRemove}<Trash2 size={18} />{:else}<Check size={19} strokeWidth={2.6} />{/if}
    {:else}
      <ArrowDownToLine size={19} />
    {/if}
  </span>
  {#if !compact}<span class="tabular-nums">{label}</span>{/if}
</button>
