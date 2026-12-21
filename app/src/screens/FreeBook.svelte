<script lang="ts">
  import { onMount } from 'svelte';
  import Cover from '../components/Cover.svelte';
  import DownloadButton from '../components/DownloadButton.svelte';
  import BookmarkList from '../components/BookmarkList.svelte';
  import { bookmarks, loadBookmarks } from '../lib/bookmarks.svelte.ts';
  import { api, cached, peek, freeAudioUrl, freeCover } from '../lib/api.ts';
  import { router, back, openSheet } from '../lib/router.svelte.ts';
  import { t, formatDuration, clock } from '../lib/i18n.svelte.ts';
  import { player, playFree, toggle, seek } from '../lib/player.svelte.ts';
  import { getDownload, downloadFree } from '../lib/downloads.svelte.ts';
  import { moodColor, setAmbient } from '../lib/color.ts';
  import { haptic, buzz } from '../lib/haptics.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import type { FreeBook } from '../lib/types.ts';
  import { ChevronLeft, Play, Pause, ExternalLink, Scale, AudioLines } from '@lucide/svelte';

  const id = $derived(router.route.params.id!);
  let book = $state<FreeBook | null>(peek(`free.${router.route.params.id}`) ?? null);
  let error = $state(false);

  onMount(async () => {
    void loadBookmarks(id, 'free');
    try {
      book = await cached(`free.${id}`, 600_000, () => api.get<FreeBook>(`/api/free/${id}`));
    } catch {
      const dl = await getDownload(id);
      if (dl) book = dl.item as FreeBook;
      else error = true;
    }
  });

  const cover = $derived(freeCover(book?.coverUrl, 480));
  $effect(() => {
    if (cover) moodColor(cover).then(setAmbient);
  });

  const isCurrent = $derived(player.now?.id === id);
  const data = $derived(book && book.tracks ? { id: book.id, title: book.title, author: book.author, reader: book.reader, coverUrl: book.coverUrl, duration: book.duration, tracks: book.tracks } : null);
  const sourceName = $derived(book?.source === 'lydbog' ? 'lydbog.com' : book?.source === 'ai' ? (book.pageUrl.includes('gutenberg') ? 'Project Gutenberg' : 'Arkiv for Dansk Litteratur') : 'LibriVox');

  function start(track?: number) {
    if (!data) return;
    if (isCurrent && track === undefined) {
      toggle();
      return;
    }
    if (isCurrent && track !== undefined) {
      buzz('light');
      seek(player.now!.tracks[track]?.start ?? 0);
      return;
    }
    playFree(data, track === undefined ? {} : { track, at: undefined })
      .then(() => openSheet('player'))
      .catch(() => toast(t('player.error'), 'error'));
  }
  function playAt(time: number) {
    if (!data) return;
    if (isCurrent) return seek(time);
    playFree(data, { at: time }).then(() => openSheet('player')).catch(() => toast(t('player.error'), 'error'));
  }
  const currentTrack = $derived(isCurrent ? player.trackIndex : -1);
</script>

