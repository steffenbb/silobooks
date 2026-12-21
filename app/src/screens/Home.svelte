<script lang="ts">
  import { onMount } from 'svelte';
  import BookCard from '../components/BookCard.svelte';
  import Shelf from '../components/Shelf.svelte';
  import Cover from '../components/Cover.svelte';
  import ProgressBar from '../components/ProgressBar.svelte';
  import WeekSummary from '../components/WeekSummary.svelte';
  import { abs, api, cached, invalidate, peek, coverUrl, freeCover } from '../lib/api.ts';
  import { auth } from '../lib/auth.svelte.ts';
  import { t, i18n, genreName, greeting, formatDuration, type Key } from '../lib/i18n.svelte.ts';
  import { link, navigate, openSheet } from '../lib/router.svelte.ts';
  import { progress, loadProgress, inProgress, finished } from '../lib/progress.svelte.ts';
  import { playAbs, playFree, player } from '../lib/player.svelte.ts';
  import { hideFromContinue, isHidden, applyHidden, hidden } from '../lib/continue.svelte.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import { moodColor, setAmbient } from '../lib/color.ts';
  import { haptic } from '../lib/haptics.ts';
  import { settings } from '../lib/settings.svelte.ts';
  import { listDownloads } from '../lib/downloads.svelte.ts';
  import { isEbook, type BookCard as Card, type FreeBook, type Shelf as AbsShelf, type AbsItem } from '../lib/types.ts';
  import { Play, Settings as Gear, Sparkles, WifiOff, BookOpen, X, Headphones } from '@lucide/svelte';

  let shelves = $state<AbsShelf[]>(peek('home.shelves') ?? []);
  const last = peek<{ popular: Record<'denmark' | 'trending' | 'loved', Card[]>; danish: Card[]; added: Card[]; genres: { name: string; count: number }[]; follows: never[]; freeNow: never[]; reading: never[]; free: FreeBook[] }>('home.all');
  let free = $state<FreeBook[]>(last?.free ?? []);
  let danish = $state<Card[]>(last?.danish ?? []);
  let genres = $state<{ name: string; count: number }[]>(last?.genres ?? []);
  type PopularKey = 'denmark' | 'trending' | 'loved';
  let popular = $state<Record<PopularKey, Card[]>>(last?.popular ?? { denmark: [], trending: [], loved: [] });
  const POPULAR: { key: PopularKey; title: Key; sub: Key }[] = [
    { key: 'denmark', title: 'popular.denmark', sub: 'popular.denmarkSub' },
    { key: 'trending', title: 'popular.trending', sub: 'popular.trendingSub' },
    { key: 'loved', title: 'popular.loved', sub: 'popular.lovedSub' },
  ];
  let readingNow = $state<{ book: Card; progress: number; updatedAt: number }[]>(last?.reading ?? []);
  type FreeListen = { book: FreeBook; progress: number; currentTime: number; duration: number; updatedAt: number };
  let freeNow = $state<FreeListen[]>(last?.freeNow ?? []);
  let added = $state<Card[]>(last?.added ?? []);
  let offlineBooks = $state<{ id: string; title: string; author: string | null }[]>([]);
  let online = $state(navigator.onLine);

  const continueItems = $derived(shelves.find((s) => s.id === 'continue-listening')?.entities ?? []);
  // Versions you switched away from show as the version you chose.
  let chosen = $state<Record<string, Card>>({});
  let workOf = $state<Record<string, string>>({});
  const progressIds = $derived.by(() => {
    const ids = inProgress().map((p) => p.libraryItemId);
    for (const i of continueItems) if (!ids.includes(i.id)) ids.push(i.id);
    for (const r of readingNow) if (!ids.includes(r.book.id)) ids.push(r.book.id);
    return ids;
  });
  // Recommendations, from what you finished (newest first) and are in the middle of.
  type Recs = { because: { book: { id: string; title: string }; results: Card[] } | null; forYou: Card[] };
  let recs = $state<Recs | null>(peek('home.recs') ?? null);
  let recsFor = '';
  $effect(() => {
    if (!progress.loaded) return;
    const done = finished()
      .sort((a, b) => (b.finishedAt ?? b.lastUpdate) - (a.finishedAt ?? a.lastUpdate))
      .map((p) => p.libraryItemId)
      .slice(0, 30);
    const reading = progressIds.slice(0, 20);
    if (!done.length && !reading.length) return;
    const sig = `${done.join(',')}|${reading.join(',')}`;
    if (sig === recsFor) return;
    recsFor = sig;
    // Asked again when what you have heard changed, otherwise at most every ten minutes.
    if (localStorage.getItem('bh.recs.sig') !== sig) invalidate('home.recs');
    cached('home.recs', 600_000, () => api.post<Recs>('/api/recommendations', { finished: done, reading }))
      .then((r) => {
        recs = r;
        localStorage.setItem('bh.recs.sig', sig);
      })
      .catch(() => {});
  });
  // Touch screens have no hover ×: say once how to take a book off the list.
  let holdHint = $state(matchMedia('(pointer: coarse)').matches && !localStorage.getItem('bh.holdHint'));
  let resolvedFor = '';
  $effect(() => {
    const ids = progressIds;
    const sig = ids.join(',');
    if (!ids.length || sig === resolvedFor) return;
    resolvedFor = sig;
    api
      .post<{ map: Record<string, Card>; keys?: Record<string, string> }>('/api/works/resolve', { ids })
      .then((r) => {
        chosen = r.map;
        workOf = r.keys ?? {};
      })
      .catch(() => {});
  });
  /** What you are in the middle of, listening and reading together, most recent first; one card per book. */
  type Resume = { id: string; title: string; author: string | null; progress: number; at: number; ebook: boolean; free?: boolean; cover?: string; duration: number; currentTime: number };
  const resumeList = $derived.by(() => {
    const byId = new Map(continueItems.map((i) => [i.id, i]));
    const out: Resume[] = [];
    // Audiobooks, keeping ABS's order where there is no timestamp.
    progressIds.forEach((id, n) => {
      if (id.startsWith('eb-')) return;
      const c = chosen[id];
      const it: AbsItem | undefined = c
        ? (byId.get(c.id) ?? ({ id: c.id, media: { duration: c.duration ?? 0, metadata: { title: c.title, authorName: c.author ?? undefined } } } as AbsItem))
        : (byId.get(id) ?? ({ id, media: { duration: progress.map[id]?.duration ?? 0, metadata: { title: '' } } } as AbsItem));
      if (!it.media.metadata.title) return;
      const p = progress.map[it.id];
      out.push({
        id: it.id,
        title: it.media.metadata.title,
        author: it.media.metadata.authorName ?? null,
        progress: p?.progress ?? 0,
        at: p?.lastUpdate ?? Date.now() - 1e9 - n,
        ebook: false,
        duration: p?.duration ?? it.media.duration ?? 0,
        currentTime: p?.currentTime ?? 0,
      });
    });
    for (const r of readingNow)
      out.push({ id: r.book.id, title: r.book.title, author: r.book.author, progress: r.progress, at: r.updatedAt, ebook: true, duration: 0, currentTime: 0 });
    for (const r of freeNow)
      out.push({ id: r.book.id, title: r.book.title, author: r.book.author, progress: r.progress, at: r.updatedAt, ebook: false, free: true, cover: freeCover(r.book.coverUrl, 320), duration: r.duration, currentTime: r.currentTime });
    out.sort((a, b) => b.at - a.at);
    const seen = new Set<string>();
    void hidden.map;
    return out.filter((r) => {
      if (isHidden(r.id, r.at)) return false;
      const k = workOf[r.id] ?? r.id;
      if (seen.has(k) || seen.has(r.id)) return false;
      seen.add(k);
      seen.add(r.id);
      return true;
    });
  });
  const hero = $derived(resumeList[0]);
  let followed = $state<(Card & { fresh: boolean; because: { kind: string; name: string } })[]>(last?.follows ?? []);


  $effect(() => {
    if (hero) moodColor(hero.cover ?? coverUrl(hero.id, 320)).then(setAmbient);
  });

  const genreTints = ['#f59a35', '#7c5cff', '#ef5d7a', '#2fb39a', '#e0b43a', '#4f8cff', '#c56bd6', '#e8794a'];

  onMount(() => {
    const lib = auth.libraryId ?? '';
    loadProgress(true);
    cached('home.shelves', 60_000, () => abs.get<AbsShelf[]>(`/api/libraries/${lib}/personalized?limit=14&include=numEpisodesIncomplete`)).then((s) => (shelves = s)).catch(() => {});
    type HomeData = {
      popular: Record<PopularKey, Card[]>;
      danish: Card[];
      added: Card[];
      genres: { name: string; count: number }[];
      follows: typeof followed;
      hidden: Record<string, number>;
      freeNow: FreeListen[];
      reading: typeof readingNow;
      free: FreeBook[];
    };
    const apply = (h: HomeData) => {
      popular = h.popular;
      danish = h.danish;
      added = h.added;
      genres = h.genres;
      followed = h.follows;
      freeNow = h.freeNow;
      readingNow = h.reading;
      free = h.free;
      applyHidden(h.hidden);
    };
    // One request for all of our own shelves.
    cached('home.all', 30_000, () => api.get<HomeData>('/api/home'))
      .then((h) => {
        apply(h);
        // Seen once it has been on screen a moment: "new" marks only what came since.
        if (h.follows.some((b) => b.fresh)) setTimeout(() => api.post('/api/follows/seen').catch(() => {}), 4000);
      })
      .catch(() => {});
    listDownloads().then((d) => (offlineBooks = d.filter((x) => x.status === 'done')));
    const on = () => (online = navigator.onLine);
    addEventListener('online', on);
    addEventListener('offline', on);
    return () => {
      removeEventListener('online', on);
      removeEventListener('offline', on);
    };
  });

  // Books friends on TrackHyggeren recommended (it keeps them; we show and dismiss).
  type FriendRec = { id: number; from: { id: number; name: string }; note: string | null; created_at: number; book: Card };
  let friendRecs = $state<FriendRec[]>((peek<{ items: FriendRec[] }>('th.recs')?.items ?? []).filter((x) => x?.book));
  onMount(() => {
    cached('th.recs', 120_000, () => api.get<{ items: FriendRec[] }>('/api/th/recommendations'))
      .then((r) => (friendRecs = Array.isArray(r?.items) ? r.items.filter((x) => x?.book) : []))
      .catch(() => {});
  });
  async function dismissRec(r: FriendRec) {
    friendRecs = friendRecs.filter((x) => x.id !== r.id);
    invalidate('th.recs');
    toast(t('together.dismissed'), 'check');
    await api.post(`/api/th/recommendations/${r.id}/dismiss`).catch(() => {});
  }

  // The hero's work in the other format, so you can switch between listening and reading.
  let other = $state<Card | null>(null);
  $effect(() => {
    const h = hero;
    other = null;
    if (!h || h.free) return;
    const id = h.id;
    cached(`versions.${id}`, 120_000, () => api.get<{ versions: Card[]; preferred: string | null }>(`/api/books/${encodeURIComponent(id)}/versions`))
      .then((v) => {
        if (hero?.id !== id) return;
        const fits = v.versions.filter((b) => !b.removed && b.id !== id && isEbook(b.id) !== h.ebook);
        other = fits.find((b) => b.id === v.preferred) ?? fits[0] ?? null;
      })
      .catch(() => {});
  });
  function switchFormat() {
    if (!other || !hero) return;
    // Both screens pick up the place from the other format.
    if (hero.ebook) navigate(`/book/${encodeURIComponent(other.id)}?v=1`);
    else navigate(`/read/${encodeURIComponent(other.id)}`);
  }

  const playingHero = $derived(player.now?.id === hero?.id && player.playing);
  const hrefOf = (r: Resume) => (r.free ? `/free/${r.id}` : `/book/${encodeURIComponent(r.id)}`);

  /** Carry on with the book in the hero card: read, or play where you were. */
  async function resume(r: Resume) {
    if (r.ebook) return navigate(`/read/${encodeURIComponent(r.id)}`);
    if (player.now?.id === r.id) return openSheet('player');
    if (!r.free) return playAbs(r.id);
    try {
      const b = await cached(`free.${r.id}`, 600_000, () => api.get<FreeBook>(`/api/free/${r.id}`));
      if (!b.tracks) throw new Error('no tracks');
      await playFree({ id: b.id, title: b.title, author: b.author, reader: b.reader, coverUrl: b.coverUrl, duration: b.duration, tracks: b.tracks });
      openSheet('player');
    } catch {
      toast(t('player.error'), 'error');
    }
  }
