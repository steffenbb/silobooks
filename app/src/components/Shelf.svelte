<script lang="ts">
  import type { Snippet } from 'svelte';
  import { link } from '../lib/router.svelte.ts';
  import { t } from '../lib/i18n.svelte.ts';
  import { ChevronRight, ChevronLeft } from '@lucide/svelte';
  import { buzz } from '../lib/haptics.ts';

  let { title, subtitle = '', href = '', children }: { title: string; subtitle?: string; href?: string; children: Snippet } = $props();

  // With a mouse, a row that scrolls sideways gets arrows (touch screens swipe)
  let row = $state<HTMLDivElement>();
  let canPrev = $state(false);
  let canNext = $state(false);
  let touched = false;
  function measure() {
    if (!row) return;
    const wasNext = canNext;
    canPrev = row.scrollLeft > 4;
    canNext = row.scrollLeft + row.clientWidth < row.scrollWidth - 4;
    // A light tick when a swipe reaches the end of the shelf.
    if (touched && wasNext && !canNext) buzz('selection');
  }
  $effect(() => {
    if (!row) return;
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(row);
    const mo = new MutationObserver(measure);
    mo.observe(row, { childList: true });
    return () => (ro.disconnect(), mo.disconnect());
  });
  const page = (dir: 1 | -1) => row?.scrollBy({ left: dir * row.clientWidth * 0.85, behavior: 'smooth' });
</script>

<section class="group/shelf mt-9">
  <div class="mb-3.5 flex items-end justify-between gap-4 px-5">
    <div class="min-w-0">
      <h2 class="font-display text-[1.35rem] leading-tight font-semibold tracking-tight text-cream-50">{title}</h2>
      {#if subtitle}<p class="mt-0.5 text-small text-cream-400">{subtitle}</p>{/if}
    </div>
    {#if href}
      <a {href} {@attach link} class="-my-2 -mr-2 flex shrink-0 items-center gap-0.5 rounded-full py-2.5 pr-2 pl-3 text-small font-medium text-ember-300 hover:bg-ember-300/10 active:bg-ember-300/10">
        {t('home.seeAll')}<ChevronRight size={16} />
      </a>
    {/if}
  </div>
  <div class="relative">
    <div bind:this={row} onscroll={measure} {@attach (el: HTMLElement) => { const f = () => (touched = true); el.addEventListener('touchstart', f, { passive: true }); return () => el.removeEventListener('touchstart', f); }} class="no-scrollbar snap-x-row flex gap-4 overflow-x-auto px-5 pb-2 {canNext ? 'shelf-more' : ''}">
      {@render children()}
    </div>
    {#if canPrev}{@render arrow(-1)}{/if}
    {#if canNext}{@render arrow(1)}{/if}
  </div>
</section>

{#snippet arrow(dir: 1 | -1)}
  <button
    class="shelf-arrow glass-strong absolute top-[calc(50%-1.75rem)] {dir < 0 ? 'left-1' : 'right-1'} z-10 hidden h-11 w-11 place-items-center rounded-full text-cream-50 opacity-0 shadow-lg transition group-hover/shelf:opacity-100 hover:scale-105"
    onclick={() => page(dir)}
    aria-label={dir < 0 ? t('common.previous') : t('common.next')}
    tabindex="-1"
  >
    {#if dir < 0}<ChevronLeft size={22} />{:else}<ChevronRight size={22} />{/if}
  </button>
{/snippet}

<style>
  /* On touch screens a soft fade at the right edge says there is more to swipe to */
  @media (hover: none) {
    .shelf-more {
      mask-image: linear-gradient(90deg, #000 calc(100% - 2.25rem), rgb(0 0 0 / 0.35));
    }
  }
  @media (hover: hover) and (pointer: fine) {
    .shelf-arrow {
      display: grid;
    }
  }
</style>
