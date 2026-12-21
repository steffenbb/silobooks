<script lang="ts">
  import RowSkeleton from '../components/RowSkeleton.svelte';
  import { onMount } from 'svelte';
  import BookRow from '../components/BookRow.svelte';
  import { seriesBadge } from '../lib/versions.ts';
  import { api, cached, freeCover } from '../lib/api.ts';
  import { router, navigate, link } from '../lib/router.svelte.ts';
  import { t, i18n, genreName } from '../lib/i18n.svelte.ts';
  import { haptic } from '../lib/haptics.ts';
  import { progress, loadProgress } from '../lib/progress.svelte.ts';
  import type { BookCard as Card, FreeBook } from '../lib/types.ts';
  import { Search, X, Clock, Sparkles, Headphones, BookOpen, WifiOff, RotateCw } from '@lucide/svelte';
  import { listDownloads } from '../lib/downloads.svelte.ts';
  import { net } from '../lib/net.svelte.ts';
  import { peek } from '../lib/api.ts';
  import Cover from '../components/Cover.svelte';
  import type { Download } from '../lib/store.ts';

  let q = $state(router.route.query.get('q') ?? '');
  type Format = '' | 'audio' | 'ebook';
  let format = $state<Format>((router.route.query.get('format') as Format) || '');
  let results = $state<Card[]>([]);
  let free = $state<FreeBook[]>([]);
  let freeAll: FreeBook[] = [];
  let loading = $state(false);
  let searched = $state('');
  let total = $state(0);
  let genres = $state<{ name: string; count: number }[]>([]);
  let recent = $state<string[]>(JSON.parse(localStorage.getItem('bh.recent') ?? '[]'));
  let input: HTMLInputElement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let seq = 0;
  /** The search could not reach the server (offline, or trouble there): not the same as "nothing found". */
  let failed = $state('');
  let downloaded: Download[] = [];
  let offlineHits = $state<Download[]>([]);
  /** Popular right now, from the last home page: something to tap before you type. */
  const popular = (peek<{ popular?: { denmark?: Card[] } }>('home.all')?.popular?.denmark ?? []).slice(0, 8);

  onMount(() => {
    loadProgress();
    if (!q) setTimeout(() => input?.focus(), 350);
    void listDownloads().then((d) => {
      downloaded = d.filter((x) => x.status === 'done');
      matchFree();
    });
    cached('free', 600_000, () => api.get<{ books: FreeBook[] }>('/api/free').then((r) => r.books)).then((books) => {
      freeAll = books;
      matchFree();
    }).catch(() => {});
    cached('genres', 3600_000, () => api.get<{ genres: { name: string; count: number }[] }>('/api/catalog/genres').then((r) => r.genres)).then((g) => (genres = g.slice(0, 14))).catch(() => {});
    cached('catalog.count', 3600_000, () => api.get<{ total: number }>('/api/catalog/count')).then((s) => (total = s.total)).catch(() => {});
  });

  const fold = (s: string) => s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
  function matchFree() {
    const words = fold(q).split(/\s+/).filter(Boolean);
    offlineHits = words.length ? downloaded.filter((d) => words.every((w) => fold(`${d.title} ${d.author ?? ''}`).includes(w))).slice(0, 8) : [];
    free = words.length
      ? freeAll.filter((b) => {
          const hay = fold(`${b.title} ${b.author ?? ''} ${b.reader ?? ''}`);
          return words.every((w) => hay.includes(w));
        }).slice(0, 6)
      : [];
  }

  async function run(term: string) {
    const my = ++seq;
    if (!term.trim()) {
      results = [];
      searched = '';
      loading = false;
      return;
    }
    loading = true;
    try {
      const r = await api.get<{ results: Card[] }>(`/api/catalog/search?q=${encodeURIComponent(term)}&limit=60${format ? `&format=${format}` : ''}`);
      if (my !== seq) return;
      results = r.results;
      searched = term;
      failed = '';
    } catch {
      if (my === seq) {
        results = [];
        failed = term;
      }
    } finally {
      if (my === seq) loading = false;
    }
  }

  $effect(() => {
    const term = q;
    void format;
    clearTimeout(timer);
    matchFree();
    const qs = new URLSearchParams();
    if (term) qs.set('q', term);
    if (format) qs.set('format', format);
    history.replaceState(history.state, '', qs.size ? `/search?${qs}` : '/search');
    timer = setTimeout(() => run(term), 160);
  });

  function remember() {
    const term = q.trim();
    if (term.length < 2) return;
    recent = [term, ...recent.filter((r) => r.toLowerCase() !== term.toLowerCase())].slice(0, 8);
    localStorage.setItem('bh.recent', JSON.stringify(recent));
  }
  function clearRecent() {
    recent = [];
    localStorage.removeItem('bh.recent');
  }
