<script lang="ts">
  import { onMount } from 'svelte';
  import Cover from '../components/Cover.svelte';
  import BookCard from '../components/BookCard.svelte';
  import Shelf from '../components/Shelf.svelte';
  import ProgressBar from '../components/ProgressBar.svelte';
  import DownloadButton from '../components/DownloadButton.svelte';
  import WishButton from '../components/WishButton.svelte';
  import Together from '../components/Together.svelte';
  import Credits from '../components/Credits.svelte';
  import BookmarkList from '../components/BookmarkList.svelte';
  import MoreMenu from '../components/MoreMenu.svelte';
  import { enqueue, inQueue, dequeue } from '../lib/queue.svelte.ts';
  import { hideFromContinue } from '../lib/continue.svelte.ts';
  import { share } from '../lib/share.ts';
  import { bookmarks, loadBookmarks } from '../lib/bookmarks.svelte.ts';
  import { abs, api, cached, peek, coverUrl, invalidate, ApiError } from '../lib/api.ts';
  import { router, back, link, openSheet, navigate } from '../lib/router.svelte.ts';
  import { versionTags, languageName, seriesBadge, compact, stars } from '../lib/versions.ts';
  import { t, formatDuration, clock, shortNames, genreName } from '../lib/i18n.svelte.ts';
  import { player, playAbs, seek, markFinished, toggle, pause, syncNow } from '../lib/player.svelte.ts';
  import { progress, loadProgress } from '../lib/progress.svelte.ts';
  import { getDownload, downloadAbs, askNotifications } from '../lib/downloads.svelte.ts';
  import { settings } from '../lib/settings.svelte.ts';
  import { moodColor, setAmbient } from '../lib/color.ts';
  import { haptic, buzz } from '../lib/haptics.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import type { AbsItem, Meta, BookCard as Card, WorkPlace } from '../lib/types.ts';
  import { isEbook } from '../lib/types.ts';
  import { ChevronLeft, Play, Pause, CircleCheck, Circle, ListMusic, ListPlus, ListStart, ListX, Share2, EyeOff, Languages, TriangleAlert, Bookmark, ChevronDown, Layers, Check, Star, BookOpen, Headphones, ArrowDownToLine } from '@lucide/svelte';

  const id = $derived(router.route.params.id!);
  let item = $state<AbsItem | null>(peek(`item.${router.route.params.id}`) ?? null);
  let meta = $state<Meta | null>(peek(`meta.${router.route.params.id}`) ?? null);
  let more = $state<Card[]>([]);
  let error = $state(false);
  /** Silo no longer has this book. */
  let gone = $state(false);
  let showDanish = $state(settings.danishMeta);
  let expanded = $state(false);
  let showAllChapters = $state(false);
  let versions = $state<Card[]>([]);
  /** This version first, then the other recordings, then the e-books. */
  const sortedVersions = $derived(
    [...versions].sort((a, b) => Number(b.id === id) - Number(a.id === id) || Number(isEbook(a.id)) - Number(isEbook(b.id)) || (b.rating?.count ?? 0) - (a.rating?.count ?? 0)),
  );
  let preferred = $state<string | null>(null);
  let series = $state<{ name: string; books: Card[] } | null>(null);
  let choosing = $state<string | null>(null);
  /** The e-book of this book, to read on from where you listened. */
  const ebook = $derived(versions.find((v) => isEbook(v.id) && !v.removed && v.id === preferred) ?? versions.find((v) => isEbook(v.id) && !v.removed) ?? null);

  async function readEbook() {
    if (!ebook) return;
    buzz('medium');
    // Your listening place must reach the server first: the reader opens there.
    if (isCurrent) {
      if (player.playing) pause();
      await syncNow().catch(() => {});
    }
    invalidate('home.');
    navigate(`/read/${encodeURIComponent(ebook.id)}`);
  }

  onMount(async () => {
    loadProgress();
    try {
      item = await cached(`item.${id}`, 120_000, () => abs.get<AbsItem>(`/api/items/${id}?expanded=1&include=progress`));
    } catch (e) {
      const dl = await getDownload(id);
      if (dl) item = dl.item as AbsItem;
      else if (e instanceof ApiError && e.status === 404) void handleGone();
      else error = true;
    }
    cached(`meta.${id}`, 600_000, () => api.get<Meta>(`/api/books/${encodeURIComponent(id)}/meta`))
      .then((m) => (meta = m))
      .catch(() => {});
    void loadBookmarks(id, 'abs');
    void loadVersions();
    void carryFromEbook();
  });

  /** Read further in an e-book version than you have listened here? Continue from there. */
  async function carryFromEbook() {
    const r = await api.get<{ place: WorkPlace | null }>(`/api/books/${encodeURIComponent(id)}/place?for=audio`).catch(() => null);
    const p = r?.place;
    const len = item?.media.duration ?? 0;
    if (!p || p.format !== 'ebook' || p.finished || !len || player.now?.id === id) return;
    const mine = progress.map[id] ?? item?.userMediaProgress ?? null;
    if (mine && (mine.lastUpdate ?? 0) >= p.updatedAt) return;
    const at = Math.round(p.fraction * len);
    if (mine && Math.abs(mine.currentTime - at) < 30) return;
    try {
      await abs.patch(`/api/me/progress/${id}`, { currentTime: at, duration: len, progress: p.fraction, isFinished: false });
      toast(t('ebook.fromEbook', { pct: `${Math.round(p.fraction * 100)} %` }), 'bookmark', 4000);
      invalidate(`item.${id}`);
      await loadProgress(true);
    } catch {
      /* keep the listening place */
    }
  }

  /** The book was deleted from Silo: move to another version of it, or say so. */
  async function handleGone() {
    gone = true;
    const check = await api.post<{ removed: boolean; alternatives: Card[] }>(`/api/books/${encodeURIComponent(id)}/verify`).catch(() => null);
    invalidate('versions.');
    invalidate('home.');
    const v = await api.get<{ versions: Card[]; preferred: string | null }>(`/api/books/${encodeURIComponent(id)}/versions`).catch(() => null);
    const others = (v?.versions ?? []).filter((b) => b.id !== id && !b.removed);
    const target = others.find((b) => b.id === v?.preferred) ?? others[0] ?? check?.alternatives?.[0];
    if (target) {
      toast(t('book.goneSwitched'), 'check', 4500);
      navigate(`/book/${encodeURIComponent(target.id)}?v=1`, { replace: true });
    }
  }

  async function loadVersions() {
    const v = await cached(`versions.${id}`, 120_000, () =>
      api.get<{ versions: Card[]; preferred: string | null }>(`/api/books/${encodeURIComponent(id)}/versions`),
    ).catch(() => null);
    if (!v) return;
    versions = v.versions;
    preferred = v.preferred;
    // Opening another version of a book you chose a version of: go to your
    // choice, unless you came here on purpose (?v) or are listening to this one.
    const mine = progress.map[id] ?? item?.userMediaProgress;
    const listening = mine && !mine.isFinished && mine.currentTime > 5;
    // Only between audiobooks: an e-book you read never hides its audiobook.
    if (preferred && preferred !== id && !isEbook(preferred) && !router.route.query.has('v') && !listening && versions.some((b) => b.id === preferred && !b.removed)) {
      navigate(`/book/${encodeURIComponent(preferred)}`, { replace: true });
    }
  }

  // The series' audiobooks you have not finished and not downloaded: one tap to get them all.
  let downloadedIds = $state<Set<string>>(new Set());
  $effect(() => {
    if (!series) return;
    void Promise.all(series.books.map((b) => getDownload(b.id).then((d) => (d ? b.id : null)).catch(() => null))).then(
      (ids) => (downloadedIds = new Set(ids.filter((x): x is string => !!x))),
    );
  });
  const seriesToGet = $derived(series ? series.books.filter((b) => !isEbook(b.id) && b.format !== 'ebook' && !progress.map[b.id]?.isFinished && !downloadedIds.has(b.id)) : []);
  let confirmSeries = $state(false);
  async function downloadSeries() {
    if (!confirmSeries) {
      confirmSeries = true;
      setTimeout(() => (confirmSeries = false), 4000);
      return;
    }
    confirmSeries = false;
    await askNotifications();
    const list = seriesToGet;
    for (const b of list) await downloadAbs({ id: b.id, media: { metadata: { title: b.title } } }).catch(() => {});
    downloadedIds = new Set([...downloadedIds, ...list.map((b) => b.id)]);
    toast(t('series.downloading', { n: list.length }), 'download', 3500);
  }

  // Series shelf, in reading order.
  $effect(() => {
    const name = meta?.book?.seriesName;
    if (!name) return;
    cached(`series.${name}`, 600_000, () => api.get<{ name: string; books: Card[] }>(`/api/series?name=${encodeURIComponent(name)}`))
      .then((r) => (series = r.books.length > 1 ? r : null))
      .catch(() => {});
  });

  /** Make `v` your version of this book, bringing your place along when it is the same recording length. */
  async function choose(v: Card) {
    if (choosing) return;
    choosing = v.id;
    buzz('selection');
    try {
      await api.put(`/api/books/${encodeURIComponent(v.id)}/preferred`);
      const mine = prog;
      const theirs = progress.map[v.id];
      const sameLength = !!v.duration && !!duration && Math.abs(v.duration - duration) / duration < 0.02;
      if (mine && !mine.isFinished && mine.currentTime > 5 && sameLength && !(theirs && theirs.currentTime > 5)) {
        await abs
          .patch(`/api/me/progress/${v.id}`, { currentTime: mine.currentTime, duration: v.duration, progress: mine.currentTime / v.duration!, isFinished: false })
          .then(() => toast(t('versions.carried', { time: clock(mine.currentTime) }), 'bookmark'))
          .catch(() => {});
      } else if (!isEbook(v.id)) {
        toast(t('versions.chosen'), 'check');
      }
      invalidate('versions.');
      invalidate('home.');
      invalidate(`item.${v.id}`);
      await loadProgress(true);
      navigate(`/book/${encodeURIComponent(v.id)}?v=1`, { replace: true });
    } catch {
      toast(t('common.error'), 'error');
    } finally {
      choosing = null;
    }
  }

  $effect(() => {
    moodColor(coverUrl(id, 320)).then(setAmbient);
  });

  $effect(() => {
    const author = item?.media.metadata.authorName;
    if (!author) return;
    const name = author.split(',')[0]!.trim();
    cached(`author.${name}`, 600_000, () => api.get<{ results: Card[] }>(`/api/catalog/browse?author=${encodeURIComponent(author)}&sort=popular&limit=20`).then((r) => r.results))
      .then((r) => (more = r.filter((b) => b.id !== id && !(b.workKey && b.workKey === meta?.book?.workKey) && !(b.seriesName && b.seriesName === meta?.book?.seriesName))))
      .catch(() => {});
  });

  const md = $derived(item?.media.metadata);
  const danish = $derived(meta?.danish ?? null);
  const useDanish = $derived(showDanish && !!danish);
  const title = $derived(useDanish ? danish!.title : (md?.title ?? meta?.book?.title ?? ''));
  const description = $derived(useDanish && danish?.abstract ? danish.abstract : (md?.description ?? meta?.book?.description ?? ''));
  const chapters = $derived(
    item?.media.chapters?.length ? item.media.chapters : (meta?.enrichment?.chapters ?? []),
  );
  const chaptersFromMatch = $derived(!item?.media.chapters?.length && (meta?.enrichment?.chapters.length ?? 0) > 0);
  const prog = $derived(progress.map[id] ?? item?.userMediaProgress ?? null);
  const isCurrent = $derived(player.now?.id === id);
  const removed = $derived(!!item?.isMissing || !!meta?.book?.removed);
  const duration = $derived(item?.media.duration ?? meta?.book?.duration ?? 0);

  function start(at?: number) {
    if (isCurrent && at === undefined) {
      toggle();
      if (!player.playing) openSheet('player');
      return;
    }
    playAbs(id, { at })
      .then(() => openSheet('player'))
      .catch(() => toast(t('player.error'), 'error'));
  }

  async function toggleFinished() {
    const fin = !prog?.isFinished;
    const was = prog ? { currentTime: prog.currentTime, progress: prog.progress } : null;
    try {
      await markFinished(id, fin);
    } catch {
      return void toast(t('common.error'), 'error');
    }
    loadProgress(true);
    if (!fin) return void buzz('success');
    // Marked finished by mistake: back to where you were, not to the start.
    toast(t('book.markedFinished'), 'check', 5000, {
      label: t('common.undo'),
      run: async () => {
        await abs.patch(`/api/me/progress/${id}`, { isFinished: false, currentTime: was?.currentTime ?? 0, progress: was?.progress ?? 0 }).catch(() => toast(t('common.error'), 'error'));
        loadProgress(true);
      },
    });
  }

  function chapterPlay(s: number) {
    buzz('light');
    if (isCurrent) seek(s);
    else start(s);
  }
