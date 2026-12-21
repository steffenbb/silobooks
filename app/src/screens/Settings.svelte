<script lang="ts">
  import { install } from '../lib/install.svelte.ts';
  import { onMount, type Snippet } from 'svelte';
  import Toggle from '../components/Toggle.svelte';
  import SyncStatus from '../components/SyncStatus.svelte';
  import SiloConnect from '../components/SiloConnect.svelte';
  import Candle from '../components/Candle.svelte';
  import Sheet from '../components/Sheet.svelte';
  import { CHANGELOG } from '../lib/changelog.ts';
  import { allowMotion } from '../lib/player.svelte.ts';
  import { pruneCache, invalidate } from '../lib/api.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import { api } from '../lib/api.ts';
  import { auth, logout } from '../lib/auth.svelte.ts';
  import { closePlayer } from '../lib/player.svelte.ts';
  import { back, navigate } from '../lib/router.svelte.ts';
  import { t, i18n, setLocale, bytes } from '../lib/i18n.svelte.ts';
  import { settings, saveSettings } from '../lib/settings.svelte.ts';
  import { setRate } from '../lib/player.svelte.ts';
  import { downloads, refreshStorage, requestPersist, canBackground, notifyState } from '../lib/downloads.svelte.ts';
  import { push, pushSupported, checkPush, enablePush, disablePush } from '../lib/push.svelte.ts';
  import { haptic, buzz } from '../lib/haptics.ts';
  import { ChevronLeft, Languages, Rewind, FastForward, Gauge, Vibrate, Undo2, Wifi, HardDrive, ShieldCheck, BookOpenText, LogOut, Share, Library, KeyRound, Target, MoonStar, Smartphone, ListEnd, CloudDownload, Eraser, Sparkles, Info, Bell, BellRing, Trash2, RefreshCw, ChevronDown } from '@lucide/svelte';

  let siloConnected = $state<boolean | null>(null);
  let connecting = $state(false);
  api.get<{ connected: boolean }>('/api/silo/session').then((r) => (siloConnected = r.connected)).catch(() => (siloConnected = false));
  async function disconnectSilo() {
    buzz('selection');
    await api.del('/api/silo/session').catch(() => {});
    siloConnected = false;
  }
  let status = $state<{ catalog: { total: number }; enrichment: { withChapters: number }; danish: Record<string, number> } | null>(null);
  const standalone = matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone;
  const ios = install.platform.startsWith('ios');

  onMount(() => {
    refreshStorage();
    api.get<typeof status>('/api/status').then((s) => (status = s)).catch(() => {});
  });

  $effect(() => {
    JSON.stringify(settings);
    saveSettings();
  });

  const SKIPS = [10, 15, 30, 60];
  const SPEEDS = [0.8, 0.9, 1, 1.1, 1.2, 1.25, 1.3, 1.5, 1.75, 2];
  const n = (x: number) => x.toLocaleString(i18n.locale === 'da' ? 'da-DK' : 'en-GB');

  let news = $state(false);
  const GOALS = [0, 15, 30, 45, 60];

  async function shake(on: boolean) {
    if (on && !(await allowMotion())) {
      settings.shakeExtend = false;
      toast(t('settings.shakeDenied'), 'error');
    }
  }

  async function clearCache() {
    buzz('warning');
    await caches.delete('bh-covers-v1').catch(() => {});
    pruneCache(0);
    invalidate('');
    toast(t('settings.cacheCleared'), 'check');
  }

  async function doLogout() {
    buzz('warning');
    await closePlayer().catch(() => {});
    await logout();
    navigate('/', { replace: true });
  }
  /** The build time, short: "18. dec. 12.45". */
  function builtAt() {
    const d = new Date(__APP_VERSION__.replace(' ', 'T'));
    if (isNaN(+d)) return __APP_VERSION__;
    return new Intl.DateTimeFormat(i18n.locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(d);
  }

  async function enableNotify() {
    try {
      notifyState.value = await Notification.requestPermission();
    } catch {
      /* ignore */
    }
    if (notifyState.value === 'granted') await enablePush();
  }
  onMount(() => void checkPush());
  async function setPush(on: boolean) {
    if (on) {
      if (!(await enablePush())) toast(t('common.error'), 'error');
    } else await disablePush();
  }
  async function testPush() {
    await api.post('/api/push/test').catch(() => undefined);
    toast(t('settings.pushTestSent'), 'check');
  }
</script>

{#snippet row(icon: typeof Rewind, label: string, control: Snippet)}
  {@const Icon = icon}
  <div class="flex min-h-14 flex-wrap items-center gap-x-3.5 gap-y-2 border-b border-cream-50/6 px-4 py-2.5 last:border-0">
    <Icon size={19} class="shrink-0 text-ember-300" />
    <span class="min-w-[9.5rem] flex-1 text-body">{label}</span>
    <span class="ml-auto">{@render control()}</span>
  </div>
{/snippet}

{#snippet segmented<T>(options: T[], value: T, set: (v: T) => void, fmt: (v: T) => string)}
  <div class="flex shrink-0 rounded-full bg-cream-50/8 p-0.5">
    {#each options as o (o)}
      <button aria-pressed={o === value} class="min-h-9 min-w-10 rounded-full px-3 py-1.5 text-small font-semibold transition-colors {o === value ? 'bg-cream-50 text-ink-950' : 'text-cream-300 active:text-cream-100'}" onclick={() => { buzz('selection'); set(o); }}>{fmt(o)}</button>
    {/each}
  </div>
{/snippet}

<main class="pb-nav relative z-10" style="--content-max: 42rem">
  <header class="pt-safe flex items-center gap-2 px-4">
    <button {@attach haptic()} class="glass mt-3 grid h-10 w-10 place-items-center rounded-full" onclick={() => back('/')} aria-label={t('common.back')}><ChevronLeft size={22} /></button>
    <h1 class="pt-3 font-display text-[2rem] font-semibold tracking-tight">{t('settings.title')}</h1>
  </header>

  {#if auth.user}
    <div class="mx-5 mt-5 flex items-center gap-3.5">
      <div class="ember-gradient grid h-12 w-12 place-items-center rounded-full font-display text-xl font-semibold text-ink-950">{auth.user.username.slice(0, 1).toUpperCase()}</div>
      <div class="min-w-0">
        <p class="truncate font-semibold">{auth.user.username}</p>
        <p class="text-xs text-cream-400">Silo</p>
      </div>
    </div>
  {/if}

  <section class="glass mx-5 mt-6 overflow-hidden rounded-3xl">
    {#snippet lang()}{@render segmented(['da', 'en'] as const, i18n.locale, (v) => setLocale(v), (v) => (v === 'da' ? 'Dansk' : 'English'))}{/snippet}
    {@render row(Languages, t('settings.language'), lang)}
    {#snippet meta()}<Toggle bind:checked={settings.danishMeta} label={t('settings.metaLanguage')} />{/snippet}
    {@render row(BookOpenText, t('settings.metaLanguage'), meta)}
  </section>

  <h2 class="mx-6 mt-7 mb-2 text-2xs font-semibold tracking-[0.14em] text-cream-500 uppercase">{t('settings.goals')}</h2>
  <section class="glass mx-5 overflow-hidden rounded-3xl">
    {#snippet gl()}{@render segmented(GOALS, settings.dailyGoal, (v) => (settings.dailyGoal = v), (v) => (v ? `${v}` : t('settings.off')))}{/snippet}
    {@render row(Target, t('settings.dailyGoal'), gl)}
  </section>
  <p class="mx-6 mt-2 text-small text-cream-500">{t('settings.dailyGoalSub')}</p>

  <h2 class="mx-6 mt-7 mb-2 text-2xs font-semibold tracking-[0.14em] text-cream-500 uppercase">{t('settings.playback')}</h2>
  <section class="glass mx-5 overflow-hidden rounded-3xl">
    {#snippet sb()}{@render segmented(SKIPS, settings.skipBack, (v) => (settings.skipBack = v), (v) => `${v}s`)}{/snippet}
    {@render row(Rewind, t('settings.skipBack'), sb)}
    {#snippet sf()}{@render segmented(SKIPS, settings.skipForward, (v) => (settings.skipForward = v), (v) => `${v}s`)}{/snippet}
    {@render row(FastForward, t('settings.skipForward'), sf)}
    {#snippet sp()}
      <select class="rounded-full bg-cream-50/8 px-3 py-1.5 text-sm font-semibold" value={settings.speed} onchange={(e) => setRate(Number(e.currentTarget.value))}>
        {#each SPEEDS as s (s)}<option value={s}>{s}×</option>{/each}
      </select>
    {/snippet}
    {@render row(Gauge, t('settings.defaultSpeed'), sp)}
    {#snippet ar()}<Toggle bind:checked={settings.autoRewind} label={t('settings.autoRewind')} />{/snippet}
    {@render row(Undo2, t('settings.autoRewind'), ar)}
    {#snippet sr()}<Toggle bind:checked={settings.sleepRewind} label={t('settings.sleepRewind')} />{/snippet}
    {@render row(MoonStar, t('settings.sleepRewind'), sr)}
    {#snippet sh()}<Toggle bind:checked={settings.shakeExtend} label={t('settings.shake')} onchange={shake} />{/snippet}
    {@render row(Smartphone, t('settings.shake'), sh)}
    {#snippet an()}<Toggle bind:checked={settings.autoNext} label={t('settings.autoNext')} />{/snippet}
    {@render row(ListEnd, t('settings.autoNext'), an)}
    {#snippet hp()}<Toggle bind:checked={settings.haptics} label={t('settings.haptics')} />{/snippet}
    {@render row(Vibrate, t('settings.haptics'), hp)}
  </section>

  <h2 class="mx-6 mt-7 mb-2 text-2xs font-semibold tracking-[0.14em] text-cream-500 uppercase">{t('settings.ebooks')}</h2>
  <section class="glass mx-5 overflow-hidden rounded-3xl">
    {#snippet sc()}
      {#if siloConnected == null}
        <span class="text-sm text-cream-500">…</span>
      {:else if siloConnected}
        <button class="min-h-9 rounded-full bg-cream-50/10 px-3.5 py-1.5 text-small font-semibold" onclick={disconnectSilo}>{t('settings.siloDisconnect')}</button>
      {:else}
        <button class="min-h-9 rounded-full bg-ember-400 px-3.5 py-1.5 text-small font-semibold text-ink-950" onclick={() => (connecting = !connecting)}>{t('settings.siloConnect')}</button>
      {/if}
    {/snippet}
    {@render row(KeyRound, siloConnected ? t('settings.siloOn') : t('settings.siloOff'), sc)}
    {#if connecting && !siloConnected}
      <div class="px-3 pb-3"><SiloConnect onconnected={() => { siloConnected = true; connecting = false; }} /></div>
    {/if}
  </section>

  <h2 class="mx-6 mt-7 mb-2 text-2xs font-semibold tracking-[0.14em] text-cream-500 uppercase">{t('settings.storage')}</h2>
  <section class="glass mx-5 overflow-hidden rounded-3xl">
    {#snippet wf()}<Toggle bind:checked={settings.wifiOnly} label={t('settings.wifiOnly')} />{/snippet}
    {@render row(Wifi, t('settings.wifiOnly'), wf)}
    {#snippet st()}<span class="text-sm text-cream-400">{bytes(downloads.usage)}{downloads.quota ? ` / ${bytes(downloads.quota)}` : ''}</span>{/snippet}
    {@render row(HardDrive, t('settings.storage'), st)}
    {#snippet ps()}
      {#if downloads.persisted}
        <span class="text-sm font-semibold text-emerald-300">{t('settings.persistOn')}</span>
      {:else}
        <button class="min-h-9 rounded-full bg-cream-50/10 px-3.5 py-1.5 text-small font-semibold" onclick={requestPersist}>{t('settings.persistAsk')}</button>
      {/if}
    {/snippet}
    {@render row(ShieldCheck, t('settings.persist'), ps)}
    {#snippet ad()}<Toggle bind:checked={settings.autoDownloadNext} label={t('settings.autoDownloadNext')} />{/snippet}
    {@render row(CloudDownload, t('settings.autoDownloadNext'), ad)}
    {#if canBackground()}
      <div class="flex min-h-14 items-center gap-3.5 border-b border-cream-50/6 px-4 py-2.5">
        <BellRing size={19} class="shrink-0 text-ember-300" />
        <span class="flex-1">
          <span class="block text-body">{t('settings.bgDownloads')}</span>
          <span class="block text-meta text-cream-500">{t('settings.bgDownloadsHint')}</span>
        </span>
        <Toggle bind:checked={settings.bgDownloads} label={t('settings.bgDownloads')} />
      </div>
    {/if}
    {#if notifyState.value !== 'unsupported'}
      {#snippet nt()}
        {#if notifyState.value === 'granted'}
          <span class="text-sm font-semibold text-emerald-300">{t('settings.notifyOn')}</span>
        {:else if notifyState.value === 'denied'}
          <span class="text-sm text-cream-400">{t('settings.notifyBlocked')}</span>
        {:else}
          <button class="min-h-9 rounded-full bg-cream-50/10 px-3.5 py-1.5 text-small font-semibold" onclick={enableNotify}>{t('settings.notifyEnable')}</button>
        {/if}
      {/snippet}
      {@render row(Bell, t('settings.notifications'), nt)}
      {#if notifyState.value === 'granted' && pushSupported()}
        <div class="flex min-h-14 items-center gap-3.5 border-b border-cream-50/6 px-4 py-2.5">
          <BellRing size={19} class="shrink-0 text-ember-300" />
          <span class="flex-1 text-body">{t('settings.pushFollows')}</span>
          {#if push.on}<button class="min-h-9 rounded-full bg-cream-50/10 px-3 py-1.5 text-small font-semibold" onclick={testPush}>{t('settings.pushTest')}</button>{/if}
          <Toggle checked={push.on} label={t('settings.pushFollows')} onchange={(v: boolean) => void setPush(v)} />
        </div>
      {/if}
    {/if}
    {#snippet rf()}{@render segmented([0, 7, 30] as const, settings.removeFinishedAfter as 0 | 7 | 30, (v) => (settings.removeFinishedAfter = v), (v) => (v ? t('settings.days', { n: v }) : t('settings.never')))}{/snippet}
    {@render row(Trash2, t('settings.removeFinished'), rf)}
    {#snippet cc()}<button class="min-h-9 rounded-full bg-cream-50/10 px-3.5 py-1.5 text-small font-semibold" onclick={clearCache}>{t('settings.clear')}</button>{/snippet}
    {@render row(Eraser, t('settings.cache'), cc)}
  </section>

  <h2 class="mx-6 mt-7 mb-2 text-2xs font-semibold tracking-[0.14em] text-cream-500 uppercase">{t('settings.about')}</h2>
  <section class="glass mx-5 overflow-hidden rounded-3xl">
    {#snippet nw()}<button class="min-h-9 rounded-full bg-cream-50/10 px-3.5 py-1.5 text-small font-semibold" onclick={() => { buzz('selection'); news = true; }}>{t('settings.newsOpen')}</button>{/snippet}
    {@render row(Sparkles, t('settings.news'), nw)}
    {#snippet vr()}<span class="text-small whitespace-nowrap text-cream-400 tabular-nums" title={__APP_VERSION__}>{builtAt()}</span>{/snippet}
    {@render row(Info, t('settings.version'), vr)}
    <details class="group border-t border-cream-50/6">
      <summary class="flex min-h-14 cursor-pointer list-none items-center gap-3.5 px-4 py-2.5 [&::-webkit-details-marker]:hidden">
        <RefreshCw size={19} class="shrink-0 text-ember-300" />
        <span class="flex-1 text-body">{t('sync.title')}</span>
        <ChevronDown size={18} class="text-cream-400 transition-transform group-open:rotate-180" />
      </summary>
      <SyncStatus />
    </details>
  </section>

  {#if !standalone}
    <button class="glass mx-5 mt-7 block w-[calc(100%-2.5rem)] rounded-3xl p-4 text-left active:scale-[0.99]" onclick={() => (install.open = true)}>
      <p class="flex items-center gap-2 font-semibold"><Share size={17} class="text-ember-300" />{t('settings.install')}</p>
      <p class="mt-1 text-sm text-cream-300">{ios ? t('settings.installIos') : t('settings.installAndroid')}</p>
    </button>
  {/if}

  <section class="mx-5 mt-8 flex flex-col items-center text-center">
    <Candle size={46} />
    <p class="mt-2 font-display text-xl font-semibold">Book<span class="ember-text">Hyggeren</span></p>
    {#if status?.catalog?.total}
      <p class="mt-2 flex items-center gap-1.5 text-xs text-cream-400">
        <Library size={13} />{t('settings.catalogInfo', { n: n(status.catalog.total) })}
      </p>
    {/if}
    <p class="mt-3 max-w-sm text-xs leading-relaxed text-cream-500">{t('settings.credits')}</p>
  </section>

  <div class="mx-5 mt-8">
    <button {@attach haptic('warning')} class="flex w-full items-center justify-center gap-2 rounded-2xl bg-red-500/12 py-3.5 font-semibold text-red-300 active:bg-red-500/20" onclick={doLogout}>
      <LogOut size={18} />{t('settings.logout')}
    </button>
  </div>
</main>

{#if news}
  <Sheet title={t('settings.news')} onclose={() => (news = false)} tall>
    <div class="px-3 pb-4">
      {#each CHANGELOG as c (c.date)}
        <p class="mt-1 mb-2 text-2xs font-semibold tracking-[0.14em] text-ember-300 uppercase">{new Date(c.date).toLocaleDateString(i18n.locale === 'da' ? 'da-DK' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}</p>
        <ul class="mb-5 space-y-2.5">
          {#each i18n.locale === 'da' ? c.da : c.en as line (line)}
            <li class="flex gap-2.5 text-body text-cream-100"><span class="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-ember-400"></span>{line}</li>
          {/each}
        </ul>
      {/each}
    </div>
  </Sheet>
{/if}
