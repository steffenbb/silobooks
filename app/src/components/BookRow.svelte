<script lang="ts">
  import Cover from './Cover.svelte';
  import ProgressBar from './ProgressBar.svelte';
  import { link } from '../lib/router.svelte.ts';
  import { formatDuration, t } from '../lib/i18n.svelte.ts';
  import { settings } from '../lib/settings.svelte.ts';
  import { downloads } from '../lib/downloads.svelte.ts';
  import { net } from '../lib/net.svelte.ts';
  import { haptic } from '../lib/haptics.ts';
  import { Headphones, CircleCheck, ArrowDownToLine, ChevronRight, Star, BookOpen } from '@lucide/svelte';
  import { compact, stars } from '../lib/versions.ts';
  import type { Rating } from '../lib/types.ts';
  import type { Snippet } from 'svelte';

  let {
    id,
    href = undefined,
    title,
    author = null,
    narrator = null,
    duration = null,
    progress = undefined,
    finished = false,
    danishTitle = null,
    coverSrc = undefined,
    index = 0,
    trailing = undefined,
    versions = 1,
    formats = [],
    seriesLabel = '',
    rating = null,
  }: {
    id: string;
    href?: string;
    title: string;
    author?: string | null;
    narrator?: string | null;
    duration?: number | null;
    progress?: number;
    finished?: boolean;
    danishTitle?: string | null;
    coverSrc?: string;
    index?: number;
    trailing?: Snippet;
    /** How many versions of this book exist. */
    versions?: number;
    formats?: ('audio' | 'ebook')[];
    /** e.g. "#2 · The Stormlight Archive" */
    seriesLabel?: string;
    rating?: Rating | null;
  } = $props();

  const shown = $derived(settings.danishMeta && danishTitle ? danishTitle : title);
  const dl = $derived(downloads.map[id]?.status === 'done');
  /** Offline, and not on the device: shown dimmed, so you can see what plays without the net. */
  const offlineOut = $derived(!net.online && !id.startsWith('eb-') && downloads.map[id]?.status !== 'done');
</script>

<a
  href={href ?? `/book/${encodeURIComponent(id)}`}
  {@attach link}
  {@attach haptic('selection')}
  data-off={offlineOut || undefined}
  class="rise flex items-center gap-3.5 rounded-2xl px-2 py-2 transition-colors active:bg-cream-50/6"
  style="animation-delay: {Math.min(index, 12) * 28}ms"
>
  <div class="relative shrink-0">
    <Cover {id} src={coverSrc} {title} size={160} class="h-[4.5rem] w-[4.5rem]" rounded="rounded-xl" />
    <!-- both formats: a small mark on the cover, so the text lines keep their room -->
    {#if formats.length > 1}
      <span class="glass-strong absolute -right-1 -bottom-1 flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-ember-200" title={versions > 2 ? t('versions.count', { n: versions }) : t('versions.both')} aria-label={versions > 2 ? t('versions.count', { n: versions }) : t('versions.both')}><Headphones size={10} /><BookOpen size={10} /></span>
    {/if}
  </div>
  <div class="min-w-0 flex-1">
    <p class="line-clamp-2 text-body leading-snug font-semibold text-cream-50">{shown}</p>
    {#if author}<p class="mt-0.5 truncate text-small text-cream-300">{author}</p>{/if}
    {#if seriesLabel || (versions > 1 && formats.length < 2)}
      <p class="mt-1 flex min-w-0 items-center gap-1.5 text-2xs">
        {#if seriesLabel}<span class="min-w-0 truncate text-cream-400">{seriesLabel}</span>{/if}
        {#if versions > 1 && formats.length < 2}<span class="shrink-0 rounded-full bg-ember-400/15 px-2 py-0.5 font-semibold text-ember-200">{t('versions.count', { n: versions })}</span>{/if}
      </p>
    {/if}
    <p class="mt-0.5 flex items-center gap-1.5 truncate text-meta text-cream-500">
      {#if finished}<CircleCheck size={12} class="text-emerald-300" />{/if}
      {#if dl}<ArrowDownToLine size={12} class="text-ember-300" />{/if}
      {#if rating?.average && rating.count >= 20}<Star size={11} class="shrink-0 fill-ember-300 text-ember-300" /><span class="text-cream-300">{stars(rating.average)}</span><span>({compact(rating.count)}) ·</span>{/if}
      {#if id.startsWith('eb-')}<BookOpen size={11} class="shrink-0" />{t('ebook.label')}{:else}<span class="min-w-0 truncate">{[formatDuration(duration, true), narrator].filter(Boolean).join(' · ')}</span>{/if}
    </p>
    {#if progress !== undefined && progress > 0 && !finished}
      <ProgressBar value={progress} class="mt-2 max-w-40" />
    {/if}
  </div>
  {#if trailing}{@render trailing()}{:else}<ChevronRight size={18} class="shrink-0 text-cream-500" />{/if}
</a>
