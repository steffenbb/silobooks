<script lang="ts">
  import { fly, fade } from 'svelte/transition';
  import { cubicOut } from 'svelte/easing';
  import {
    player, toggle, skip, seek, nextChapter, prevChapter, currentChapter, remaining, setRate, setSleep, pause, syncNow, playAbs, canPickOutput, pickOutput, extendSleep,
  } from '../lib/player.svelte.ts';
  import { queue, dequeue, moveInQueue, clearQueue, nextInSeries } from '../lib/queue.svelte.ts';
  import Cover from './Cover.svelte';
  import { api, cached, invalidate } from '../lib/api.ts';
  import { closeSheet } from '../lib/router.svelte.ts';
  import { navigate } from '../lib/router.svelte.ts';
  import { settings } from '../lib/settings.svelte.ts';
  import { t, clock, formatDuration } from '../lib/i18n.svelte.ts';
  import { dragDismiss } from '../lib/drag.ts';
  import { haptic, buzz } from '../lib/haptics.ts';
  import { moodColor } from '../lib/color.ts';
  import Sheet from './Sheet.svelte';
  import BookmarkList from './BookmarkList.svelte';
  import { bookmarks, loadBookmarks, addBookmark } from '../lib/bookmarks.svelte.ts';
  import {
    ChevronDown, Play, Pause, SkipBack, SkipForward, RotateCcw, RotateCw, Moon, ListMusic, Bookmark, Gauge, LoaderCircle, WifiOff, Check, BookOpen,
    ListOrdered, Cast, ChevronUp, X, Plus,
  } from '@lucide/svelte';
  import { toast } from '../lib/toast.svelte.ts';

  /** The e-book of what is playing, to read on from here. */
  let ebook = $state<string | null>(null);
  $effect(() => {
    const n = player.now;
    ebook = null;
    if (!n || n.kind !== 'abs') return;
    cached(`versions.${n.id}`, 120_000, () => api.get<{ versions: { id: string; removed?: boolean }[]; preferred: string | null }>(`/api/books/${encodeURIComponent(n.id)}/versions`))
      .then((v) => {
        if (player.now?.id !== n.id) return;
        const e = v.versions.filter((b) => b.id.startsWith('eb-') && !b.removed);
        ebook = (e.find((b) => b.id === v.preferred) ?? e[0])?.id ?? null;
      })
      .catch(() => {});
  });
  // Escape closes the player, unless a sheet of its own (queue, sleep, …) is open on top: that one goes first.
  $effect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      closeSheet();
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  });

  async function readOn() {
    if (!ebook) return;
    buzz('medium');
    if (player.playing) pause();
    await syncNow().catch(() => {});
    invalidate('home.');
    const to = `/read/${encodeURIComponent(ebook)}`;
    closeSheet();
    setTimeout(() => navigate(to), 60);
  }

  let sub = $state<null | 'speed' | 'sleep' | 'chapters' | 'bookmarks' | 'queue'>(null);
  const outputs = canPickOutput();
  /** The next book in this series, shown under the queue. */
  let seriesNext = $state<import('../lib/types.ts').BookCard | null>(null);
  $effect(() => {
    const n = player.now;
    seriesNext = null;
    if (n?.kind === 'abs') void nextInSeries(n.id).then((c) => (player.now?.id === n.id ? (seriesNext = c) : null));
  });
  function playNow(id: string) {
    buzz('medium');
    sub = null;
    void playAbs(id, { autoplay: true }).catch(() => toast(t('player.error'), 'error'));
  }
  const bookPct = $derived(player.now?.duration ? Math.round((player.time / player.now.duration) * 100) : 0);
  let bmName = $state('');
  let bmAt = $state(0);
  function openBookmarks() {
    if (!player.now) return;
    bmAt = Math.floor(player.time);
    bmName = currentChapter().chapter?.title ?? '';
    void loadBookmarks(player.now.id, player.now.kind);
    sub = 'bookmarks';
  }
  async function saveBookmark() {
    if (!player.now) return;
    await addBookmark(player.now.id, player.now.kind, bmAt, bmName);
    bmName = '';
  }
  let scrubbing = $state<number | null>(null);
  let mode = $state<'chapter' | 'book'>('chapter');
  let mood = $state('245 154 53');
  let dragY = $state(0);

  $effect(() => {
    const c = player.now?.cover;
    if (c) moodColor(c).then((m) => (mood = m));
  });

  const cur = $derived(currentChapter());
  const hasChapters = $derived((player.now?.chapters.length ?? 0) > 1);
  const useChapter = $derived(mode === 'chapter' && hasChapters && cur.chapter);
  const span = $derived(
    useChapter && cur.chapter ? { start: cur.chapter.start, end: cur.chapter.end } : { start: 0, end: player.now?.duration ?? 0 },
  );
  const shownTime = $derived(scrubbing ?? player.time);
  const rel = $derived(Math.max(0, shownTime - span.start));
  const len = $derived(Math.max(1, span.end - span.start));

  const speeds = [0.75, 0.9, 1, 1.1, 1.2, 1.3, 1.5, 1.75, 2, 2.5, 3];
  const timers = [5, 10, 15, 30, 45, 60, 90];

  // Scrubbing the whole book: a light tick each time you pass into another chapter.
  let scrubChapter = -1;
  function onScrub(e: Event) {
    scrubbing = span.start + Number((e.target as HTMLInputElement).value);
    const chs = player.now?.chapters ?? [];
    if (useChapter || chs.length < 2) return;
    const at = scrubbing;
    const i = chs.findIndex((c) => at >= c.start && at < c.end);
    if (scrubChapter !== -1 && i !== scrubChapter) buzz('selection');
    scrubChapter = i;
  }
  function endScrub() {
    if (scrubbing !== null) seek(scrubbing);
    scrubbing = null;
    scrubChapter = -1;
    buzz('light');
  }