</script>

<main class="detail pb-nav relative z-10">
  <!-- immersive header -->
  <div class="detail-hero relative overflow-hidden" style="padding-top: calc(var(--safe-top) + 8px);">
    <div class="pointer-events-none absolute inset-0 -z-10">
      <img src={coverUrl(id, 320)} alt="" class="h-full w-full scale-125 object-cover opacity-35 blur-3xl saturate-150" />
      <div class="absolute inset-0" style="background: linear-gradient(180deg, rgb(13 11 10 / 0.2), #0d0b0a 92%);"></div>
    </div>

    <div class="flex items-center justify-between px-3">
      <button {@attach haptic()} class="glass grid h-11 w-11 place-items-center rounded-full" onclick={() => back('/')} aria-label={t('common.back')}>
        <ChevronLeft size={24} />
      </button>
      {#if danish}
        <button
          {@attach haptic('selection')}
          class="glass flex items-center gap-1.5 rounded-full px-3.5 py-2 text-xs font-semibold"
          onclick={() => (showDanish = !showDanish)}
        >
          <Languages size={15} />{showDanish ? t('book.showOriginal') : t('book.showDanish')}
        </button>
      {/if}
    </div>

    <div class="flex flex-col items-center px-6 pt-4 pb-2 text-center">
      <Cover {id} {title} size={600} eager vt="hero-cover" class="aspect-square w-[min(68vw,17rem)]" rounded="rounded-[1.75rem]" />
      {#if title}
        <span class="mt-5 flex items-center gap-1.5 rounded-full bg-ember-400/15 px-3 py-1 text-2xs font-semibold tracking-[0.12em] text-ember-300 uppercase"><Headphones size={12} />{t('book.audioLabel')}</span>
        <h1 class="rise mt-3 font-display text-[1.75rem] leading-tight font-semibold tracking-tight text-cream-50">{title}</h1>
      {:else}
        <div class="mt-7 flex w-full flex-col items-center gap-3" aria-hidden="true">
          <div class="shimmer h-6 w-3/4 rounded-lg"></div>
          <div class="shimmer h-4 w-1/3 rounded"></div>
          <div class="shimmer h-3 w-1/2 rounded"></div>
        </div>
      {/if}
      {#if useDanish && md?.title}
        <p class="mt-1 text-small text-cream-400 italic">{md.title}</p>
      {:else if md?.subtitle}
        <p class="mt-1 text-label text-cream-300">{md.subtitle}</p>
      {/if}
      {#if md?.authorName}
        <a href="/discover?author={encodeURIComponent(md.authorName)}" {@attach link} class="mt-2 text-body font-medium text-ember-300">{md.authorName}</a>
      {/if}
      <p class="mt-1.5 text-small text-cream-400">
        {#if md?.narratorName}<a href="/discover?narrator={encodeURIComponent(md.narratorName.split(',')[0]!.trim())}" {@attach link} class="active:text-cream-200">{t('common.readBy', { name: shortNames(md.narratorName) })}</a>{#if duration}{' · '}{/if}{/if}{formatDuration(duration)}
      </p>
      {#if meta?.book?.rating?.average && meta.book.rating.count >= 5}
        {@const r = meta.book.rating}
        <p class="rise mt-2 flex items-center gap-1.5 rounded-full bg-cream-50/6 px-3 py-1 text-meta whitespace-nowrap" title="Audible" aria-label={t('rating.label', { avg: stars(r.average), count: compact(r.count) })}>
          {#each [1, 2, 3, 4, 5] as n (n)}
            <Star size={13} class={r.average! >= n - 0.25 ? 'fill-ember-300 text-ember-300' : r.average! >= n - 0.75 ? 'fill-ember-300/50 text-ember-300' : 'text-cream-500'} />
          {/each}
          <span class="ml-0.5 font-semibold text-cream-50">{stars(r.average)}</span>
          <span class="text-cream-400">· {compact(r.count)} {t('rating.source')}</span>
        </p>
      {/if}
    </div>
  </div>

  {#if gone && !item}
    <div class="mx-5 mt-4 flex gap-3 rounded-2xl bg-ember-700/15 px-4 py-4 text-sm ring-1 ring-ember-500/30">
      <TriangleAlert size={18} class="mt-0.5 shrink-0 text-ember-300" />
      <div>
        <p class="font-semibold">{t('book.gone')}</p>
        <p class="mt-0.5 text-cream-300">{t('book.goneSub')}</p>
        {#if md?.authorName || meta?.book?.author}
          {@const a = md?.authorName ?? meta?.book?.author ?? ''}
          <a href="/discover?author={encodeURIComponent(a)}" {@attach link} class="mt-2 inline-block font-semibold text-ember-300">{t('book.moreBy', { name: a.split(',')[0] ?? '' })}</a>
        {/if}
      </div>
    </div>
  {:else if error && !item}
    <p class="px-6 py-10 text-center text-cream-300">{t('common.error')}</p>
  {:else}
    <div class="px-5">
      {#if removed}
        <div class="mt-3 flex gap-3 rounded-2xl bg-ember-700/15 px-4 py-3 text-sm ring-1 ring-ember-500/30">
          <TriangleAlert size={18} class="mt-0.5 shrink-0 text-ember-300" />
          <div><p class="font-semibold">{t('book.removed')}</p><p class="mt-0.5 text-cream-300">{t('book.removedSub')}</p></div>
        </div>
      {/if}

      {#if prog && !prog.isFinished && prog.currentTime > 5}
        <div class="mt-4">
          <ProgressBar value={prog.progress} />
          <p class="mt-1.5 text-center text-meta text-cream-400">{t('common.left', { time: formatDuration(prog.duration - prog.currentTime) })}</p>
        </div>
      {/if}

      <div class="mt-4 flex gap-2.5">
        <button
          {@attach haptic('medium')}
          disabled={!item}
          class="glow flex flex-1 items-center justify-center gap-2 rounded-2xl ember-gradient py-3.5 text-[1rem] font-semibold text-ink-950 transition-transform active:scale-[0.98] disabled:opacity-50"
          onclick={() => start()}
        >
          {#if isCurrent && player.playing}
            <Pause size={19} fill="currentColor" />{t('player.pause')}
          {:else}
            <Play size={19} fill="currentColor" />
            {prog?.isFinished ? t('book.listenAgain') : prog && prog.currentTime > 5 ? t('book.resume') : t('book.play')}
          {/if}
        </button>
        {#if item}
          <DownloadButton {id} compact start={() => downloadAbs(item as never, chapters)} />
        {/if}
        {#if !prog || (!prog.isFinished && prog.currentTime <= 5)}
          <WishButton {id} class="h-12 w-12 !rounded-2xl" />
        {/if}
        <MoreMenu
          title={title}
          actions={[
            !isCurrent && !inQueue(id) && { icon: ListStart, label: t('queue.playNext'), run: () => enqueue({ id, title, author: md?.authorName ?? null }, true) },
            !isCurrent && !inQueue(id) && { icon: ListPlus, label: t('queue.add'), run: () => enqueue({ id, title, author: md?.authorName ?? null }) },
            inQueue(id) && { icon: ListX, label: t('queue.remove'), run: () => dequeue(id) },
            { icon: prog?.isFinished ? Circle : CircleCheck, label: prog?.isFinished ? t('book.markUnfinished') : t('book.markFinished'), tone: prog?.isFinished ? undefined : 'done', run: toggleFinished },
            prog && !prog.isFinished && prog.currentTime > 5 && { icon: EyeOff, label: t('continue.removeShort'), run: () => hideFromContinue(id) },
            { icon: Share2, label: t('share.book'), run: () => share({ title, text: [title, md?.authorName].filter(Boolean).join(' – '), path: `/book/${encodeURIComponent(id)}` }) },
          ]}
        />
      </div>
      {#if ebook}
        <button {@attach haptic()} class="glass mt-2.5 flex w-full items-center justify-center gap-2 rounded-2xl py-3 text-body font-semibold text-cream-50 transition-transform active:scale-[0.98]" onclick={readEbook}>
          <BookOpen size={18} class="text-ember-300" />{t('ebook.readEbook')}
        </button>
      {/if}

      {#if versions.length > 1}
        <section class="mt-7">
          <div class="flex items-baseline justify-between">
            <h2 class="flex items-center gap-2 font-display text-xl font-semibold"><Layers size={18} class="text-ember-300" />{t('versions.title')}</h2>
            <span class="text-xs text-cream-500">{versions.length}</span>
          </div>
          <p class="mt-1 text-small text-cream-400">{t('versions.lead')}</p>
          <ul class="mt-3 overflow-hidden rounded-2xl bg-cream-50/4 ring-1 ring-cream-50/6">
            {#each sortedVersions as v (v.id)}
              {@const here = v.id === id}
              {@const mine = preferred === v.id}
              {@const vp = progress.map[v.id]}
              {@const tags = [...versionTags(v), languageName(v.language)].filter(Boolean)}
              <li class="border-b border-cream-50/5 last:border-0">
                <button
                  class="flex w-full items-center gap-3 px-3 py-3 text-left transition-colors active:bg-cream-50/6 {here ? 'bg-ember-400/8' : ''}"
                  onclick={() => (here ? null : isEbook(v.id) ? navigate(`/book/${encodeURIComponent(v.id)}`) : choose(v))}
                  aria-current={here ? 'true' : undefined}
                  disabled={!!choosing}
                >
                  <Cover id={v.id} title={v.title} size={120} class="h-12 w-12 shrink-0" rounded="rounded-lg" />
                  <div class="min-w-0 flex-1">
                    <p class="truncate text-label font-semibold text-cream-50">{isEbook(v.id) ? [t('ebook.label'), v.publisher].filter(Boolean).join(' · ') : v.narrator || t('versions.unknownReader')}</p>
                    <p class="truncate text-meta text-cream-400">{[...tags, isEbook(v.id) ? v.year : formatDuration(v.duration, true)].filter(Boolean).join(' · ')}</p>
                    {#if vp && !vp.isFinished && vp.currentTime > 5}
                      <ProgressBar value={vp.progress} class="mt-1.5 h-1" />
                    {:else if vp?.isFinished}
                      <p class="mt-0.5 flex items-center gap-1 text-2xs text-emerald-300"><CircleCheck size={11} />{t('library.finished')}</p>
                    {/if}
                  </div>
                  {#if mine}
                    <span class="flex shrink-0 items-center gap-1 rounded-full bg-ember-400 px-2.5 py-1 text-2xs font-bold text-ink-950"><Check size={12} strokeWidth={3} />{t('versions.yours')}</span>
                  {:else if choosing === v.id}
                    <span class="h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-ember-300 border-t-transparent"></span>
                  {:else if here}
                    <span class="shrink-0 text-2xs text-cream-400">{t('versions.viewing')}</span>
                  {:else if isEbook(v.id)}
                    <span class="flex shrink-0 items-center gap-1 rounded-full bg-cream-50/8 px-2.5 py-1 text-2xs font-semibold text-cream-100"><BookOpen size={12} />{t('ebook.read')}</span>
                  {:else}
                    <span class="shrink-0 rounded-full bg-cream-50/8 px-2.5 py-1 text-2xs font-semibold text-cream-100">{t('versions.choose')}</span>
                  {/if}
                </button>
              </li>
            {/each}
          </ul>
        </section>
      {/if}

      {#if danish}
        <div class="mt-6 rounded-2xl bg-cream-50/4 p-4 ring-1 ring-cream-50/8">
          <p class="text-2xs font-semibold tracking-[0.14em] text-ember-300 uppercase">{t('book.danishEdition')}</p>
          <p class="mt-1 font-display text-lg font-semibold">{danish.title}</p>
          <p class="text-small text-cream-400">{[danish.publisher, danish.year].filter(Boolean).join(', ')}</p>
          {#if danish.subjects.length}
            <div class="mt-3 flex flex-wrap gap-1.5">
              {#each danish.subjects.slice(0, 8) as s (s)}<span class="rounded-full bg-cream-50/8 px-2.5 py-1 text-meta text-cream-200">{s}</span>{/each}
            </div>
          {/if}
          <p class="mt-3 text-2xs text-cream-500">{t('book.source', { source: danish.source })}</p>
        </div>
      {/if}

      {#if description}
        <section class="mt-7">
          <h2 class="font-display text-xl font-semibold">{t('book.about')}</h2>
          <div class="relative mt-2">
            <p class="text-body leading-relaxed whitespace-pre-line text-cream-200 {expanded ? '' : 'line-clamp-5'}">{description}</p>
            {#if !expanded && description.length > 280}
              <button class="mt-1 flex items-center gap-1 text-sm font-semibold text-ember-300" onclick={() => (expanded = true)}>
                {t('home.seeAll')}<ChevronDown size={15} />
              </button>
            {/if}
          </div>
        </section>
      {/if}

      <section class="mt-7">
        <div class="flex items-baseline justify-between">
          <h2 class="font-display text-xl font-semibold">{t('book.chapters')}</h2>
          {#if chapters.length}<span class="text-xs text-cream-500">{chapters.length}</span>{/if}
        </div>
        {#if chaptersFromMatch}
          <p class="mt-1 flex items-center gap-1.5 text-meta text-cream-500"><ListMusic size={12} />{t('book.chaptersFound')}</p>
        {/if}
        {#if chapters.length}
          <ol class="mt-2 overflow-hidden rounded-2xl bg-cream-50/4 ring-1 ring-cream-50/6">
            {#each showAllChapters ? chapters : chapters.slice(0, 8) as ch, i (i)}
              {@const done = prog ? prog.currentTime >= ch.end : false}
              <li class="border-b border-cream-50/5 last:border-0">
                <button class="flex w-full items-center gap-3 px-4 py-3 text-left active:bg-cream-50/6" onclick={() => chapterPlay(ch.start)}>
                  <span class="w-6 shrink-0 text-xs text-cream-500 tabular-nums">{i + 1}</span>
                  <span class="min-w-0 flex-1 truncate text-label {done ? 'text-cream-500' : 'text-cream-100'}">{ch.title}</span>
                  <span class="text-xs text-cream-500 tabular-nums">{clock(ch.end - ch.start)}</span>
                </button>
              </li>
            {/each}
          </ol>
          {#if chapters.length > 8 && !showAllChapters}
            <button class="mt-2 w-full rounded-xl py-2.5 text-sm font-semibold text-ember-300" onclick={() => (showAllChapters = true)}>{t('home.seeAll')} ({chapters.length})</button>
          {/if}
        {:else}
          <p class="mt-2 text-sm text-cream-500">{t('book.noChapters')}</p>
        {/if}
      </section>

      {#if bookmarks.id === id && bookmarks.list.length}
        <section class="mt-7">
          <h2 class="font-display text-xl font-semibold">{t('book.bookmarks')}</h2>
          <div class="mt-2"><BookmarkList {id} kind="abs" {chapters} onplay={chapterPlay} /></div>
        </section>
      {/if}

      {#key id}<Together {id} finished={!!prog?.isFinished} />{/key}

      <section class="mt-7">
        <Credits author={md?.authorName ?? meta?.book?.author} narrator={md?.narratorName ?? meta?.book?.narrator} series={meta?.book?.seriesName ?? null} />
      </section>

      <section class="mt-7">
        <h2 class="font-display text-xl font-semibold">{t('book.details')}</h2>
        <dl class="mt-2 grid grid-cols-2 gap-x-4 gap-y-3 rounded-2xl bg-cream-50/4 p-4 text-sm ring-1 ring-cream-50/6">
          {#each [
            [t('book.year'), md?.publishedYear],
            [t('book.publisher'), md?.publisher],
            [t('book.length'), formatDuration(duration)],
            [t('book.language'), md?.language ? languageName(md.language) : null],
            [t('book.isbn'), meta?.enrichment?.isbn],
          ].filter(([, v]) => v) as [k, v] (k)}
            <div class="min-w-0">
              <dt class="text-meta text-cream-500">{k}</dt>
              <dd class="truncate text-cream-100 capitalize-first">{v}</dd>
            </div>
          {/each}
        </dl>
        {#if md?.genres?.length}
          <div class="mt-3 flex flex-wrap gap-1.5">
            {#each md.genres as g (g)}
              <a href="/discover?genre={encodeURIComponent(g)}" {@attach link} class="rounded-full bg-cream-50/8 px-3 py-1.5 text-xs text-cream-200">{genreName(g)}</a>
            {/each}
          </div>
        {/if}
      </section>
    </div>

    {#if series}
      <Shelf
        title={t('series.title', { name: series.name })}
        subtitle={t('series.subtitle', { n: series.books.length })}
        href="/discover?series={encodeURIComponent(series.name)}&sort=series"
      >
        {#each series.books as b, i (b.id)}
          <BookCard
            id={b.id}
            title={b.title}
            author={null}
            duration={b.duration}
            danishTitle={b.danishTitle}
            index={i}
            badge={seriesBadge(b.seriesSeq)}
            rating={b.rating}
            current={b.workKey != null && b.workKey === meta?.book?.workKey}
            progress={progress.map[b.id] && !progress.map[b.id]!.isFinished && progress.map[b.id]!.currentTime > 5 ? progress.map[b.id]!.progress : undefined}
            finished={!!progress.map[b.id]?.isFinished}
          />
        {/each}
      </Shelf>
      {#if seriesToGet.length}
        <div class="-mt-3 mb-6 px-5">
          <button
            {@attach haptic()}
            class="flex min-h-11 w-full items-center justify-center gap-2 rounded-2xl text-small font-semibold transition-colors active:scale-[0.98] {confirmSeries ? 'bg-ember-400 text-ink-950' : 'bg-cream-50/6 text-cream-200 ring-1 ring-cream-50/8'}"
            onclick={downloadSeries}
          >
            <ArrowDownToLine size={16} />{confirmSeries ? t('series.downloadConfirm', { n: seriesToGet.length }) : t('series.download', { n: seriesToGet.length })}
          </button>
        </div>
      {/if}
    {/if}

    {#if more.length}
      <Shelf title={t('book.moreBy', { name: md?.authorName?.split(',')[0] ?? '' })}>
        {#each more as b, i (b.id)}
          <BookCard id={b.id} title={b.title} author={b.author} duration={b.duration} danishTitle={b.danishTitle} index={i} rating={b.rating} versions={b.versions} formats={b.formats} />
        {/each}
      </Shelf>
    {/if}
  {/if}
</main>
