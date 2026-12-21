<script lang="ts">
  import { player, toggle, currentChapter, skip } from '../lib/player.svelte.ts';
  import { settings } from '../lib/settings.svelte.ts';
  import { openSheet, router } from '../lib/router.svelte.ts';
  import { haptic } from '../lib/haptics.ts';
  import { t } from '../lib/i18n.svelte.ts';
  import { Play, Pause, LoaderCircle, RotateCcw } from '@lucide/svelte';
  import { fly } from 'svelte/transition';
  import { backOut } from 'svelte/easing';

  const progress = $derived(player.now?.duration ? player.time / player.now.duration : 0);
  const chapter = $derived(currentChapter().chapter);
  let startY = 0;
</script>

{#if player.now && router.route.name !== 'login'}
  <div
    class="fixed inset-x-3 z-40 mx-auto max-w-md lg:left-[calc(var(--rail-w)+12px)] lg:max-w-xl"
    style="bottom: calc(var(--safe-bottom) + 10px + var(--tabbar-h) + 8px); view-transition-name: miniplayer;"
    transition:fly={{ y: 80, duration: 500, easing: backOut }}
  >
    <div
      class="glass-strong relative flex h-[60px] items-center gap-3 overflow-hidden rounded-[1.35rem] pr-2 pl-2"
      style="box-shadow: 0 16px 40px -16px rgb(var(--ambient) / 0.55), 0 0 0 1px rgb(var(--ambient) / 0.18) inset;"
      role="button"
      tabindex="0"
      onclick={() => openSheet('player')}
      onkeydown={(e) => e.key === 'Enter' && openSheet('player')}
      ontouchstart={(e) => (startY = e.touches[0]!.clientY)}
      ontouchend={(e) => e.changedTouches[0]!.clientY - startY < -30 && openSheet('player')}
    >
      <img src={player.now.cover} alt="" class="h-11 w-11 shrink-0 rounded-xl object-cover" style="view-transition-name: player-cover" />
      <div class="min-w-0 flex-1">
        <p class="truncate text-label font-semibold text-cream-50">{player.now.title}</p>
        <p class="truncate text-meta text-cream-400">{chapter?.title || player.now.author}</p>
      </div>
      <button
        {@attach haptic()}
        class="relative grid h-11 w-10 shrink-0 place-items-center rounded-full text-cream-100 active:scale-90"
        onclick={(e) => {
          e.stopPropagation();
          skip(-settings.skipBack);
        }}
        aria-label={t('player.back', { s: settings.skipBack })}
      >
        <RotateCcw size={24} strokeWidth={1.7} />
        <span class="absolute text-[0.55rem] font-bold">{settings.skipBack}</span>
      </button>
      <button
        {@attach haptic('medium')}
        class="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-cream-50 text-ink-950 transition-transform active:scale-90"
        onclick={(e) => {
          e.stopPropagation();
          toggle();
        }}
        aria-label={player.playing ? t('player.pause') : t('player.play')}
      >
        {#if player.buffering && !player.playing}
          <LoaderCircle size={20} class="animate-spin" />
        {:else if player.playing}
          <Pause size={20} fill="currentColor" />
        {:else}
          <Play size={20} fill="currentColor" class="translate-x-[1px]" />
        {/if}
      </button>
      <div class="absolute inset-x-3 bottom-0 h-[2px] overflow-hidden rounded-full bg-cream-50/10">
        <div class="h-full bg-[rgb(var(--ambient))] transition-[width] duration-700" style:width="{progress * 100}%"></div>
      </div>
    </div>
  </div>
{/if}
