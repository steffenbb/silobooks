<script lang="ts">
  import StatsCard from '../components/StatsCard.svelte';
  import RowSkeleton from '../components/RowSkeleton.svelte';
  import { onMount } from 'svelte';
  import BookRow from '../components/BookRow.svelte';
  import FollowButton from '../components/FollowButton.svelte';
  import { abs, api, cached, peek, invalidate, freeCover } from '../lib/api.ts';
  import { hideFromContinue, isHidden, loadHidden, hidden } from '../lib/continue.svelte.ts';
  import { link } from '../lib/router.svelte.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import { router } from '../lib/router.svelte.ts';
  import { t, formatDuration, bytes, i18n, type Key } from '../lib/i18n.svelte.ts';
  import { progress, loadProgress, inProgress, finished } from '../lib/progress.svelte.ts';
  import { downloads, listDownloads, refreshDownloads, removeDownload } from '../lib/downloads.svelte.ts';
  import { haptic, buzz } from '../lib/haptics.ts';
  import type { BookCard as Card, FreeBook } from '../lib/types.ts';
  import type { Download } from '../lib/store.ts';
  import { swipeAway, fadeMore } from '../lib/swipe.ts';
  import { player, playAbs, playFree, toggle } from '../lib/player.svelte.ts';
  import { navigate, openSheet } from '../lib/router.svelte.ts';
  import { Trash2, Headphones, BookmarkMinus, PenLine, Mic, Library as LibraryIcon, X, Play, Pause, BookOpen, EyeOff, ArrowDownUp, WifiOff, ChevronDown, ExternalLink } from '@lucide/svelte';
  import { net } from '../lib/net.svelte.ts';

  type Tab = 'progress' | 'wish' | 'finished' | 'downloads' | 'follows' | 'free';
  const MAIN: Tab[] = ['progress', 'wish', 'finished'];
  const MORE: Tab[] = ['downloads', 'follows', 'free'];
  const labels: Record<Tab, Parameters<typeof t>[0]> = {
    progress: 'library.inProgress',
    wish: 'wish.title',
    follows: 'follow.title',
    finished: 'library.finished',
    downloads: 'library.downloads',
    free: 'library.free',
  };
  let tab = $state<Tab>((router.route.query.get('tab') as Tab) || (navigator.onLine ? 'progress' : 'downloads'));
  // Offline: only what is on the device can play, so that is all that shows unless you ask.
  let onlyDl = $state(!navigator.onLine);
  $effect(() => {
    if (!net.online) onlyDl = true;
  });
  let cards = $state<Record<string, Card>>({});
  let dls = $state<Download[]>([]);
  // Downloads: newest first, or biggest first to make room.
  let dlSort = $state<'new' | 'size'>('new');
  const dlShown = $derived([...dls].sort((a, b) => (dlSort === 'size' ? b.bytesTotal - a.bytesTotal : b.createdAt - a.createdAt)));
  const dlFinished = $derived(dls.filter((d) => d.status === 'done' && progress.map[d.id]?.isFinished));
  const dlFinishedBytes = $derived(dlFinished.reduce((n, d) => n + d.bytesTotal, 0));

  /** Off the list at once, gone for real after a few seconds unless you undo it. */
  function removeLater(list: Download[]) {
    const ids = new Set(list.map((d) => d.id));
    const before = dls;
    dls = dls.filter((x) => !ids.has(x.id));
    let undone = false;
    const timer = setTimeout(async () => {
      if (undone) return;
      for (const id of ids) await removeDownload(id);
    }, 5000);
    toast(list.length === 1 ? t('downloads.removed', { title: list[0]!.title }) : t('downloads.removedN', { n: list.length }), 'check', 5000, {
      label: t('common.undo'),
      run: () => {
        undone = true;
        clearTimeout(timer);
        dls = before;
      },
    });
  }
  let free = $state<FreeBook[]>(peek('free') ?? []);
  let freeLoaded = $state((peek<FreeBook[]>('free')?.length ?? 0) > 0);
  type Reading = { book: Card; progress: number; updatedAt: number };
  let reading = $state<Reading[]>(peek('lib.reading') ?? []);
  let readDone = $state<Reading[]>(peek('lib.readDone') ?? []);
  type FreeListen = { book: FreeBook; progress: number; currentTime: number; duration: number; updatedAt: number };
  let freeNow = $state<FreeListen[]>(peek('lib.freeNow') ?? []);
  let wish = $state<Card[]>(peek('wishlist') ?? []);
  type Follow = { kind: 'author' | 'series' | 'narrator'; name: string; created_at: number };
  let follows = $state<Follow[]>(peek('follows') ?? []);

  // From TrackHyggeren: books finished there (also before this app), and actors and directors followed there.
  type Elsewhere = { book: Card; finished_at: number };
  let readBefore = $state<Elsewhere[]>(peek<Elsewhere[]>('th.finished') ?? []);
  type Person = { tmdb_id: number; name: string; image: string | null; department: string; url: string };
  let people = $state<Person[]>(peek<{ people: Person[] }>('th.people')?.people ?? []);
  const DEPT: Record<string, Key> = { Acting: 'together.acting', Directing: 'together.directing', Writing: 'together.writing' };
  const shownReadBefore = $derived.by(() => {
    const here = new Set(shownFinished.map((r) => r.id));
    return readBefore.filter((x) => !here.has(x.book.id));
  });

  onMount(() => {
    cached('th.finished', 3600_000, () => api.get<{ items: Elsewhere[] }>('/api/th/finished').then((r) => (Array.isArray(r?.items) ? r.items.filter((x) => x?.book) : []))).then((r) => (readBefore = r)).catch(() => {});
    cached('th.people', 600_000, () => api.get<{ people: Person[] }>('/api/th/people')).then((r) => (people = Array.isArray(r?.people) ? r.people : [])).catch(() => {});
  });

  onMount(() => {
    loadProgress(true);
    refreshDownloads().then(() => listDownloads()).then((d) => (dls = d.sort((a, b) => b.createdAt - a.createdAt)));
    cached('free', 600_000, () => api.get<{ books: FreeBook[] }>('/api/free').then((r) => r.books))
      .then((b) => (free = b))
      .catch(() => {})
      .finally(() => (freeLoaded = true));
    cached('lib.reading', 30_000, () => api.get<{ items: Reading[] }>('/api/ebooks/reading?limit=200').then((r) => r.items)).then((r) => (reading = r)).catch(() => {});
    loadHidden();
    cached('lib.freeNow', 30_000, () => api.get<{ items: FreeListen[] }>('/api/free/listening?limit=200').then((r) => r.items)).then((r) => (freeNow = r)).catch(() => {});
    cached('lib.readDone', 60_000, () => api.get<{ items: Reading[] }>('/api/ebooks/finished').then((r) => r.items)).then((r) => (readDone = r)).catch(() => {});
    cached('wishlist', 30_000, () => api.get<{ results: Card[] }>('/api/wishlist').then((r) => r.results)).then((r) => (wish = r)).catch(() => {});
    cached('follows', 30_000, () => api.get<{ follows: Follow[] }>('/api/follows').then((r) => r.follows)).then((r) => (follows = r)).catch(() => {});
  });

  // Titles for progress entries come from the local catalogue, in one request.
  const asked = new Set<string>();
  $effect(() => {
    const ids = [...inProgress(), ...finished()].map((p) => p.libraryItemId).filter((id) => !cards[id] && !asked.has(id));
    if (!ids.length) return;
    for (const id of ids) asked.add(id);
    api
      .post<{ cards: Record<string, Card> }>('/api/books/cards', { ids })
      .then((r) => (cards = { ...cards, ...r.cards }))
      .catch(() => ids.forEach((id) => asked.delete(id)));
  });

  /** Listening and reading in one list, most recent first. */
  type Row = { id: string; title: string; author: string | null; danishTitle: string | null; progress: number; duration: number | null; at: number; ebook: boolean; href?: string; cover?: string };
  const progressRows = $derived.by(() => {
    const rows: Row[] = inProgress().map((p) => {
      const c = cards[p.libraryItemId];
      return { id: p.libraryItemId, title: c?.title ?? '…', author: c?.author ?? null, danishTitle: c?.danishTitle ?? null, progress: p.progress, duration: p.duration - p.currentTime, at: p.lastUpdate, ebook: false };
    });
    for (const r of reading) rows.push({ id: r.book.id, title: r.book.title, author: r.book.author, danishTitle: r.book.danishTitle ?? null, progress: r.progress, duration: null, at: r.updatedAt, ebook: true });
    for (const r of freeNow)
      rows.push({ id: r.book.id, title: r.book.title, author: r.book.author, danishTitle: null, progress: r.progress, duration: r.duration - r.currentTime, at: r.updatedAt, ebook: false, href: `/free/${r.book.id}`, cover: freeCover(r.book.coverUrl, 160) });
    void hidden.map;
    return rows.filter((r) => !isHidden(r.id, r.at)).sort((a, b) => b.at - a.at);
  });
  const finishedRows = $derived.by(() => {
    const rows: Row[] = finished().map((p) => {
      const c = cards[p.libraryItemId];
      return { id: p.libraryItemId, title: c?.title ?? '…', author: c?.author ?? null, danishTitle: c?.danishTitle ?? null, progress: 1, duration: p.duration, at: p.lastUpdate, ebook: false };
    });
    for (const r of readDone) rows.push({ id: r.book.id, title: r.book.title, author: r.book.author, danishTitle: r.book.danishTitle ?? null, progress: 1, duration: null, at: r.updatedAt, ebook: true });
    return rows.sort((a, b) => b.at - a.at);
  });

  /** Carry on with a row's book straight from the list. */
  async function resumeRow(r: Row) {
    buzz('medium');
    if (r.ebook) return navigate(`/read/${encodeURIComponent(r.id)}`);
    if (player.now?.id === r.id) {
      toggle();
      return;
    }
    try {
      if (r.href?.startsWith('/free/')) {
        const b = await cached(`free.${r.id}`, 600_000, () => api.get<FreeBook>(`/api/free/${r.id}`));
        if (!b.tracks) throw new Error('no tracks');
        await playFree({ id: b.id, title: b.title, author: b.author, reader: b.reader, coverUrl: b.coverUrl, duration: b.duration, tracks: b.tracks });
      } else await playAbs(r.id);
      openSheet('player');
    } catch {
      toast(t('player.error'), 'error');
    }
  }

  // Sorting and a format filter for the book lists
  type LibSort = 'recent' | 'title' | 'author' | 'progress';
  type LibFormat = '' | 'audio' | 'ebook';
  let libSort = $state<LibSort>((localStorage.getItem('bh.lib.sort') as LibSort) || 'recent');
  let libFormat = $state<LibFormat>((localStorage.getItem('bh.lib.format') as LibFormat) || '');
  $effect(() => {
    localStorage.setItem('bh.lib.sort', libSort);
    localStorage.setItem('bh.lib.format', libFormat);
  });
  const coll = new Intl.Collator(i18n.locale, { sensitivity: 'base', numeric: true });
  function arrange<T extends { id: string; title: string; author: string | null; ebook?: boolean; progress?: number; at?: number; format?: string }>(rows: T[]): T[] {
    const isEb = (r: T) => r.ebook ?? r.format === 'ebook';
    let list = libFormat ? rows.filter((r) => (libFormat === 'ebook' ? isEb(r) : !isEb(r))) : [...rows];
    if (onlyDl && !net.online) list = list.filter((r) => downloads.map[r.id]?.status === 'done');
    if (libSort === 'title') list.sort((a, b) => coll.compare(a.title, b.title));
    else if (libSort === 'author') list.sort((a, b) => coll.compare(a.author ?? '~', b.author ?? '~') || coll.compare(a.title, b.title));
    else if (libSort === 'progress') list.sort((a, b) => (b.progress ?? 0) - (a.progress ?? 0));
    return list;
  }
  const shownProgress = $derived(arrange(progressRows));
  const shownFinished = $derived(arrange(finishedRows));
  const shownWish = $derived(arrange(wish));

  async function unwish(id: string) {
    buzz('selection');
    const before = wish;
    wish = wish.filter((b) => b.id !== id);
    try {
      await api.del(`/api/wishlist/${encodeURIComponent(id)}`);
      invalidate('wishlist');
      invalidate(`wish.${id}`);
    } catch {
      wish = before;
      toast(t('common.error'), 'error');
    }
  }
  const FOLLOW_ICON = { author: PenLine, narrator: Mic, series: LibraryIcon };
  const followHref = (f: Follow) =>
    f.kind === 'series' ? `/discover?series=${encodeURIComponent(f.name)}&sort=series` : `/discover?${f.kind}=${encodeURIComponent(f.name)}`;

  function select(x: Tab) {
    buzz('selection');
    tab = x;
    history.replaceState(history.state, '', `/library?tab=${x}`);
  }

