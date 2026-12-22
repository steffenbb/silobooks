<script lang="ts">
  import { onMount } from 'svelte';
  import Cover from '../components/Cover.svelte';
  import BookCard from '../components/BookCard.svelte';
  import Shelf from '../components/Shelf.svelte';
  import ProgressBar from '../components/ProgressBar.svelte';
  import WishButton from '../components/WishButton.svelte';
  import Credits from '../components/Credits.svelte';
  import Together from '../components/Together.svelte';
  import SiloConnect from '../components/SiloConnect.svelte';
  import MoreMenu from '../components/MoreMenu.svelte';
  import { hideFromContinue } from '../lib/continue.svelte.ts';
  import { share } from '../lib/share.ts';
  import { api, cached, peek, coverUrl, invalidate, ApiError } from '../lib/api.ts';
  import { router, back, link, navigate } from '../lib/router.svelte.ts';
  import { t, formatDuration, bytes } from '../lib/i18n.svelte.ts';
  import { languageName, seriesBadge } from '../lib/versions.ts';
  import { progress, loadProgress } from '../lib/progress.svelte.ts';
  import { moodColor, setAmbient } from '../lib/color.ts';
  import { haptic, buzz } from '../lib/haptics.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import { isEbook, type BookCard as Card, type EbookInfo } from '../lib/types.ts';
  import { ChevronLeft, BookOpen, Layers, Headphones, Check, TriangleAlert, CircleCheck, Circle, Share2, EyeOff } from '@lucide/svelte';

  const id = $derived(router.route.params.id!);
  let info = $state<EbookInfo | null>(peek(`ebookinfo.${router.route.params.id}`) ?? null);
  let card = $state<(Card & { description: string | null }) | null>(null);
  let problem = $state<'' | 'no-silo-key' | 'not-allowed' | 'gone' | 'error'>('');
  let versions = $state<Card[]>([]);
  let preferred = $state<string | null>(null);
  let expanded = $state(false);
  let series = $state<{ name: string; books: Card[] } | null>(null);
  let more = $state<Card[]>([]);

  onMount(async () => {
    loadProgress();
    // The catalogue card shows at once; the reader's files and place come from Silo.
    cached(`meta.${id}`, 600_000, () => api.get<{ book: Card & { description: string | null } }>(`/api/books/${encodeURIComponent(id)}/meta`))
      .then((m) => (card = m.book))
      .catch(() => {});
    api
      .get<{ versions: Card[]; preferred: string | null }>(`/api/books/${encodeURIComponent(id)}/versions`)
      .then((v) => {
        versions = v.versions;
        preferred = v.preferred;
      })
      .catch(() => {});
    await loadInfo();
  });

  async function loadInfo(fresh = false) {
    problem = '';
    if (fresh) invalidate(`ebookinfo.${id}`);
    try {
      info = await cached(`ebookinfo.${id}`, 30_000, () => api.get<EbookInfo>(`/api/ebooks/${encodeURIComponent(id)}`));
    } catch (e) {
      const code = e instanceof ApiError ? e.message : '';
      problem = code === 'no-silo-key' || code === 'not-allowed' || code === 'gone' ? code : 'error';
      if (problem === 'gone') {
        toast(t('ebook.gone'), 'error');
        invalidate('home.');
      }
    }
  }

  $effect(() => {
    moodColor(coverUrl(id, 320)).then(setAmbient);
  });

  const book = $derived(info?.book ?? card);

  // The same shelves as an audiobook's page: its series in order, and more by the author in any format.
  $effect(() => {
    const name = book?.seriesName;
    if (!name) return;
    cached(`series.${name}`, 600_000, () => api.get<{ name: string; books: Card[] }>(`/api/series?name=${encodeURIComponent(name)}`))
      .then((r) => (series = r.books.length > 1 ? r : null))
      .catch(() => {});
  });
  $effect(() => {
    const author = book?.author;
    if (!author) return;
    const key = book?.workKey;
    const sname = book?.seriesName;
    cached(`author.${author.split(',')[0]!.trim()}`, 600_000, () => api.get<{ results: Card[] }>(`/api/catalog/browse?author=${encodeURIComponent(author)}&sort=popular&limit=20`).then((r) => r.results))
      .then((r) => (more = r.filter((b) => b.id !== id && !(key && b.workKey === key) && !(sname && b.seriesName === sname))))
      .catch(() => {});
  });
  const place = $derived(info?.place ?? null);
  const pct = $derived(place ? `${Math.round(place.progress * 100)} %` : '');
  const others = $derived(versions.filter((v) => v.id !== id && !v.removed));
  // The list shows this e-book too, first and marked "Vises nu", as the audiobook page does.
  const listed = $derived.by(() => {
    const self = versions.find((v) => v.id === id) ?? (book ? { ...book, id } : null);
    return self ? [self as Card, ...others] : others;
  });
  const audio = $derived(others.find((v) => !isEbook(v.id) && v.id === preferred) ?? others.find((v) => !isEbook(v.id)) ?? null);

  function listen() {
    if (!audio) return;
    buzz('medium');
    navigate(`/book/${encodeURIComponent(audio.id)}?v=1`);
  }

  const done = $derived(!!place && place.progress >= 0.995);
  async function toggleDone() {
    const next = !done;
    buzz(next ? 'success' : 'selection');
    const before = info;
    if (info) info = { ...info, place: { fileId: place?.fileId ?? null, location: place?.location ?? null, progress: next ? 1 : 0, updatedAt: Date.now() } as never };
    try {
      await api.put(`/api/ebooks/${encodeURIComponent(id)}/finished`, { finished: next });
      invalidate(`ebookinfo.${id}`);
      invalidate('home.');
      invalidate('lib.');
      toast(next ? t('ebook.markedRead') : t('ebook.markedUnread'), 'check');
    } catch {
      info = before;
      toast(t('common.error'), 'error');
    }
  }

  function read() {
    buzz('medium');
    navigate(`/read/${encodeURIComponent(id)}`);
  }

  async function choose(v: Card) {
    buzz('selection');
    await api.put(`/api/books/${encodeURIComponent(v.id)}/preferred`).catch(() => {});
    invalidate('versions.');
    invalidate('home.');
    navigate(`/book/${encodeURIComponent(v.id)}?v=1`, { replace: true });
  }
