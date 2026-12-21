<script lang="ts" module>
  /** The last image shown for each book, so a bigger cover opening elsewhere starts from it at once. */
  const shown = new Map<string, string>();
</script>

<script lang="ts">
  import { coverUrl } from '../lib/api.ts';
  import { getDownload } from '../lib/downloads.svelte.ts';

  let {
    id,
    src = undefined,
    title = '',
    size = 400,
    class: cls = '',
    rounded = 'rounded-2xl',
    vt = undefined,
    eager = false,
  }: { id?: string; src?: string; title?: string; size?: number; class?: string; rounded?: string; vt?: string; eager?: boolean } = $props();

  let local = $state<string | null>(null);
  const url = $derived(local ?? src ?? (id ? coverUrl(id, size) : ''));
  let loaded = $state(false);
  /** Already in the browser's cache when it appeared: show it at once, no fade. */
  let instant = $state(false);
  const key = $derived(id ?? src ?? '');
  const low = $derived(key && shown.get(key) !== url ? shown.get(key) : undefined);
  function ready(img: HTMLImageElement) {
    if (img.complete && img.naturalWidth) {
      instant = true;
      loaded = true;
      if (key) shown.set(key, url);
    }
  }
  function onload() {
    loaded = true;
    if (key) shown.set(key, url);
  }
  let failed = $state(false);
  /** E-book covers are tall; the frames they sit in are mostly square. */
  const portrait = $derived(!!id && id.startsWith('eb-') && !/aspect-\[2\/3\]/.test(cls));

  /** Offline (or a cover that will not load): use the copy stored with the download, if any. */
  async function fallback() {
    if (local || !id) return void (failed = true);
    const dl = await getDownload(id).catch(() => undefined);
    if (dl?.cover) local = URL.createObjectURL(dl.cover);
    else failed = true;
  }
  $effect(() => () => {
    if (local) URL.revokeObjectURL(local);
  });
  const initials = $derived(
    title
      .split(/\s+/)
      .filter((w) => /^[\p{L}\d]/u.test(w))
      .slice(0, 2)
      .map((w) => w[0])
      .join('')
      .toUpperCase(),
  );
</script>

<div
  class="relative overflow-hidden bg-ink-800 {rounded} {cls}"
  style:view-transition-name={vt}
  data-cover={key || undefined}
  data-vt={vt ? '' : undefined}
  style="box-shadow: 0 1px 0 rgb(255 255 255 / 0.06) inset, 0 18px 40px -18px rgb(0 0 0 / 0.8);"
>
  {#if !loaded && !failed}
    {#if low}
      <img src={low} alt="" aria-hidden="true" draggable="false" class="absolute inset-0 h-full w-full {portrait ? 'object-contain' : 'object-cover'}" />
    {:else}
      <div class="skeleton absolute inset-0"></div>
    {/if}
  {/if}
  {#if failed || !url}
    <div class="absolute inset-0 grid place-items-center ember-gradient">
      <span class="font-display text-3xl font-semibold text-ink-950/80">{initials || '♪'}</span>
    </div>
  {:else}
    {#if portrait}
      <!-- An e-book's tall cover in a square frame: all of it, on a blur of itself. -->
      <img src={url} alt="" aria-hidden="true" loading={eager ? 'eager' : 'lazy'} decoding="async" draggable="false" class="absolute inset-0 h-full w-full scale-125 object-cover opacity-60 blur-xl saturate-150" />
    {/if}
    <img
      src={url}
      alt=""
      loading={eager ? 'eager' : 'lazy'}
      fetchpriority={eager ? 'high' : 'auto'}
      decoding="async"
      draggable="false"
      class="absolute inset-0 h-full w-full {portrait ? 'object-contain drop-shadow-[0_6px_14px_rgb(0_0_0/0.55)]' : 'object-cover'} {instant ? '' : 'transition-opacity duration-500'} {loaded ? 'opacity-100' : 'opacity-0'}"
      {@attach ready}
      {onload}
      onerror={fallback}
    />
  {/if}
  <div class="pointer-events-none absolute inset-0 {rounded}" style="box-shadow: inset 0 0 0 1px rgb(255 255 255 / 0.07);"></div>
</div>