</script>

<main class="pb-nav relative z-10" style="--content-max: 56rem">
  <header class="pt-safe sticky top-0 z-20 bg-gradient-to-b from-ink-950 via-ink-950/95 to-ink-950/0 px-4 pb-4">
    <h1 class="pt-3 font-display text-[2rem] font-semibold tracking-tight">{t('nav.search')}</h1>
    <form class="relative mt-3" onsubmit={(e) => { e.preventDefault(); remember(); input.blur(); }}>
      <Search size={19} class="pointer-events-none absolute top-1/2 left-4 z-10 -translate-y-1/2 text-cream-400" />
      <input
        bind:this={input}
        bind:value={q}
        type="search"
        enterkeyhint="search"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        placeholder={t('search.placeholder')}
        class="glass-strong h-13 w-full rounded-2xl pr-12 pl-12 text-[1rem] text-cream-50 placeholder:text-cream-500 focus:ring-2 focus:ring-ember-400/50 focus:outline-none [&::-webkit-search-cancel-button]:hidden"
      />
      {#if q}
        <button type="button" {@attach haptic()} class="absolute top-1/2 right-2.5 grid h-8 w-8 -translate-y-1/2 place-items-center rounded-full bg-cream-50/10" onclick={() => { q = ''; input.focus(); }} aria-label={t('search.clear')}>
          <X size={16} />
        </button>
      {/if}
      {#if loading}<div class="absolute right-4 bottom-0 left-4 h-px overflow-hidden"><div class="shimmer h-full w-full"></div></div>{/if}
    </form>
    <div class="mt-3 flex gap-2" role="radiogroup" aria-label={t('discover.format.all')}>
      {#each [['', t('discover.format.all'), null], ['audio', t('discover.format.audio'), Headphones], ['ebook', t('discover.format.ebook'), BookOpen]] as const as [f, label, Icon] (f)}
        <button
          {@attach haptic('selection')}
          role="radio"
          aria-checked={format === f}
          class="flex min-h-9 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-small font-semibold transition-colors {format === f ? 'bg-cream-50 text-ink-950' : 'bg-cream-50/6 text-cream-300 active:bg-cream-50/12'}"
          onclick={() => (format = f)}
        >{#if Icon}<Icon size={14} />{/if}{label}</button>
      {/each}
    </div>
  </header>

  {#if !q}
    <div class="px-5">
      {#if total}
        <p class="flex items-center gap-2 text-sm text-cream-400"><Sparkles size={15} class="text-ember-300" />{t('search.hint', { n: total.toLocaleString(i18n.locale === 'da' ? 'da-DK' : 'en-GB') })}</p>
      {/if}
      {#if recent.length}
        <div class="mt-6 flex items-baseline justify-between">
          <h2 class="font-display text-lg font-semibold">{t('search.recent')}</h2>
          <button class="text-sm text-ember-300" onclick={clearRecent}>{t('search.clear')}</button>
        </div>
        <ul class="mt-2">
          {#each recent as r (r)}
            <li>
              <button class="flex w-full items-center gap-3 border-b border-cream-50/6 py-3.5 text-left text-cream-100" onclick={() => (q = r)}>
                <Clock size={16} class="text-cream-500" />{r}
              </button>
            </li>
          {/each}
        </ul>
      {/if}
      {#if popular.length}
        <h2 class="mt-8 font-display text-lg font-semibold">{t('search.popular')}</h2>
        <div class="fade-end -mx-5 mt-3 flex gap-3 overflow-x-auto px-5 pb-1">
          {#each popular as b (b.id)}
            <a href="/book/{b.id}" {@attach link} class="w-24 shrink-0 active:scale-95">
              <Cover id={b.id} size={160} title={b.title} class="h-24 w-24" rounded="rounded-xl" />
              <p class="mt-1.5 line-clamp-2 text-meta text-cream-200">{b.title}</p>
            </a>
          {/each}
        </div>
      {/if}
      {#if genres.length}
        <h2 class="mt-8 font-display text-lg font-semibold">{t('search.browse')}</h2>
        <div class="mt-3 flex flex-wrap gap-2">
          {#each genres as g (g.name)}
            <a href="/discover?genre={encodeURIComponent(g.name)}" {@attach link} class="rounded-full bg-cream-50/6 px-3.5 py-2 text-small text-cream-200 ring-1 ring-cream-50/8 active:bg-cream-50/12">{genreName(g.name)}</a>
          {/each}
        </div>
      {/if}
    </div>
  {:else}
    <div class="px-3" onclick={remember} role="presentation">
      {#if free.length && format !== 'ebook'}
        <p class="px-2 pb-1 text-2xs font-semibold tracking-[0.14em] text-ember-300 uppercase">{t('home.danishFree')}</p>
        {#each free as b, i (b.id)}
          <BookRow id={b.id} href="/free/{b.id}" coverSrc={freeCover(b.coverUrl, 160)} title={b.title} author={b.author} narrator={b.reader} duration={b.duration} index={i} />
        {/each}
        <div class="my-3 h-px bg-cream-50/8"></div>
      {/if}
      {#each results as b, i (b.id)}
        {@const p = progress.map[b.id]}
        <BookRow id={b.id} title={b.title} author={b.author} narrator={b.narrator} duration={b.duration} danishTitle={b.danishTitle} progress={p?.progress} finished={p?.isFinished} index={i} versions={b.versions} formats={b.formats} rating={b.rating} seriesLabel={b.seriesName ? [seriesBadge(b.seriesSeq), b.seriesName].filter(Boolean).join(' · ') : ''} />
      {/each}
      {#if loading && !results.length && !free.length}<RowSkeleton count={6} />{/if}
      {#if failed && !loading}
        <div class="mx-2 my-3 rounded-2xl bg-cream-50/5 px-5 py-6 text-center ring-1 ring-cream-50/8">
          <WifiOff size={22} class="mx-auto text-cream-400" />
          <p class="mt-2 text-cream-200">{net.online ? t('search.failed') : t('search.offline')}</p>
          {#if offlineHits.length}<p class="mt-1 text-sm text-cream-500">{t('search.offlineHits')}</p>{/if}
          {#if net.online}
            <button class="mt-4 inline-flex items-center gap-2 rounded-full bg-cream-50/10 px-4 py-2 text-sm font-semibold active:scale-95" onclick={() => run(q)}><RotateCw size={15} />{t('crash.retry')}</button>
          {/if}
        </div>
      {/if}
      {#if offlineHits.length && (failed || !net.online)}
        <p class="px-2 pt-2 pb-1 text-2xs font-semibold tracking-[0.14em] text-ember-300 uppercase">{t('library.downloads')}</p>
        {#each offlineHits as d, i (d.id)}
          <BookRow id={d.id} href={d.kind === 'free' ? `/free/${d.id}` : `/book/${d.id}`} title={d.title} author={d.author} index={i} />
        {/each}
      {/if}
      {#if !loading && !failed && searched && !results.length && !free.length}
        <div class="px-6 py-16 text-center">
          <p class="text-cream-300">{t('search.empty', { q: searched })}</p>
          <p class="mt-2 text-sm text-cream-500">{format ? t('search.emptyFormat') : t('search.emptyTip')}</p>
          {#if format}<button class="mt-4 rounded-full bg-cream-50/8 px-4 py-2 text-sm font-semibold" onclick={() => (format = '')}>{t('search.allFormats')}</button>{/if}
        </div>
      {/if}
    </div>
  {/if}
</main>