</script>

{#if player.now}
  <div class="fixed inset-0 z-[60]" transition:fade={{ duration: 200 }}>
    <div class="absolute inset-0 bg-black/40" style:opacity={1 - dragY / 600}></div>
    <div
      class="absolute inset-0 flex flex-col overflow-hidden bg-ink-950"
      style="--ambient: {mood}; padding-top: calc(var(--safe-top) + 6px); padding-bottom: calc(var(--safe-bottom) + 14px);"
      transition:fly={{ y: 900, duration: 480, easing: cubicOut, opacity: 1 }}
      {@attach dragDismiss({ onDismiss: closeSheet, onMove: (y) => (dragY = y), threshold: 160 })}
    >
      <!-- ambient backdrop from the cover -->
      <div class="pointer-events-none absolute inset-0">
        <img src={player.now.cover} alt="" class="absolute inset-0 h-full w-full scale-150 object-cover opacity-45 blur-3xl saturate-150" />
        <div class="absolute inset-0" style="background: radial-gradient(90% 60% at 50% 18%, rgb({mood} / 0.30), transparent 70%), linear-gradient(180deg, rgb(13 11 10 / 0.35) 0%, rgb(13 11 10 / 0.85) 55%, #0d0b0a 100%);"></div>
      </div>

      <div class="relative flex items-center justify-between px-4" data-drag-handle>
        <div class="flex {outputs ? 'w-[5.5rem]' : ''}">
          <button {@attach haptic()} class="grid h-11 w-11 place-items-center rounded-full text-cream-100 active:bg-cream-50/10" onclick={closeSheet} aria-label={t('common.close')}>
            <ChevronDown size={28} />
          </button>
        </div>
        <div class="text-center">
          <p class="text-2xs font-semibold tracking-[0.16em] text-cream-400 uppercase">{t('player.nowPlaying')}</p>
          {#if player.offline}
            <p class="mt-0.5 flex items-center justify-center gap-1 text-2xs text-ember-300"><WifiOff size={11} />{t('player.offline')}</p>
          {/if}
        </div>
        <div class="flex">
          {#if outputs}
            <button {@attach haptic()} class="grid h-11 w-11 place-items-center rounded-full text-cream-100 active:bg-cream-50/10" onclick={pickOutput} aria-label={t('player.output')} title={t('player.output')}>
              <Cast size={20} />
            </button>
          {/if}
          <button
            {@attach haptic()}
            class="grid h-11 w-11 place-items-center rounded-full text-cream-100 active:bg-cream-50/10 disabled:opacity-30"
            onclick={openBookmarks}
            aria-label={t('book.bookmarks')}
          >
            <Bookmark size={21} fill={bookmarks.id === player.now.id && bookmarks.list.length ? 'currentColor' : 'none'} />
          </button>
        </div>
      </div>

      <div class="relative flex flex-1 flex-col justify-center px-7">
        <button
          class="mx-auto block w-full max-w-[min(78vw,22rem)] transition-transform duration-700 ease-[var(--ease-spring)] {player.playing ? 'scale-100' : 'scale-[0.9]'}"
          onclick={() => {
            closeSheet();
            navigate(player.now!.kind === 'abs' ? `/book/${encodeURIComponent(player.now!.id)}` : `/free/${player.now!.id}`);
          }}
          aria-label={player.now.title}
        >
          <img
            src={player.now.cover}
            alt=""
            class="aspect-square w-full rounded-[1.75rem] object-cover"
            style="view-transition-name: player-cover; box-shadow: 0 30px 70px -20px rgb({mood} / 0.55), 0 20px 50px -20px rgb(0 0 0 / 0.9), inset 0 0 0 1px rgb(255 255 255 / 0.08);"
          />
        </button>

        <div class="mt-8 min-w-0">
          <h2 class="line-clamp-2 font-display text-[1.6rem] leading-tight font-semibold text-cream-50">{player.now.title}</h2>
          <p class="mt-1 truncate text-body text-cream-300">{player.now.author}</p>
          {#if player.now.duration > 0}
            <p class="mt-1 text-small text-cream-400 tabular-nums">{bookPct > 0 ? t('player.bookLeft', { time: formatDuration(remaining(), true), pct: bookPct }) : t('player.bookLeftOnly', { time: formatDuration(remaining(), true) })}</p>
          {/if}
        </div>

        <!-- chapter pill -->
        {#if hasChapters && cur.chapter}
          <button
            {@attach haptic('selection')}
            class="mt-4 flex w-full items-center gap-2 rounded-2xl bg-cream-50/6 px-3.5 py-2.5 text-left active:bg-cream-50/10"
            onclick={() => (sub = 'chapters')}
          >
            <ListMusic size={16} class="shrink-0 text-[rgb(var(--ambient))]" />
            <span class="truncate text-small text-cream-100">{cur.chapter.title}</span>
            <span class="ml-auto shrink-0 text-meta text-cream-400 tabular-nums">{cur.index + 1}/{player.now.chapters.length}</span>
          </button>
        {/if}

        <!-- scrubber -->
        <div class="mt-5">
          <input
            type="range"
            class="scrub"
            min="0"
            max={len}
            step="1"
            value={rel}
            style:--p="{(rel / len) * 100}%"
            oninput={onScrub}
            onchange={endScrub}
            onpointerup={endScrub}
            aria-label={t('player.chapterProgress')}
            data-no-drag
          />
          <div class="mt-0.5 flex justify-between text-meta text-cream-400 tabular-nums">
            <span>{clock(rel)}</span>
            {#if hasChapters}
              <button class="rounded-full px-2 text-2xs font-semibold tracking-wide text-cream-300 uppercase" onclick={() => (mode = mode === 'chapter' ? 'book' : 'chapter')}>
                {mode === 'chapter' ? t('player.chapterProgress') : t('player.bookProgress')}
              </button>
            {:else}
              <span>{t('common.left', { time: formatDuration(remaining(), true) })}</span>
            {/if}
            <span>-{clock((len - rel) / (player.rate || 1))}</span>
          </div>
        </div>

        <!-- transport -->
        <div class="mt-4 flex items-center justify-between">
          <button {@attach haptic()} class="grid h-12 w-12 place-items-center rounded-full text-cream-200 active:scale-90 disabled:opacity-25" onclick={prevChapter} disabled={!hasChapters} aria-label={t('player.prevChapter')}>
            <SkipBack size={24} fill="currentColor" />
          </button>
          <button {@attach haptic()} class="relative grid h-14 w-14 place-items-center rounded-full text-cream-50 active:scale-90" onclick={() => skip(-settings.skipBack)} aria-label={t('player.back', { s: settings.skipBack })}>
            <RotateCcw size={30} strokeWidth={1.7} />
            <span class="absolute text-2xs font-bold">{settings.skipBack}</span>
          </button>
          <button
            {@attach haptic('medium')}
            class="grid h-20 w-20 place-items-center rounded-full bg-cream-50 text-ink-950 transition-transform duration-300 ease-[var(--ease-spring)] active:scale-90"
            style="box-shadow: 0 14px 40px -10px rgb({mood} / 0.7);"
            onclick={toggle}
            aria-label={player.playing ? t('player.pause') : t('player.play')}
          >
            {#if player.buffering && !player.playing}
              <LoaderCircle size={32} class="animate-spin" />
            {:else if player.playing}
              <Pause size={32} fill="currentColor" />
            {:else}
              <Play size={32} fill="currentColor" class="translate-x-[2px]" />
            {/if}
          </button>
          <button {@attach haptic()} class="relative grid h-14 w-14 place-items-center rounded-full text-cream-50 active:scale-90" onclick={() => skip(settings.skipForward)} aria-label={t('player.forward', { s: settings.skipForward })}>
            <RotateCw size={30} strokeWidth={1.7} />
            <span class="absolute text-2xs font-bold">{settings.skipForward}</span>
          </button>
          <button {@attach haptic()} class="grid h-12 w-12 place-items-center rounded-full text-cream-200 active:scale-90 disabled:opacity-25" onclick={nextChapter} disabled={!hasChapters} aria-label={t('player.nextChapter')}>
            <SkipForward size={24} fill="currentColor" />
          </button>
        </div>
        {#if player.error}
          <p class="mt-3 text-center text-sm text-red-300">{player.error}</p>
        {/if}
      </div>

      {#if queue.offer}
        {@const o = queue.offer}
        <div class="relative mx-5 mb-2 flex items-center gap-3 rounded-2xl bg-[rgb(var(--ambient)/0.14)] p-2.5 ring-1 ring-[rgb(var(--ambient)/0.3)]" transition:fly={{ y: 20, duration: 300 }}>
          <Cover id={o.id} title={o.title} size={120} class="h-12 w-12 shrink-0" rounded="rounded-lg" />
          <div class="min-w-0 flex-1">
            <p class="text-2xs font-semibold tracking-[0.12em] text-cream-300 uppercase">{t('queue.nextInSeries')}</p>
            <p class="truncate text-label font-semibold text-cream-50">{o.title}</p>
          </div>
          <button class="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-cream-50 text-ink-950 active:scale-90" onclick={() => playNow(o.id)} aria-label={t('player.play')}><Play size={18} fill="currentColor" class="translate-x-[1px]" /></button>
          <button class="grid h-10 w-8 shrink-0 place-items-center text-cream-400" onclick={() => (queue.offer = null)} aria-label={t('common.close')}><X size={18} /></button>
        </div>
      {/if}

      <!-- tools -->
      <div class="relative mt-2 grid {ebook ? 'grid-cols-5' : 'grid-cols-4'} gap-2 px-5">
        <button {@attach haptic('selection')} class="glass flex flex-col items-center gap-1 rounded-2xl py-2.5 text-cream-100 active:scale-95" onclick={() => (sub = 'speed')}>
          <Gauge size={19} />
          <span class="text-meta font-semibold tabular-nums">{player.rate.toString().replace('.', ',')}×</span>
        </button>
        <button
          {@attach haptic('selection')}
          class="glass flex flex-col items-center gap-1 rounded-2xl py-2.5 active:scale-95 {player.sleep.mode !== 'off' ? 'text-[rgb(var(--ambient))]' : 'text-cream-100'}"
          onclick={() => (sub = 'sleep')}
        >
          <Moon size={19} fill={player.sleep.mode !== 'off' ? 'currentColor' : 'none'} />
          <span class="text-meta font-semibold tabular-nums">
            {player.sleep.mode === 'off' ? t('player.sleep') : clock(player.sleepLeft)}
          </span>
        </button>
        <button {@attach haptic('selection')} class="glass flex flex-col items-center gap-1 rounded-2xl py-2.5 text-cream-100 active:scale-95 disabled:opacity-30" onclick={() => (sub = 'chapters')} disabled={!hasChapters}>
          <ListMusic size={19} />
          <span class="text-meta font-semibold">{t('book.chapters')}</span>
        </button>
        <button {@attach haptic('selection')} class="glass relative flex flex-col items-center gap-1 rounded-2xl py-2.5 text-cream-100 active:scale-95" onclick={() => (sub = 'queue')}>
          <ListOrdered size={19} />
          <span class="text-meta font-semibold">{t('queue.short')}</span>
          {#if queue.items.length}<span class="absolute top-1.5 right-2 grid h-4 min-w-4 place-items-center rounded-full bg-[rgb(var(--ambient))] px-1 text-2xs font-bold text-ink-950">{queue.items.length}</span>{/if}
        </button>
        {#if ebook}
          <button {@attach haptic('selection')} class="glass flex flex-col items-center gap-1 rounded-2xl py-2.5 text-cream-100 active:scale-95" onclick={readOn} aria-label={t('ebook.readEbook')}>
            <BookOpen size={19} />
            <span class="text-meta font-semibold">{t('ebook.read')}</span>
          </button>
        {/if}
      </div>
    </div>
  </div>

  {#if sub === 'speed'}
    <Sheet title={t('player.speed')} onclose={() => (sub = null)}>
      <div class="px-3 pb-4">
        <p class="text-center font-display text-5xl font-semibold text-cream-50 tabular-nums">{player.rate.toFixed(2).replace(/0$/, '').replace('.', ',')}×</p>
        <input
          type="range"
          class="scrub mt-6"
          min="0.5"
          max="3"
          step="0.05"
          value={player.rate}
          style:--p="{((player.rate - 0.5) / 2.5) * 100}%"
          oninput={(e) => setRate(Number((e.target as HTMLInputElement).value))}
          data-no-drag
        />
        <div class="mt-5 grid grid-cols-4 gap-2">
          {#each speeds as s (s)}
            <button
              {@attach haptic('selection')}
              class="rounded-xl py-2.5 text-sm font-semibold tabular-nums transition-colors {Math.abs(player.rate - s) < 0.01 ? 'bg-ember-400 text-ink-950' : 'bg-cream-50/6 text-cream-100'}"
              onclick={() => setRate(s)}>{String(s).replace('.', ',')}×</button
            >
          {/each}
        </div>
      </div>
    </Sheet>
  {:else if sub === 'sleep'}
    <Sheet title={t('player.sleepTitle')} onclose={() => (sub = null)}>
      <div class="flex flex-col gap-1 px-2 pb-3">
        {#if player.sleep.mode !== 'off'}
          <p class="mb-1 text-center text-sm text-ember-300">{t('player.sleepIn', { time: clock(player.sleepLeft) })}</p>
          <button class="mx-auto mb-2 flex items-center gap-1.5 rounded-full bg-cream-50/8 px-4 py-2 text-small font-semibold text-cream-100 active:bg-cream-50/14" onclick={() => extendSleep(10)}><Plus size={15} />{t('player.sleepAdd')}</button>
        {/if}
        <button class="flex items-center justify-between rounded-xl px-4 py-3.5 text-left text-cream-50 active:bg-cream-50/8" onclick={() => { setSleep('off'); sub = null; }}>
          {t('player.sleepOff')}{#if player.sleep.mode === 'off'}<Check size={18} class="text-ember-300" />{/if}
        </button>
        {#if hasChapters}
          <button class="flex items-center justify-between rounded-xl px-4 py-3.5 text-left text-cream-50 active:bg-cream-50/8" onclick={() => { setSleep('chapter'); sub = null; }}>
            {t('player.sleepEndChapter')}{#if player.sleep.mode === 'chapter'}<Check size={18} class="text-ember-300" />{/if}
          </button>
        {/if}
        {#each timers as m (m)}
          <button class="flex items-center justify-between rounded-xl px-4 py-3.5 text-left text-cream-50 active:bg-cream-50/8" onclick={() => { setSleep(m); sub = null; }}>
            {formatDuration(m * 60)}
            {#if player.sleep.mode === 'time' && player.sleep.minutes === m}<Check size={18} class="text-ember-300" />{/if}
          </button>
        {/each}
      </div>
    </Sheet>
  {:else if sub === 'chapters' && player.now}
    <Sheet title={t('book.chapters')} onclose={() => (sub = null)} tall>
      <ol class="pb-3">
        {#each player.now.chapters as ch, i (i)}
          {@const active = i === cur.index}
          <li>
            <button
              class="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left active:bg-cream-50/8 {active ? 'bg-cream-50/6' : ''}"
              onclick={() => { seek(ch.start); buzz('light'); sub = null; }}
              {@attach (el: HTMLElement) => { if (active) requestAnimationFrame(() => el.scrollIntoView({ block: 'center' })); }}
            >
              <span class="w-7 shrink-0 text-right text-xs text-cream-500 tabular-nums">{i + 1}</span>
              <span class="min-w-0 flex-1 truncate text-body {active ? 'font-semibold text-ember-300' : 'text-cream-100'}">{ch.title}</span>
              {#if active && player.playing}
                <span class="eq flex h-3.5 items-end gap-[2px] text-ember-300"><span class="h-full"></span><span class="h-full"></span><span class="h-full"></span></span>
              {/if}
              <span class="shrink-0 text-xs text-cream-500 tabular-nums">{clock(ch.end - ch.start)}</span>
            </button>
          </li>
        {/each}
      </ol>
    </Sheet>
  {:else if sub === 'queue'}
    <Sheet title={t('queue.title')} onclose={() => (sub = null)} tall>
      <div class="px-1 pb-3">
        {#if queue.items.length}
          <ol class="overflow-hidden rounded-2xl bg-cream-50/4 ring-1 ring-cream-50/6">
            {#each queue.items as q, i (q.id)}
              <li class="flex items-center gap-2 border-b border-cream-50/5 py-2 pr-1 pl-2 last:border-0">
                <button class="flex min-w-0 flex-1 items-center gap-3 text-left" onclick={() => playNow(q.id)}>
                  <Cover id={q.id} title={q.title} size={120} class="h-11 w-11 shrink-0" rounded="rounded-lg" />
                  <span class="min-w-0">
                    <span class="block truncate text-label font-semibold text-cream-50">{q.title}</span>
                    {#if q.author}<span class="block truncate text-meta text-cream-400">{q.author}</span>{/if}
                  </span>
                </button>
                <button class="grid h-9 w-8 place-items-center text-cream-400 disabled:opacity-25" disabled={i === 0} onclick={() => { buzz('selection'); moveInQueue(q.id, -1); }} aria-label={t('queue.up')}><ChevronUp size={18} /></button>
                <button class="grid h-9 w-8 place-items-center text-cream-400 disabled:opacity-25" disabled={i === queue.items.length - 1} onclick={() => { buzz('selection'); moveInQueue(q.id, 1); }} aria-label={t('queue.down')}><ChevronDown size={18} /></button>
                <button class="grid h-9 w-8 place-items-center text-cream-400" onclick={() => { buzz('light'); dequeue(q.id); }} aria-label={t('queue.remove')}><X size={17} /></button>
              </li>
            {/each}
          </ol>
          <button class="mt-2 w-full rounded-xl py-2.5 text-small font-semibold text-cream-400 active:text-cream-200" onclick={() => { buzz('warning'); clearQueue(); }}>{t('queue.clear')}</button>
        {:else}
          <p class="px-3 py-4 text-center text-sm text-cream-400">{t('queue.empty')}</p>
        {/if}
        {#if seriesNext && !queue.items.some((q) => q.id === seriesNext!.id)}
          {@const n = seriesNext}
          <p class="mt-4 mb-2 px-2 text-2xs font-semibold tracking-[0.14em] text-cream-500 uppercase">{t('queue.nextInSeries')}</p>
          <button class="flex w-full items-center gap-3 rounded-2xl bg-cream-50/4 p-2 text-left ring-1 ring-cream-50/6 active:bg-cream-50/8" onclick={() => playNow(n.id)}>
            <Cover id={n.id} title={n.title} size={120} class="h-11 w-11 shrink-0" rounded="rounded-lg" />
            <span class="min-w-0 flex-1">
              <span class="block truncate text-label font-semibold text-cream-50">{n.title}</span>
              <span class="block truncate text-meta text-cream-400">{formatDuration(n.duration, true)}</span>
            </span>
            <Play size={18} class="mr-2 text-cream-300" />
          </button>
        {/if}
      </div>
    </Sheet>
  {:else if sub === 'bookmarks' && player.now}
    <Sheet title={t('book.bookmarks')} onclose={() => (sub = null)} tall>
      <form class="mb-4 flex flex-col gap-2 px-1" onsubmit={(e) => { e.preventDefault(); saveBookmark(); }}>
        <input
          bind:value={bmName}
          maxlength="120"
          placeholder={t('bookmarks.namePlaceholder')}
          class="w-full rounded-2xl bg-cream-50/8 px-4 py-3 text-body text-cream-50 placeholder:text-cream-500 focus:ring-2 focus:ring-ember-400/60 focus:outline-none"
        />
        <button {@attach haptic('medium')} type="submit" class="ember-gradient flex items-center justify-center gap-2 rounded-2xl py-3 font-semibold text-ink-950 active:scale-[0.98]">
          <Bookmark size={17} />{t('bookmarks.add', { time: clock(bmAt) })}
        </button>
      </form>
      <div class="px-1 pb-3">
        <BookmarkList id={player.now.id} kind={player.now.kind} chapters={player.now.chapters} current={player.time} onplay={(time) => { seek(time); if (!player.playing) toggle(); sub = null; }} />
      </div>
    </Sheet>
  {/if}
{/if}
