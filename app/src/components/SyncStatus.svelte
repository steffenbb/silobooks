<script lang="ts">
  import { onMount } from 'svelte';
  import { idb } from '../lib/store.ts';
  import { flushOutbox } from '../lib/player.svelte.ts';
  import { flushPlaces, unsentPlaces } from '../lib/ebookPlace.ts';
  import { canBackground, downloads } from '../lib/downloads.svelte.ts';
  import { push, pushSupported } from '../lib/push.svelte.ts';
  import { net } from '../lib/net.svelte.ts';
  import { t, i18n } from '../lib/i18n.svelte.ts';
  import { buzz } from '../lib/haptics.ts';
  import { RefreshCw } from '@lucide/svelte';

  // What is waiting to be sent, and what this device can do: the answer to "why didn't it sync?".
  let sessions = $state(0);
  let places = $state(0);
  let syncedAt = $state(0);
  let busy = $state(false);

  async function count() {
    sessions = (await (await idb()).getAll('outbox').catch(() => [])).length;
    places = unsentPlaces();
    syncedAt = Number(localStorage.getItem('bh.syncedAt')) || 0;
  }
  onMount(() => void count());

  async function sendNow() {
    busy = true;
    buzz('light');
    await Promise.all([flushOutbox(), flushPlaces()]).catch(() => undefined);
    await count();
    busy = false;
    buzz(sessions + places ? 'warning' : 'success');
  }

  const ago = $derived.by(() => {
    if (!syncedAt) return t('sync.never');
    const min = Math.round((Date.now() - syncedAt) / 60_000);
    if (min < 1) return t('sync.justNow');
    if (min < 60) return t('sync.minAgo', { n: min });
    return new Intl.DateTimeFormat(i18n.locale === 'da' ? 'da-DK' : 'en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(syncedAt);
  });
  const yes = (v: boolean) => (v ? t('sync.yes') : t('sync.no'));
  const rows = $derived([
    [t('sync.last'), ago],
    [t('sync.waiting'), sessions + places ? t('sync.waitingN', { n: sessions + places }) : t('sync.none')],
    [t('sync.connection'), net.online ? t('sync.online') : t('sync.offline')],
    [t('sync.downloads'), String(Object.values(downloads.map).filter((d) => d.status === 'done').length)],
    [t('sync.background'), yes(canBackground())],
    [t('sync.push'), pushSupported() ? yes(push.on) : t('sync.unsupported')],
  ]);
</script>

<div class="px-4 py-3">
  <dl class="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1.5 text-small">
    {#each rows as [k, v] (k)}
      <dt class="text-cream-400">{k}</dt>
      <dd class="text-right text-cream-100 tabular-nums">{v}</dd>
    {/each}
  </dl>
  {#if sessions + places}
    <button class="mt-3 flex min-h-9 items-center gap-2 rounded-full bg-cream-50/10 px-3.5 py-1.5 text-small font-semibold active:scale-95 disabled:opacity-50" onclick={sendNow} disabled={busy || !net.online}>
      <RefreshCw size={14} class={busy ? 'animate-spin' : ''} />{t('sync.sendNow')}
    </button>
  {/if}
</div>
