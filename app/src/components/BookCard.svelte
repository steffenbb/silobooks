<script lang="ts">
  import Cover from './Cover.svelte';
  import ProgressBar from './ProgressBar.svelte';
  import { link } from '../lib/router.svelte.ts';
  import { downloads } from '../lib/downloads.svelte.ts';
  import { net } from '../lib/net.svelte.ts';
  import { formatDuration, t } from '../lib/i18n.svelte.ts';
  import { settings } from '../lib/settings.svelte.ts';
  import { haptic } from '../lib/haptics.ts';
  import { longPress } from '../lib/swipe.ts';
  import { Headphones, CircleCheck, ArrowDownToLine, Star, BookOpen, X } from '@lucide/svelte';
  import { compact, stars } from '../lib/versions.ts';
  import type { Rating } from '../lib/types.ts';

  let {
    id,
    title,
    author = null,
    duration = null,
    progress = undefined,
    finished = false,
    danishTitle = null,
    width = 'w-36',
    index = 0,
    showMeta = true,
    badge = '',
    current = false,
    versions = 1,
    formats = [],
    rating = null,
    href = undefined,
    coverSrc = undefined,
    onremove = undefined,
    removeLabel = '',
  }: {
    id: string;
    title: string;
    author?: string | null;
    duration?: number | null;
    progress?: number;
    finished?: boolean;
    danishTitle?: string | null;
    width?: string;
    index?: number;
    showMeta?: boolean;
    /** Small label on the cover, e.g. a series number. */
    badge?: string;
    /** Highlight this card (the book being viewed). */
    current?: boolean;
    versions?: number;
    formats?: ('audio' | 'ebook')[];
    rating?: Rating | null;
    /** Where the card leads (a free book's page); a book's page by default. */
    href?: string;
    coverSrc?: string;
    /** A small × on the cover, e.g. to take the book off "Continue". */
    onremove?: () => void;
    removeLabel?: string;
  } = $props();
  const rated = $derived(!!rating?.average && (rating?.count ?? 0) >= 20);
  const time = $derived(duration && progress === undefined && !id.startsWith('eb-') ? formatDuration(duration, true) : '');

  const shown = $derived(settings.danishMeta && danishTitle ? danishTitle : title);
  const dl = $derived(downloads.map[id]);
  /** Offline, and not on the device: shown dimmed, so you can see what plays without the net. */
  const offlineOut = $derived(!net.online && !id.startsWith('eb-') && downloads.map[id]?.status !== 'done');
</script>

<a
  href={href ?? `/book/${encodeURIComponent(id)}`}
  {@attach link}
  {@attach haptic('selection')}
  {@attach onremove ? longPress(onremove) : undefined}
  data-off={offlineOut || undefined}
  class="group block shrink-0 {width} rise"
  style:animation-delay="{Math.min(index, 8) * 45}ms"
>
  <div class="relative transition-transform duration-300 ease-[var(--ease-spring)] group-hover:-translate-y-1 group-active:scale-[0.96]">
    <Cover id={coverSrc ? undefined : id} src={coverSrc} title={shown} class="aspect-square w-full {current ? 'ring-2 ring-ember-300 ring-offset-2 ring-offset-ink-950' : ''}" size={320} />
    {#if badge}
      <span class="glass-strong absolute bottom-2 left-2 rounded-full px-2 py-0.5 text-2xs font-bold text-ember-200 tabular-nums">{badge}</span>
    {/if}
    {#if onremove}
      <button
        class="glass-strong absolute top-1.5 right-1.5 z-10 grid h-8 w-8 place-items-center rounded-full text-cream-100 opacity-0 transition group-hover:opacity-90 group-focus-visible:opacity-90 focus-visible:opacity-90 active:scale-90 pointer-coarse:hidden"
        onclick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onremove();
        }}
        aria-label={removeLabel}
        title={removeLabel}
      ><X size={15} strokeWidth={2.4} /></button>
    {:else if dl?.status === 'done'}
      <span class="glass-strong absolute top-2 right-2 grid h-7 w-7 place-items-center rounded-full text-ember-300">
        <ArrowDownToLine size={14} strokeWidth={2.4} />
      </span>
    {/if}
    {#if finished}
      <span class="glass-strong absolute top-2 left-2 grid h-7 w-7 place-items-center rounded-full text-emerald-300">
        <CircleCheck size={15} strokeWidth={2.4} />
      </span>
    {/if}
    {#if progress !== undefined && !finished}
      <div class="absolute inset-x-2.5 bottom-2.5">
        <ProgressBar value={progress} class="h-1.5 bg-ink-950/60 backdrop-blur" />
      </div>
    {/if}
  </div>
  {#if showMeta}
    <div class="mt-2.5 px-0.5">
      <p class="line-clamp-2 text-label leading-snug font-semibold text-cream-50">{shown}</p>
      {#if author}
        <p class="mt-0.5 truncate text-small text-cream-400">{author}</p>
      {/if}
      {#if rated || time}
        <!-- one line, the same on every card: rating · length -->
        <p class="mt-0.5 flex items-center gap-1 text-meta whitespace-nowrap text-cream-400">
          {#if rated && rating?.average}
            <span class="flex items-center gap-1" aria-label={t('rating.label', { avg: stars(rating.average), count: compact(rating.count) })}>
              <Star size={11} class="fill-ember-300 text-ember-300" />{stars(rating.average)}<span class="text-cream-500">({compact(rating.count)})</span>
            </span>
          {/if}
          {#if rated && time}<span class="text-cream-500" aria-hidden="true">·</span>{/if}
          {#if time}<span class="truncate text-cream-500">{time}</span>{/if}
        </p>
      {/if}
      {#if formats.length > 1}
        <p class="mt-1 inline-flex items-center gap-1 rounded-full bg-ember-400/15 px-2 py-0.5 text-2xs font-semibold text-ember-200" title={t('versions.both')}>
          <Headphones size={11} /><BookOpen size={11} />{versions > 2 ? t('versions.count', { n: versions }) : t('versions.both')}
        </p>
      {:else if versions > 1}
        <p class="mt-1 inline-block rounded-full bg-ember-400/15 px-2 py-0.5 text-2xs font-semibold text-ember-200">{t('versions.count', { n: versions })}</p>
      {:else if id.startsWith('eb-')}
        <p class="mt-0.5 flex items-center gap-1 text-meta text-cream-500"><BookOpen size={11} />{t('ebook.label')}</p>
      {/if}
    </div>
  {/if}
</a>
