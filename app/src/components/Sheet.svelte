<script lang="ts">
  import type { Snippet } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import { cubicOut } from 'svelte/easing';
  import { dragDismiss } from '../lib/drag.ts';
  import { t } from '../lib/i18n.svelte.ts';
  import { buzz } from '../lib/haptics.ts';
  import { onMount } from 'svelte';
  import { portal } from '../lib/portal.ts';

  let { title = '', onclose, children, tall = false }: { title?: string; onclose: () => void; children: Snippet; tall?: boolean } = $props();
  let scroller: HTMLElement | null = $state(null);
  let backdrop = $state(1);
  // A light tap as a sheet comes up and as it goes away (the drag gives its own ticks).
  let dialog: HTMLElement | null = $state(null);
  onMount(() => {
    buzz('light');
    // Keyboard: focus moves into the sheet, Escape closes it, and focus goes back where it was.
    const before = document.activeElement as HTMLElement | null;
    dialog?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        close();
      }
    };
    addEventListener('keydown', key);
    return () => {
      removeEventListener('keydown', key);
      before?.focus?.({ preventScroll: true });
    };
  });
  const close = () => {
    buzz('light');
    onclose();
  };
</script>

<div class="fixed inset-0 z-[70]" {@attach portal}>
  <button
    class="absolute inset-0 bg-black/55 backdrop-blur-[2px]"
    style:opacity={backdrop}
    transition:fade={{ duration: 220 }}
    aria-label={t('common.close')}
    onclick={close}
  ></button>
  <div
    class="glass-strong absolute inset-x-0 bottom-0 mx-auto flex max-w-lg flex-col rounded-t-[2rem] outline-none {tall ? 'max-h-[85vh]' : 'max-h-[70vh]'}"
    style="padding-bottom: calc(var(--safe-bottom) + 12px); background: rgb(24 20 16 / 0.94);"
    transition:fly={{ y: 420, duration: 380, easing: cubicOut, opacity: 1 }}
    {@attach dragDismiss({ onDismiss: onclose, scroller: () => scroller, onMove: (y) => (backdrop = Math.max(0, 1 - y / 400)) })}
    bind:this={dialog}
    tabindex="-1"
    role="dialog"
    aria-modal="true"
    aria-label={title}
  >
    <div class="flex justify-center pt-3 pb-1" data-drag-handle><span class="h-1.5 w-10 rounded-full bg-cream-50/20"></span></div>
    {#if title}
      <h3 class="px-6 pt-2 pb-3 font-display text-xl font-semibold text-cream-50" data-drag-handle>{title}</h3>
    {/if}
    <div class="no-scrollbar overflow-y-auto overscroll-contain px-3" bind:this={scroller}>
      {@render children()}
    </div>
  </div>
</div>