<main class="detail pb-nav relative z-10">
  <div class="detail-hero relative overflow-hidden" style="padding-top: calc(var(--safe-top) + 8px);">
    {#if cover}
      <div class="pointer-events-none absolute inset-0 -z-10">
        <img src={cover} alt="" class="h-full w-full scale-125 object-cover opacity-35 blur-3xl saturate-150" />
        <div class="absolute inset-0" style="background: linear-gradient(180deg, rgb(13 11 10 / 0.2), #0d0b0a 92%);"></div>
      </div>
    {/if}
    <div class="px-3">
      <button {@attach haptic()} class="glass grid h-11 w-11 place-items-center rounded-full" onclick={() => back('/library?tab=free')} aria-label={t('common.back')}>
        <ChevronLeft size={24} />
      </button>
    </div>
    {#if book}
      <div class="flex flex-col items-center px-6 pt-4 pb-2 text-center">
        <Cover id={book.id} src={cover} title={book.title} eager vt="hero-cover" class="aspect-square w-[min(62vw,15rem)]" rounded="rounded-[1.75rem]" />
        <span class="mt-5 rounded-full bg-ember-400/15 px-3 py-1 text-2xs font-semibold tracking-[0.12em] text-ember-300 uppercase">{book.source === 'lydbog' ? t('free.lydbog') : book.source === 'ai' ? t('free.ai') : t('free.librivox')}</span>
        <h1 class="rise mt-3 font-display text-[1.75rem] leading-tight font-semibold tracking-tight">{book.title}</h1>
        {#if book.author}<p class="mt-1.5 text-body font-medium text-ember-300">{book.author}</p>{/if}
        <p class="mt-1.5 text-small text-cream-400">
          {[book.year ? String(book.year) : '', book.reader ? t('common.readBy', { name: book.reader }) : '', formatDuration(book.duration), t('free.tracks', { n: book.trackCount })].filter(Boolean).join(' · ')}
        </p>
        {#if book.subjects?.length}
          <div class="mt-3 flex flex-wrap justify-center gap-1.5">
            {#each book.subjects as sub (sub)}<span class="rounded-full bg-cream-50/8 px-2.5 py-1 text-meta font-medium text-cream-200">{sub}</span>{/each}
          </div>
        {/if}
      </div>
    {/if}
  </div>

  {#if error}
    <p class="px-6 py-10 text-center text-cream-300">{t('common.error')}</p>
  {:else if book}
    <div class="px-5">
      <div class="mt-4 flex gap-2.5">
        <button
          {@attach haptic('medium')}
          disabled={!data}
          class="glow ember-gradient flex flex-1 items-center justify-center gap-2 rounded-2xl py-3.5 text-[1rem] font-semibold text-ink-950 transition-transform active:scale-[0.98] disabled:opacity-50"
          onclick={() => start()}
        >
          {#if isCurrent && player.playing}<Pause size={19} fill="currentColor" />{t('player.pause')}{:else}<Play size={19} fill="currentColor" />{t('book.play')}{/if}
        </button>
        {#if data}<DownloadButton id={book.id} compact start={() => downloadFree(data!)} />{/if}
      </div>

      {#if book.description}
        <section class="mt-7">
          <h2 class="font-display text-xl font-semibold">{t('book.about')}</h2>
          <p class="mt-2 text-body leading-relaxed whitespace-pre-line text-cream-200">{book.description}</p>
        </section>
      {/if}

      {#if book.authorBio}
        <section class="mt-7">
          <h2 class="font-display text-xl font-semibold">{t('free.aboutAuthor')}</h2>
          <p class="mt-2 text-body leading-relaxed text-cream-200">{book.authorBio}</p>
          {#if book.authorUrl}
            <a href={book.authorUrl} target="_blank" rel="noopener" class="mt-2 inline-flex items-center gap-1.5 text-sm font-semibold text-ember-300">{t('free.wikipedia')}<ExternalLink size={14} /></a>
          {/if}
        </section>
      {/if}

      {#if book.tracks?.length}
        <section class="mt-7">
          <h2 class="font-display text-xl font-semibold">{t('book.chapters')}</h2>
          <ol class="mt-2 overflow-hidden rounded-2xl bg-cream-50/4 ring-1 ring-cream-50/6">
            {#each book.tracks as tr, i (i)}
              <li class="border-b border-cream-50/5 last:border-0">
                <button class="flex w-full items-center gap-3 px-4 py-3 text-left active:bg-cream-50/6" onclick={() => start(i)}>
                  <span class="grid w-6 shrink-0 place-items-center text-xs text-cream-500 tabular-nums">
                    {#if currentTrack === i}<AudioLines size={15} class="text-ember-300" />{:else}{i + 1}{/if}
                  </span>
                  <span class="min-w-0 flex-1 truncate text-label {currentTrack === i ? 'font-semibold text-ember-300' : 'text-cream-100'}">{tr.title}</span>
                  {#if tr.duration}<span class="text-xs text-cream-500 tabular-nums">{clock(tr.duration)}</span>{/if}
                </button>
              </li>
            {/each}
          </ol>
        </section>
      {/if}

      {#if bookmarks.id === id && bookmarks.list.length && book.tracks}
        {@const parts = (() => { let o = 0; return book.tracks!.map((tr) => { const c = { start: o, end: o + (tr.duration ?? 0), title: tr.title }; o += tr.duration ?? 0; return c; }); })()}
        <section class="mt-7">
          <h2 class="font-display text-xl font-semibold">{t('book.bookmarks')}</h2>
          <div class="mt-2"><BookmarkList {id} kind="free" chapters={parts} onplay={playAt} /></div>
        </section>
      {/if}

      <section class="mt-7 rounded-2xl bg-cream-50/4 p-4 text-sm ring-1 ring-cream-50/6">
        <p class="flex items-center gap-2 font-semibold"><Scale size={16} class="text-ember-300" />{t('book.license')}</p>
        <p class="mt-1 text-cream-300">{book.license}</p>
        <a href={book.pageUrl} target="_blank" rel="noopener" class="mt-3 inline-flex items-center gap-1.5 font-semibold text-ember-300">
          {t('book.visitSource')} – {sourceName}<ExternalLink size={14} />
        </a>
      </section>
    </div>
  {:else}
    <div class="px-5 pt-6"><div class="shimmer mx-auto h-14 w-full rounded-2xl"></div></div>
  {/if}
</main>