</script>

<main class="detail pb-nav relative z-10">
  <div class="detail-hero relative overflow-hidden" style="padding-top: calc(var(--safe-top) + 8px);">
    <div class="pointer-events-none absolute inset-0 -z-10">
      <img src={coverUrl(id, 320)} alt="" class="h-full w-full scale-125 object-cover opacity-35 blur-3xl saturate-150" />
      <div class="absolute inset-0" style="background: linear-gradient(180deg, rgb(13 11 10 / 0.2), #0d0b0a 92%);"></div>
    </div>
    <div class="px-3">
      <button {@attach haptic()} class="glass grid h-11 w-11 place-items-center rounded-full" onclick={() => back('/discover?format=ebook')} aria-label={t('common.back')}>
        <ChevronLeft size={24} />
      </button>
    </div>
    {#if book}
      <div class="flex flex-col items-center px-6 pt-4 pb-2 text-center">
        <Cover {id} title={book.title} eager vt="hero-cover" class="aspect-[2/3] w-[min(48vw,11.5rem)]" rounded="rounded-[1.25rem]" />
        <span class="mt-5 flex items-center gap-1.5 rounded-full bg-ember-400/15 px-3 py-1 text-2xs font-semibold tracking-[0.12em] text-ember-300 uppercase"><BookOpen size={12} />{t('ebook.label')}</span>
        <h1 class="rise mt-3 font-display text-[1.75rem] leading-tight font-semibold tracking-tight">{book.title}</h1>
        {#if book.author}
          <a href="/discover?author={encodeURIComponent(book.author)}" {@attach link} class="mt-1.5 text-body font-medium text-ember-300">{book.author}</a>
        {/if}
        <p class="mt-1.5 text-small text-cream-400">
          {[book.seriesName ? [book.seriesName, seriesBadge(book.seriesSeq)].filter(Boolean).join(' ') : '', book.year, languageName(book.language)].filter(Boolean).join(' · ')}
        </p>
      </div>
    {/if}
  </div>

  <div class="px-5">
    {#if info?.blocked === 'silo-login' || problem === 'no-silo-key'}
      <div class="mt-4"><SiloConnect onconnected={() => loadInfo(true)} /></div>
    {:else if problem === 'not-allowed'}
      <div class="mt-4 flex gap-3 rounded-2xl bg-ember-400/10 p-4 text-sm ring-1 ring-ember-400/25">
        <TriangleAlert size={18} class="mt-0.5 shrink-0 text-ember-300" />
        <p class="text-cream-200">{t('ebook.notAllowed')}</p>
      </div>
    {:else if problem === 'gone'}
      <p class="mt-4 text-center text-cream-300">{t('ebook.gone')}</p>
    {:else if problem === 'error'}
      <p class="mt-4 text-center text-cream-300">{t('common.error')}</p>
    {:else}
      <div class="mt-4 flex gap-2.5">
      <button
        {@attach haptic('medium')}
        disabled={!!info && !info.files.length}
        class="glow ember-gradient flex flex-1 items-center justify-center gap-2 rounded-2xl py-3.5 text-[1rem] font-semibold text-ink-950 transition-transform active:scale-[0.98] disabled:opacity-50"
        onclick={read}
      >
        <BookOpen size={19} />{place && place.progress > 0 && place.progress < 0.995 ? t('ebook.continue', { pct }) : t('ebook.read')}
      </button>
        {#if !place || place.progress <= 0}<WishButton {id} class="h-[3.25rem] w-[3.25rem] !rounded-2xl" />{/if}
        <MoreMenu
          title={book?.title ?? ''}
          class="h-[3.25rem] w-[3.25rem]"
          actions={[
            { icon: done ? Circle : CircleCheck, label: done ? t('ebook.markUnread') : t('ebook.markRead'), tone: done ? undefined : 'done', run: toggleDone },
            !!place && place.progress > 0 && !done && { icon: EyeOff, label: t('continue.removeShort'), run: () => hideFromContinue(id) },
            { icon: Share2, label: t('share.book'), run: () => share({ title: book?.title ?? '', text: [book?.title, book?.author].filter(Boolean).join(' – '), path: `/book/${encodeURIComponent(id)}` }) },
          ]}
        />
      </div>
      {#if place && place.progress > 0 && place.progress < 0.995}
        <ProgressBar value={place.progress} class="mt-3 h-1.5" />
      {/if}
    {/if}
    {#if audio}
      <button {@attach haptic()} class="glass mt-2.5 flex w-full items-center justify-center gap-2 rounded-2xl py-3 text-body font-semibold text-cream-50 transition-transform active:scale-[0.98]" onclick={listen}>
        <Headphones size={18} class="text-ember-300" />{t('ebook.listen')}
      </button>
    {/if}

    {#if others.length}
      <section class="mt-7">
        <h2 class="flex items-center gap-2 font-display text-xl font-semibold"><Layers size={18} class="text-ember-300" />{t('versions.title')}</h2>
        <p class="mt-1 text-small text-cream-400">{t('versions.lead')}</p>
        <ul class="mt-3 overflow-hidden rounded-2xl bg-cream-50/4 ring-1 ring-cream-50/6">
          {#each listed as v (v.id)}
            {@const vp = progress.map[v.id]}
            {@const here = v.id === id}
            <li class="border-b border-cream-50/5 last:border-0">
              <button
                class="flex w-full items-center gap-3 px-3 py-3 text-left transition-colors active:bg-cream-50/6 {here ? 'bg-ember-400/8' : ''}"
                onclick={() => (here ? null : choose(v))}
                aria-current={here ? 'true' : undefined}
              >
                <Cover id={v.id} title={v.title} size={120} class="h-12 w-12 shrink-0" rounded="rounded-lg" />
                <div class="min-w-0 flex-1">
                  <p class="flex items-center gap-1.5 truncate text-label font-semibold text-cream-50">
                    {#if isEbook(v.id)}<BookOpen size={14} />{[t('ebook.label'), v.publisher].filter(Boolean).join(' · ')}{:else}<Headphones size={14} class="text-ember-300" />{v.narrator || t('versions.unknownReader')}{/if}
                  </p>
                  <p class="truncate text-meta text-cream-400">{[languageName(v.language), formatDuration(v.duration, true)].filter(Boolean).join(' · ')}</p>
                  {#if vp && !vp.isFinished && vp.currentTime > 5}<ProgressBar value={vp.progress} class="mt-1.5 h-1" />{/if}
                </div>
                {#if preferred === v.id}
                  <span class="flex shrink-0 items-center gap-1 rounded-full bg-ember-400 px-2.5 py-1 text-2xs font-bold text-ink-950"><Check size={12} strokeWidth={3} />{t('versions.yours')}</span>
                {:else if here}
                  <span class="shrink-0 text-2xs text-cream-400">{t('versions.viewing')}</span>
                {:else}
                  <span class="shrink-0 rounded-full bg-cream-50/8 px-2.5 py-1 text-2xs font-semibold text-cream-100">{t('versions.choose')}</span>
                {/if}
              </button>
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    {#key id}<Together {id} finished={done} />{/key}

    {#if book}
      <section class="mt-7"><Credits author={book.author} series={book.seriesName ?? null} /></section>
    {/if}
    {#if book?.description}
      <section class="mt-7">
        <h2 class="font-display text-xl font-semibold">{t('book.about')}</h2>
        <p class="mt-2 text-body leading-relaxed whitespace-pre-line text-cream-200 {expanded ? '' : 'line-clamp-6'}">{book.description}</p>
        {#if !expanded && book.description.length > 320}
          <button class="mt-1 text-sm font-semibold text-ember-300" onclick={() => (expanded = true)}>{t('book.readMore')}</button>
        {/if}
      </section>
    {/if}
    {#if book}
      {@const file = info?.files?.[0]}
      {@const fmt = file ? [file.format.toUpperCase(), file.size ? bytes(file.size) : ''].filter(Boolean).join(' · ') : null}
      <section class="mt-7">
        <h2 class="font-display text-xl font-semibold">{t('book.details')}</h2>
        <dl class="mt-2 grid grid-cols-2 gap-x-4 gap-y-3 rounded-2xl bg-cream-50/4 p-4 text-sm ring-1 ring-cream-50/6">
          {#each [
            [t('book.year'), book.year],
            [t('book.publisher'), book.publisher],
            [t('book.language'), book.language ? languageName(book.language) : null],
            [t('ebook.fileFormat'), fmt],
          ].filter(([, v]) => v) as [k, v] (k)}
            <div class="min-w-0">
              <dt class="text-meta text-cream-500">{k}</dt>
              <dd class="truncate text-cream-100">{v}</dd>
            </div>
          {/each}
        </dl>
      </section>
    {/if}
  </div>
  {#if series}
    <Shelf title={t('series.title', { name: series.name })} subtitle={t('series.subtitle', { n: series.books.length })} href="/discover?series={encodeURIComponent(series.name)}&sort=series">
      {#each series.books as b, i (b.id)}
        <BookCard id={b.id} title={b.title} author={null} duration={b.duration} danishTitle={b.danishTitle} index={i} badge={seriesBadge(b.seriesSeq)} rating={b.rating} current={b.id === id || (!!b.workKey && b.workKey === book?.workKey)} />
      {/each}
    </Shelf>
  {/if}
  {#if more.length}
    <Shelf title={t('book.moreBy', { name: book?.author?.split(',')[0] ?? '' })}>
      {#each more as b, i (b.id)}
        <BookCard id={b.id} title={b.title} author={b.author} duration={b.duration} danishTitle={b.danishTitle} index={i} rating={b.rating} versions={b.versions} formats={b.formats} />
      {/each}
    </Shelf>
  {/if}
</main>
