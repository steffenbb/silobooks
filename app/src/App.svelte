<script lang="ts">
  import { onMount } from 'svelte';
  import { auth } from './lib/auth.svelte.ts';
  import { router, sheets } from './lib/router.svelte.ts';
  import { player } from './lib/player.svelte.ts';
  import TabBar from './components/TabBar.svelte';
  import MiniPlayer from './components/MiniPlayer.svelte';
  import PlayerSheet from './components/PlayerSheet.svelte';
  import Toasts from './components/Toasts.svelte';
  import PullRefresh from './components/PullRefresh.svelte';
  import { refresh } from './lib/refresh.svelte.ts';
  import InstallSheet from './components/InstallSheet.svelte';
  import { install, offerInstallOnce } from './lib/install.svelte.ts';
  import Login from './screens/Login.svelte';
  import Home from './screens/Home.svelte';
  import type { Component } from 'svelte';
  import { reportError } from './lib/report.ts';
  import { t } from './lib/i18n.svelte.ts';
  import { RotateCw } from '@lucide/svelte';

  // Home comes with the app; the other screens load when first opened (and in the background soon after start).
  const loaders = {
    discover: () => import('./screens/Discover.svelte'),
    search: () => import('./screens/Search.svelte'),
    library: () => import('./screens/Library.svelte'),
    book: () => import('./screens/Book.svelte'),
    ebook: () => import('./screens/Ebook.svelte'),
    free: () => import('./screens/FreeBook.svelte'),
    settings: () => import('./screens/Settings.svelte'),
    read: () => import('./screens/Reader.svelte'),
    year: () => import('./screens/Year.svelte'),
  } as const;
  type Lazy = keyof typeof loaders;
  let screens = $state<Partial<Record<Lazy | 'home' | 'login', Component>>>({ home: Home, login: Home });
  function ensure(name: Lazy) {
    if (screens[name]) return;
    loaders[name]()
      .then((m) => (screens[name] = m.default as Component))
      .catch(() => {
        // A new version was deployed (its files have new names): reload once, never in a loop or offline.
        if (!navigator.onLine || Date.now() - Number(sessionStorage.getItem('bh.reloadedAt') ?? 0) < 60_000) return;
        sessionStorage.setItem('bh.reloadedAt', String(Date.now()));
        location.reload();
      });
  }
  const want = $derived<Lazy | 'home' | 'login'>(router.route.name === 'book' && router.route.params.id?.startsWith('eb-') ? 'ebook' : router.route.name);
  $effect(() => {
    if (want !== 'home' && want !== 'login') ensure(want);
  });
  const Screen = $derived(screens[want]);
  const reading = $derived(router.route.name === 'read');

  // Keep the mini player's height in the layout so content never hides behind it.
  $effect(() => {
    document.documentElement.style.setProperty('--mini-h', player.now ? '72px' : '0px');
  });

  onMount(() => {
    document.documentElement.classList.add('ready');
    offerInstallOnce();
    const idle = (f: () => void) => ('requestIdleCallback' in window ? requestIdleCallback(f, { timeout: 3000 }) : setTimeout(f, 1500));
    idle(() => (['book', 'discover', 'search', 'library', 'ebook', 'free', 'settings'] as Lazy[]).forEach(ensure));
  });
</script>

<div class="ambient-light" aria-hidden="true"></div>
<div class="grain" aria-hidden="true"></div>

{#if !auth.user}
  <Login />
{:else}
  {#key `${router.route.path.split('?')[0]}#${refresh.n}`}
    <svelte:boundary onerror={(e) => reportError(e, 'screen')}>
      {#if Screen}<Screen />{/if}
      {#snippet failed(_error, reset)}
        <main class="pt-safe grid min-h-[70dvh] place-items-center px-8 text-center">
          <div>
            <p class="font-display text-2xl font-semibold">{t('crash.title')}</p>
            <p class="mt-2 text-body text-cream-400">{t('crash.body')}</p>
            <button class="mt-6 inline-flex items-center gap-2 rounded-full bg-cream-50 px-5 py-3 font-semibold text-ink-950 active:scale-95" onclick={reset}>
              <RotateCw size={17} />{t('crash.retry')}
            </button>
          </div>
        </main>
      {/snippet}
    </svelte:boundary>
  {/key}
  <PullRefresh />
  {#if !reading}
    {#if player.now}<MiniPlayer />{/if}
    <TabBar />
  {/if}
  {#if sheets.open === 'player' && player.now}<PlayerSheet />{/if}
{/if}
{#if install.open}<InstallSheet />{/if}
<Toasts />