</script>

<main class="pb-nav relative z-10 lg:grid lg:grid-cols-[23rem_minmax(0,1fr)] lg:items-start lg:gap-2" style="--content-max: 80rem">
  <!-- wide screens: your day and week stay on the left while the lists scroll on the right -->
  <div class="lg:sticky lg:top-0 lg:pb-6">
  <header class="pt-safe px-5">
    <h1 class="pt-3 font-display text-[2rem] font-semibold tracking-tight">{t('library.title')}</h1>
  </header>

  <StatsCard />
  </div>

  <div class="min-w-0 lg:pt-4">

  <div {@attach fadeMore} class="no-scrollbar sticky top-0 z-20 mt-4 flex gap-2 overflow-x-auto bg-ink-950/85 px-5 py-2.5 backdrop-blur-xl" style="padding-top: max(0.625rem, var(--safe-top));" role="tablist">
    {#snippet tabButton(x: Tab, klass = '')}
      <button
        role="tab"
        aria-selected={tab === x}
        {@attach (el: HTMLElement) => { if (tab === x) el.scrollIntoView({ inline: 'nearest', block: 'nearest' }); }}
        class="relative shrink-0 rounded-full px-3.5 py-2 text-small font-semibold transition-colors {tab === x ? 'bg-cream-50 text-ink-950' : 'bg-cream-50/6 text-cream-300'} {klass}"
        onclick={() => select(x)}
      >
        {t(labels[x])}
        {#if x === 'downloads' && dls.length}<span class="ml-1 opacity-60">{dls.length}</span>{/if}
        {#if x === 'wish' && wish.length}<span class="ml-1 opacity-60">{wish.length}</span>{/if}
        {#if x === 'follows' && follows.length}<span class="ml-1 opacity-60">{follows.length}</span>{/if}
      </button>
    {/snippet}
    {#each MAIN as x (x)}{@render tabButton(x)}{/each}
    <!-- wide screens have room for all; phones keep the rarer lists behind "Mere" -->
    {#each MORE as x (x)}{@render tabButton(x, 'hidden lg:block')}{/each}
    <label
      {@attach (el: HTMLElement) => {
        // the chosen one of "Mere" is the last chip: show the row's end, past the fade
        // (again when counts arrive and widen the row)
        void [wish.length, follows.length, dls.length];
        if (MORE.includes(tab)) requestAnimationFrame(() => el.parentElement?.scrollTo({ left: el.parentElement.scrollWidth }));
      }}
      class="relative flex shrink-0 items-center gap-1 rounded-full py-2 pr-2.5 pl-3.5 text-small font-semibold transition-colors lg:hidden {MORE.includes(tab) ? 'bg-cream-50 text-ink-950' : 'bg-cream-50/6 text-cream-300'}">
      {MORE.includes(tab) ? t(labels[tab]) : t('library.more')}<ChevronDown size={14} />
      <select class="absolute inset-0 opacity-0" value={MORE.includes(tab) ? tab : ''} onchange={(e) => select((e.currentTarget as HTMLSelectElement).value as Tab)} aria-label={t('common.more')}>
        <option value="" disabled>{t('library.more')}</option>
        {#each MORE as x (x)}<option value={x}>{t(labels[x])}{x === 'follows' && follows.length ? ` (${follows.length})` : x === 'downloads' && dls.length ? ` (${dls.length})` : ''}</option>{/each}
      </select>
    </label>
  </div>

  {#if tab === 'progress' || tab === 'finished' || tab === 'wish'}
    <div class="flex items-center gap-2 px-5 pt-1 pb-1">
      <label class="relative flex items-center gap-1.5 rounded-full bg-cream-50/6 py-1.5 pr-3 pl-2.5 text-meta font-semibold text-cream-200">
        <ArrowDownUp size={13} class="text-ember-300" />{t(`library.sort.${libSort}`)}
        <select class="absolute inset-0 opacity-0" bind:value={libSort} aria-label={t('discover.sort')}>
          {#each (tab === 'progress' ? ['recent', 'title', 'author', 'progress'] : ['recent', 'title', 'author']) as o (o)}<option value={o}>{t(`library.sort.${o as LibSort}`)}</option>{/each}
        </select>
      </label>
      {#if !net.online}
        <button
          class="flex items-center gap-1.5 rounded-full py-1.5 pr-3 pl-2.5 text-meta font-semibold transition-colors {onlyDl ? 'bg-ember-400/20 text-ember-200' : 'bg-cream-50/6 text-cream-300'}"
          aria-pressed={onlyDl}
          onclick={() => { buzz('selection'); onlyDl = !onlyDl; }}
        ><WifiOff size={13} />{t('offline.only')}</button>
      {/if}
      <div class="ml-auto flex rounded-full bg-cream-50/6 p-0.5" role="radiogroup" aria-label={t('discover.format.all')}>
        {#each [['', t('discover.format.all'), null], ['audio', null, Headphones], ['ebook', null, BookOpen]] as const as [f, label, Icon] (f)}
          <button
            role="radio"
            aria-checked={libFormat === f}
            aria-label={label ?? (f === 'audio' ? t('discover.format.audio') : t('discover.format.ebook'))}
            class="flex min-w-9 items-center justify-center rounded-full px-2.5 py-1 text-meta font-semibold transition-colors {libFormat === f ? 'bg-cream-50 text-ink-950' : 'text-cream-300'}"
            onclick={() => { buzz('selection'); libFormat = f; }}
          >{#if Icon}<Icon size={14} />{:else}{label}{/if}</button>
        {/each}
      </div>
    </div>
  {/if}

  <div class="px-3 pt-2">
    {#if tab === 'progress'}
      {#each shownProgress as r, i (r.id)}
        {@const playing = player.now?.id === r.id && player.playing}
        {#if r.title === '…'}<RowSkeleton />{:else}
        <div class="relative overflow-hidden rounded-2xl" style="--swipe: 0">
          <div class="absolute inset-0 flex items-center justify-end rounded-2xl bg-red-500/20 pr-6 text-red-200" style="opacity: var(--swipe)" aria-hidden="true">
            <span class="flex items-center gap-2 text-small font-semibold"><EyeOff size={18} />{t('continue.removeShort')}</span>
          </div>
          <div class="relative rounded-2xl bg-ink-950" {@attach swipeAway(() => hideFromContinue(r.id))}>
            <BookRow id={r.id} href={r.href} coverSrc={r.cover} title={r.title} author={r.author} danishTitle={r.danishTitle} duration={r.duration} progress={r.progress} index={i}>
              {#snippet trailing()}
                <button
                  class="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-cream-50/10 text-cream-50 active:scale-90"
                  onclick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    resumeRow(r);
                  }}
                  aria-label={r.ebook ? t('ebook.read') : playing ? t('player.pause') : t('book.resume')}
                >
                  {#if r.ebook}<BookOpen size={18} />{:else if playing}<Pause size={18} fill="currentColor" />{:else}<Play size={18} fill="currentColor" class="translate-x-[1px]" />{/if}
                </button>
                <button
                  class="grid h-10 w-9 shrink-0 place-items-center rounded-full text-cream-500 active:bg-cream-50/10"
                  onclick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    buzz('selection');
                    hideFromContinue(r.id);
                  }}
                  aria-label={t('continue.remove', { title: r.title })}
                  title={t('continue.removeShort')}
                ><X size={17} /></button>
              {/snippet}
            </BookRow>
          </div>
        </div>
        {/if}
      {:else}
        {#if progress.loaded}{@render empty(t('library.emptyProgress'))}{:else}<RowSkeleton count={4} />{/if}
      {/each}
    {:else if tab === 'wish'}
      {#each shownWish as b, i (b.id)}
        <BookRow id={b.id} title={b.title} author={b.author} narrator={b.narrator} danishTitle={b.danishTitle} duration={b.duration} rating={b.rating} index={i}>
          {#snippet trailing()}
            <button
              class="grid h-10 w-10 shrink-0 place-items-center rounded-full text-cream-400 active:bg-cream-50/10"
              onclick={(e) => { e.preventDefault(); e.stopPropagation(); unwish(b.id); }}
              aria-label={t('wish.remove')}
            ><BookmarkMinus size={18} /></button>
          {/snippet}
        </BookRow>
      {:else}
        {@render empty(t('wish.empty'))}
      {/each}
    {:else if tab === 'follows'}
      {#each follows as f (f.kind + f.name)}
        {@const Icon = FOLLOW_ICON[f.kind]}
        <div class="flex items-center gap-3 rounded-2xl px-2 py-2.5">
          <span class="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-ember-400/12 text-ember-300"><Icon size={18} /></span>
          <a href={followHref(f)} {@attach link} class="min-w-0 flex-1">
            <span class="block text-2xs text-cream-500">{t(`follow.kind.${f.kind}`)}</span>
            <span class="block truncate font-semibold text-cream-50">{f.name}</span>
          </a>
          <FollowButton kind={f.kind} name={f.name} compact />
        </div>
      {:else}
        {#if !people.length}{@render empty(t('follow.empty'))}{/if}
      {/each}
      {#if people.length}
        <h3 class="mt-6 px-2 font-display text-lg font-semibold">{t('together.people')}</h3>
        <p class="px-2 text-meta text-cream-400">{t('together.peopleSub')}</p>
        {#each people as p (p.tmdb_id)}
          <a href={p.url} target="_blank" rel="noopener" class="flex items-center gap-3 rounded-2xl px-2 py-2.5 active:bg-cream-50/6">
            {#if p.image}<img src={p.image} alt="" loading="lazy" class="h-11 w-11 shrink-0 rounded-full object-cover" />{:else}<span class="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-cream-50/8 font-semibold">{p.name.slice(0, 1)}</span>{/if}
            <span class="min-w-0 flex-1">
              <span class="block text-2xs text-cream-500">{DEPT[p.department] ? t(DEPT[p.department]!) : p.department}</span>
              <span class="block truncate font-semibold text-cream-50">{p.name}</span>
            </span>
            <ExternalLink size={15} class="shrink-0 text-cream-500" />
          </a>
        {/each}
      {/if}
    {:else if tab === 'finished'}
      {#each shownFinished as r, i (r.id)}
        {#if r.title === '…'}<RowSkeleton />{:else}<BookRow id={r.id} title={r.title} author={r.author} danishTitle={r.danishTitle} duration={r.duration} finished index={i} />{/if}
      {:else}
        {#if !shownReadBefore.length}{@render empty(t('library.emptyFinished'))}{/if}
      {/each}
      {#if shownReadBefore.length}
        <h3 class="mt-6 px-2 font-display text-lg font-semibold">{t('together.readBefore')}</h3>
        <p class="mb-1 px-2 text-meta text-cream-400">{t('together.readBeforeSub')}</p>
        {#each shownReadBefore as x, i (x.book.id)}
          <BookRow id={x.book.id} title={x.book.title} author={x.book.author} danishTitle={x.book.danishTitle} duration={x.book.duration} finished index={i} />
        {/each}
      {/if}
    {:else if tab === 'downloads'}
      <div class="mx-2 mb-3 rounded-2xl bg-cream-50/4 p-3.5 ring-1 ring-cream-50/6">
        <div class="flex justify-between text-xs text-cream-300">
          <span>{t('library.storage', { used: bytes(downloads.usage) })}</span>
          {#if downloads.quota}<span class="text-cream-500">{bytes(downloads.quota)}</span>{/if}
        </div>
        <div class="mt-2 h-1.5 overflow-hidden rounded-full bg-cream-50/10">
          <div class="ember-gradient h-full rounded-full" style="width: {downloads.quota ? Math.max(1, (downloads.usage / downloads.quota) * 100) : 0}%"></div>
        </div>
      </div>
      {#if dls.length > 1 || dlFinished.length}
        <div class="mx-2 mb-2 flex flex-wrap items-center gap-2">
          <button {@attach haptic('selection')} class="flex min-h-9 items-center gap-1.5 rounded-full bg-cream-50/6 px-3.5 py-1.5 text-small font-semibold text-cream-200 active:bg-cream-50/12" onclick={() => (dlSort = dlSort === 'new' ? 'size' : 'new')}>
            <ArrowDownUp size={13} class="text-ember-300" />{dlSort === 'new' ? t('downloads.sortNew') : t('downloads.sortSize')}
          </button>
          {#if dlFinished.length}
            <button {@attach haptic('warning')} class="ml-auto flex min-h-9 items-center gap-1.5 rounded-full bg-cream-50/6 px-3.5 py-1.5 text-small font-semibold text-cream-200 active:bg-red-500/15" onclick={() => removeLater(dlFinished)}>
              <Trash2 size={13} />{t('downloads.removeFinished', { n: dlFinished.length, size: bytes(dlFinishedBytes) })}
            </button>
          {/if}
        </div>
      {/if}
      {#each dlShown as d, i (d.id)}
        {@const st = downloads.map[d.id]}
        {#if st}
          <BookRow
            id={d.id}
            href={d.kind === 'free' ? `/free/${d.id}` : undefined}
            coverSrc={d.kind === 'free' ? freeCover((d.item as FreeBook).coverUrl, 160) : undefined}
            title={d.title}
            author={st.status === 'done' ? `${progress.map[d.id]?.isFinished ? `${t('downloads.finished')} · ` : d.author ? `${d.author} · ` : ''}${bytes(d.bytesTotal)}` : `${Math.round(st.progress * 100)}% · ${bytes(d.bytesTotal)}`}
            index={i}
          >
            {#snippet trailing()}
              <button
                {@attach haptic('warning')}
                class="grid h-10 w-10 shrink-0 place-items-center rounded-full text-cream-400 active:bg-red-500/15 active:text-red-300"
                onclick={(e) => { e.preventDefault(); e.stopPropagation(); removeLater([d]); }}
                aria-label={t('book.removeDownload')}
              ><Trash2 size={18} /></button>
            {/snippet}
          </BookRow>
        {/if}
      {:else}
        {@render empty(t('library.emptyDownloads'))}
      {/each}
    {:else}
      <p class="px-2 pb-2 text-sm text-cream-400">{t('free.sub')}</p>
      {#each free as b, i (b.id)}
        <BookRow id={b.id} href="/free/{b.id}" coverSrc={freeCover(b.coverUrl, 160)} title={b.title} author={b.author} narrator={b.reader} duration={b.duration} index={i} />
      {:else}
        {#if freeLoaded}{@render empty(t('free.empty'))}{:else}<RowSkeleton count={5} />{/if}
      {/each}
    {/if}
  </div>
  </div>
</main>

{#snippet empty(text: string)}
  <div class="flex flex-col items-center px-10 py-16 text-center">
    <div class="grid h-16 w-16 place-items-center rounded-full bg-cream-50/6"><Headphones size={28} class="text-ember-300" /></div>
    <p class="mt-4 text-cream-300">{text}</p>
  </div>
{/snippet}