</script>

<main class="pb-nav relative z-10 pt-safe">
  <header class="flex items-center justify-between px-5 pt-2">
    <div class="rise">
      <p class="text-small font-medium tracking-wide text-cream-400">{greeting()}{auth.user ? `, ${auth.user.username.split(' ')[0]}` : ''}</p>
      <h1 class="font-display text-[2.1rem] leading-tight font-semibold tracking-tight">Book<span class="ember-text">Hyggeren</span></h1>
    </div>
    <a href="/settings" {@attach link} {@attach haptic()} class="glass grid h-11 w-11 place-items-center rounded-full text-cream-200" aria-label={t('settings.title')}>
      <Gear size={20} />
    </a>
  </header>

  {#if !online}
    <div class="glass mx-5 mt-4 flex items-center gap-3 rounded-2xl px-4 py-3">
      <WifiOff size={18} class="text-ember-300" />
      <div>
        <p class="text-sm font-semibold">{t('common.offline')}</p>
        <p class="text-xs text-cream-400">{t('common.offlineSub')}</p>
      </div>
    </div>
  {/if}

  {#if hero}
    <!-- Hero: the book you were listening to; on wide screens with the rest of "I gang" beside it -->
    <!-- wide screens: the hero beside the rest of "I gang"; with only a few books the hero takes the room they leave -->
    <div class="lg:grid lg:items-center {resumeList.length <= 1 ? 'lg:grid-cols-[minmax(0,40rem)]' : resumeList.length <= 5 ? 'lg:grid-cols-[minmax(0,1fr)_auto]' : 'lg:grid-cols-[minmax(0,30rem)_minmax(0,1fr)]'}">
    <section class="rise mt-6 px-5" style="animation-delay: 60ms">
      <div class="relative overflow-hidden rounded-[2rem] p-5" style="background: linear-gradient(145deg, rgb(var(--ambient) / 0.28), rgb(var(--ambient) / 0.06) 55%, rgb(255 240 220 / 0.03)); box-shadow: inset 0 0 0 1px rgb(var(--ambient) / 0.22), 0 30px 60px -30px rgb(var(--ambient) / 0.5);">
        <div class="flex items-center justify-between gap-2">
          <p class="text-meta font-semibold tracking-[0.14em] text-cream-300 uppercase">{t('home.continue')}</p>
          <button
            {@attach haptic()}
            class="-my-2 -mr-2 grid h-9 w-9 place-items-center rounded-full text-cream-400 transition active:bg-cream-50/10"
            onclick={() => hideFromContinue(hero.id)}
            aria-label={t('continue.remove', { title: hero.title })}
            title={t('continue.removeShort')}
          ><X size={17} /></button>
        </div>
        <div class="mt-4 flex gap-4">
          <a href={hrefOf(hero)} {@attach link} class="shrink-0">
            <Cover id={hero.cover ? undefined : hero.id} src={hero.cover} title={hero.title} class={hero.ebook ? 'h-32 w-[5.5rem]' : 'h-32 w-32'} rounded="rounded-2xl" eager vt="hero-cover" />
          </a>
          <div class="flex min-w-0 flex-1 flex-col">
            {#if hero.ebook}<p class="flex items-center gap-1 text-2xs font-semibold tracking-wide text-ember-300 uppercase"><BookOpen size={12} />{t('ebook.label')}</p>{/if}
            <h2 class="line-clamp-3 font-display text-[1.25rem] leading-snug font-semibold text-cream-50">{hero.title}</h2>
            <p class="mt-1 truncate text-sm text-cream-300">{hero.author ?? ''}</p>
            {#if hero.progress > 0}
              <div class="mt-auto pt-3">
                <ProgressBar value={hero.progress} />
                <p class="mt-1.5 text-meta text-cream-400">{hero.ebook ? `${Math.round(hero.progress * 100)} %` : t('common.left', { time: formatDuration(hero.duration - hero.currentTime, true) })}</p>
              </div>
            {/if}
          </div>
        </div>
        <button
          {@attach haptic('medium')}
          class="mt-5 flex w-full items-center justify-center gap-2 rounded-2xl bg-cream-50 py-3.5 font-semibold text-ink-950 transition-transform active:scale-[0.98]"
          onclick={() => resume(hero)}
        >
          {#if hero.ebook}
            <BookOpen size={18} />{t('ebook.continue', { pct: `${Math.round(hero.progress * 100)} %` })}
          {:else if playingHero}
            <span class="eq flex h-4 items-end gap-[3px]"><span class="h-full"></span><span class="h-full"></span><span class="h-full"></span></span>
            {t('player.nowPlaying')}
          {:else}
            <Play size={18} fill="currentColor" />{t('home.resume')}
          {/if}
        </button>
        {#if other}
          <button
            {@attach haptic()}
            class="mt-2 flex w-full items-center justify-center gap-2 rounded-2xl py-2.5 text-small font-semibold text-cream-200 transition active:bg-cream-50/10"
            onclick={switchFormat}
          >
            {#if hero.ebook}<Headphones size={16} />{t('home.listenInstead')}{:else}<BookOpen size={16} />{t('home.readInstead')}{/if}
          </button>
        {/if}
      </div>
    </section>

    {#if resumeList.length > 1}
      <Shelf title={t('library.inProgress')} subtitle={holdHint ? t('continue.holdHint') : ''} href="/library">
        {#each resumeList.slice(1, 12) as it, i (it.id)}
          <BookCard
            id={it.id}
            title={it.title}
            author={it.author}
            progress={it.progress}
            index={i}
            href={it.free ? hrefOf(it) : undefined}
            coverSrc={it.cover}
            onremove={() => {
              holdHint = false;
              localStorage.setItem('bh.holdHint', '1');
              hideFromContinue(it.id);
            }}
            removeLabel={t('continue.remove', { title: it.title })}
          />
        {/each}
      </Shelf>
    {/if}
    </div>
  {:else if progress.loaded}
    <section class="rise mx-5 mt-6 overflow-hidden rounded-[2rem] p-6 text-center" style="background: radial-gradient(120% 100% at 50% 0%, rgb(245 154 53 / 0.25), rgb(255 240 220 / 0.03));">
      <Sparkles class="mx-auto text-ember-300" size={28} />
      <h2 class="mt-3 font-display text-2xl font-semibold">{t('home.empty')}</h2>
      <p class="mt-1.5 text-sm text-cream-300">{t('home.emptySub')}</p>
      <div class="mt-5 flex justify-center gap-2">
        <a href="/discover" {@attach link} class="rounded-full bg-cream-50 px-5 py-2.5 text-sm font-semibold text-ink-950">{t('nav.discover')}</a>
        <a href="/search" {@attach link} class="glass rounded-full px-5 py-2.5 text-sm font-semibold">{t('nav.search')}</a>
      </div>
    </section>
  {/if}

  <WeekSummary />

  {#if friendRecs.length}
    <Shelf title={t('together.fromFriends')} subtitle={t('together.fromFriendsSub')}>
      {#each friendRecs as r, i (r.id)}
        <BookCard
          id={r.book.id}
          title={r.book.title}
          author={r.book.author}
          duration={r.book.duration}
          index={i}
          versions={r.book.versions}
          formats={r.book.formats}
          badge={t('together.by', { name: r.from.name })}
          onremove={() => dismissRec(r)}
          removeLabel={t('together.dismiss')}
        />
      {/each}
    </Shelf>
  {/if}

  {#if followed.length}
    <Shelf title={t('follow.newShelf')} subtitle={t('follow.newSub')} href="/library?tab=follows">
      {#each followed as b, i (b.id)}
        <BookCard id={b.id} title={b.title} author={b.author} duration={b.duration} danishTitle={b.danishTitle} index={i} rating={b.rating} versions={b.versions} formats={b.formats} badge={b.fresh ? t('follow.fresh') : ''} />
      {/each}
    </Shelf>
  {/if}

  {#if offlineBooks.length && !online}
    <Shelf title={t('home.downloads')} href="/library?tab=downloads">
      {#each offlineBooks as b, i (b.id)}
        <BookCard id={b.id} title={b.title} author={b.author} index={i} />
      {/each}
    </Shelf>
  {/if}

  {#if recs?.because?.results?.length}
    <Shelf title={t('recs.because')} subtitle={recs.because.book.title}>
      {#each recs.because.results as b, i (b.id)}
        <BookCard id={b.id} title={b.title} author={b.author} duration={b.duration} danishTitle={settings.danishMeta ? b.danishTitle : null} index={i} rating={b.rating} versions={b.versions} formats={b.formats} />
      {/each}
    </Shelf>
  {/if}

  {#if (recs?.forYou?.length ?? 0) > 2}
    <Shelf title={t('recs.forYou')} subtitle={t('recs.forYouSub')}>
      {#each recs?.forYou ?? [] as b, i (b.id)}
        <BookCard id={b.id} title={b.title} author={b.author} duration={b.duration} danishTitle={settings.danishMeta ? b.danishTitle : null} index={i} rating={b.rating} versions={b.versions} formats={b.formats} />
      {/each}
    </Shelf>
  {/if}

  {#each POPULAR as l (l.key)}
    {#if popular[l.key].length > 2}
      <Shelf title={t(l.title)} subtitle={t(l.sub)} href="/discover?sort=popular&known=1">
        {#each popular[l.key] as b, i (b.id)}
          {@const p = progress.map[b.id]}
          <BookCard
            id={b.id}
            title={b.title}
            author={b.author}
            duration={b.duration}
            danishTitle={settings.danishMeta ? b.danishTitle : null}
            index={i}
            rating={b.rating}
            versions={b.versions}
            formats={b.formats}
            badge={l.key === 'denmark' ? `${i + 1}` : ''}
            progress={p && !p.isFinished && p.currentTime > 5 ? p.progress : undefined}
            finished={!!p?.isFinished}
          />
        {/each}
      </Shelf>
    {/if}
  {/each}

  {#if free.length}
    <Shelf title={t('home.danishFree')} subtitle={t('home.danishFreeSub')} href="/library?tab=free">
      {#each free.slice(0, 16) as b, i (b.id)}
        <a href="/free/{b.id}" {@attach link} {@attach haptic('selection')} class="rise group block w-36 shrink-0" style:animation-delay="{i * 45}ms">
          <div class="transition-transform duration-300 group-active:scale-[0.96]">
            <Cover src={freeCover(b.coverUrl, 320)} title={b.title} class="aspect-square w-full" />
          </div>
          <p class="mt-2.5 line-clamp-2 text-label leading-snug font-semibold">{b.title}</p>
          <p class="mt-0.5 truncate text-meta text-cream-400">{b.source === 'lydbog' ? 'lydbog.com' : b.source === 'ai' ? (b.author ?? t('free.ai')) : 'LibriVox'}</p>
        </a>
      {/each}
    </Shelf>
  {/if}

  {#if added.length}
    <Shelf title={t('home.recent')} href="/discover?sort=added">
      {#each added as b, i (b.id)}
        <BookCard id={b.id} title={b.title} author={b.author} duration={b.duration} danishTitle={settings.danishMeta ? b.danishTitle : null} index={i} versions={b.versions} formats={b.formats} />
      {/each}
    </Shelf>
  {/if}

  {#if genres.length}
    <section class="mt-9">
      <h2 class="mb-3.5 px-5 font-display text-[1.35rem] font-semibold tracking-tight">{t('home.genres')}</h2>
      <div class="no-scrollbar snap-x-row grid auto-cols-[9.5rem] grid-flow-col grid-rows-2 gap-3 overflow-x-auto px-5 pb-2">
        {#each genres.slice(0, 24) as g, i (g.name)}
          {@const tint = genreTints[i % genreTints.length]}
          <a
            href="/discover?genre={encodeURIComponent(g.name)}"
            {@attach link}
            {@attach haptic('selection')}
            class="relative flex h-20 flex-col justify-end overflow-hidden rounded-2xl p-3 transition-transform active:scale-95"
            style="background: radial-gradient(120% 120% at 100% 0%, {tint}66, {tint}14 60%), rgb(255 240 220 / 0.04); box-shadow: inset 0 0 0 1px {tint}33;"
          >
            <span class="line-clamp-2 text-small leading-tight font-semibold text-cream-50">{genreName(g.name)}</span>
            <span class="mt-0.5 text-2xs text-cream-300">{g.count.toLocaleString(i18n.locale === "da" ? "da-DK" : "en-GB")}</span>
          </a>
        {/each}
      </div>
    </section>
  {/if}

  {#if danish.length}
    <Shelf title={t('home.danishEditions')} subtitle={t('home.danishEditionsSub')} href="/discover?danish=1">
      {#each danish as b, i (b.id)}
        <BookCard id={b.id} title={b.title} author={b.author} duration={b.duration} danishTitle={settings.danishMeta ? b.danishTitle : null} index={i} rating={b.rating} />
      {/each}
    </Shelf>
  {/if}

  {#each shelves.filter((s) => !['continue-listening', 'recently-added'].includes(s.id) && s.type === 'book' && s.entities.length > 2) as s (s.id)}
    <Shelf title={s.label}>
      {#each s.entities as it, i (it.id)}
        <BookCard id={it.id} title={it.media.metadata.title} author={it.media.metadata.authorName} duration={it.media.duration} index={i} />
      {/each}
    </Shelf>
  {/each}
</main>
