<script lang="ts">
  import { router, navigate } from '../lib/router.svelte.ts';
  import { t } from '../lib/i18n.svelte.ts';
  import { haptic } from '../lib/haptics.ts';
  import { House, Compass, Search, Library, WifiOff } from '@lucide/svelte';
  import { net } from '../lib/net.svelte.ts';
  import { player } from '../lib/player.svelte.ts';

  const tabs = [
    { name: 'home', path: '/', icon: House, label: 'nav.home' },
    { name: 'discover', path: '/discover', icon: Compass, label: 'nav.discover' },
    { name: 'search', path: '/search', icon: Search, label: 'nav.search' },
    { name: 'library', path: '/library', icon: Library, label: 'nav.library' },
  ] as const;

  const active = $derived(tabs.findIndex((tb) => tb.name === router.route.name));
</script>

<nav
  class="glass-strong fixed inset-x-3 bottom-[calc(var(--safe-bottom)+10px)] z-40 mx-auto max-w-md rounded-[1.75rem] lg:inset-x-auto lg:top-1/2 lg:bottom-auto lg:left-3 lg:w-20 lg:-translate-y-1/2"
  style="view-transition-name: tabbar;"
  aria-label={t('nav.label')}
>
  {#if !net.online && !player.now}
    <button
      class="rise absolute -top-9 left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-ink-800/95 px-3 py-1.5 text-meta font-semibold whitespace-nowrap text-cream-200 shadow-lg ring-1 ring-cream-50/10 backdrop-blur lg:hidden"
      onclick={() => navigate('/library?tab=downloads')}
      aria-live="polite"
    >
      <WifiOff size={13} class="text-ember-300" />{t('offline.hint')}
    </button>
  {/if}
  <div class="relative grid h-16 grid-cols-4 lg:h-auto lg:grid-cols-1 lg:gap-1 lg:p-2">
    {#if active >= 0}
      <span
        class="absolute top-2 bottom-2 rounded-2xl bg-cream-50/8 transition-all duration-500 ease-[var(--ease-spring)] lg:hidden"
        style:left="calc({active} * 25% + 6px)"
        style:width="calc(25% - 12px)"
      ></span>
    {/if}
    {#each tabs as tab, i (tab.name)}
      {@const Icon = tab.icon}
      <button
        {@attach haptic('selection')}
        class="relative z-10 flex flex-col items-center justify-center gap-1 text-2xs font-medium tracking-wide lg:text-meta transition-colors duration-300 lg:h-[68px] lg:rounded-2xl {i === active
          ? 'text-ember-300 lg:bg-cream-50/8'
          : 'text-cream-400 hover:text-cream-100 active:text-cream-100 lg:hover:bg-cream-50/5'}"
        onclick={() => (i === active ? scrollTo({ top: 0, behavior: 'smooth' }) : navigate(tab.path))}
        aria-current={i === active ? 'page' : undefined}
      >
        <Icon size={22} strokeWidth={i === active ? 2.3 : 1.8} class="transition-transform duration-300 ease-[var(--ease-spring)] {i === active ? 'scale-110' : ''}" />
        {t(tab.label)}
        {#if tab.name === 'library' && !net.online}
          <span class="absolute top-2.5 right-[calc(50%-18px)] flex size-4 items-center justify-center rounded-full bg-ink-800 ring-1 ring-ember-400/60 lg:top-3" title={t('offline.badge')}><WifiOff size={9} class="text-ember-300" /></span>
        {/if}
      </button>
    {/each}
  </div>
</nav>
