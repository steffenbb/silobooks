<script lang="ts">
  import { onMount } from 'svelte';
  import { router, sheets } from '../lib/router.svelte.ts';
  import { refreshAll } from '../lib/refresh.svelte.ts';
  import { buzz } from '../lib/haptics.ts';
  import { t } from '../lib/i18n.svelte.ts';
  import { RotateCw } from '@lucide/svelte';

  /**
   * Pull down at the top of a list screen to load it afresh: the installed app has
   * no reload button, and the page's own overscroll is turned off.
   */
  const SCREENS = new Set(['home', 'library', 'discover', 'year']);
  const ARM = 72;
  let pull = $state(0);
  let busy = $state(false);

  onMount(() => {
    if (!matchMedia('(pointer: coarse)').matches) return;
    let y0 = 0;
    let x0 = 0;
    let mode: 'idle' | 'maybe' | 'pull' | 'off' = 'idle';
    let armed = false;
    const start = (e: TouchEvent) => {
      mode = 'off';
      if (busy || scrollY > 0 || !SCREENS.has(router.route.name) || sheets.open) return;
      const el = e.target as Element | null;
      if (el?.closest('[role="dialog"], input, select, textarea, [data-no-pull]')) return;
      y0 = e.touches[0]!.clientY;
      x0 = e.touches[0]!.clientX;
      mode = 'maybe';
      armed = false;
    };
    const move = (e: TouchEvent) => {
      if (mode === 'off' || mode === 'idle') return;
      const dy = e.touches[0]!.clientY - y0;
      const dx = e.touches[0]!.clientX - x0;
      if (mode === 'maybe') {
        if (Math.abs(dx) > Math.abs(dy) || dy < 0) return void (mode = 'off');
        if (dy < 8) return;
        mode = 'pull';
      }
      if (scrollY > 0) return void ((mode = 'off'), (pull = 0));
      // Resistance: the further you pull, the less it follows.
      pull = Math.min(120, dy * 0.5);
      if (!armed && pull >= ARM) {
        armed = true;
        buzz('selection');
      } else if (armed && pull < ARM) armed = false;
      if (e.cancelable) e.preventDefault();
    };
    const end = async () => {
      if (mode !== 'pull') return void (mode = 'idle');
      mode = 'idle';
      if (!armed) return void (pull = 0);
      busy = true;
      pull = 56;
      buzz('medium');
      const t0 = Date.now();
      await refreshAll();
      await new Promise((r) => setTimeout(r, Math.max(0, 600 - (Date.now() - t0))));
      busy = false;
      pull = 0;
    };
    addEventListener('touchstart', start, { passive: true });
    addEventListener('touchmove', move, { passive: false });
    addEventListener('touchend', end);
    addEventListener('touchcancel', end);
    return () => {
      removeEventListener('touchstart', start);
      removeEventListener('touchmove', move);
      removeEventListener('touchend', end);
      removeEventListener('touchcancel', end);
    };
  });
</script>

{#if pull > 0 || busy}
  <div
    class="pointer-events-none fixed inset-x-0 z-[70] flex justify-center"
    style="top: calc(var(--safe-top) + {pull - 44}px); transition: {pull === 0 || busy ? 'top 280ms var(--ease-spring)' : 'none'}"
    role="status"
    aria-label={busy ? t('common.loading') : ''}
  >
    <span class="glass-strong grid h-10 w-10 place-items-center rounded-full text-ember-300 shadow-xl" style="opacity: {Math.min(1, pull / ARM)}">
      <RotateCw size={18} class={busy ? 'animate-spin' : ''} style="transform: rotate({pull * 3}deg)" />
    </span>
  </div>
{/if}
