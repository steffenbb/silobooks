<script lang="ts">
  import { fadeMore } from '../lib/swipe.ts';
  import { onMount, untrack } from 'svelte';
  import BookCard from '../components/BookCard.svelte';
  import FollowButton from '../components/FollowButton.svelte';
  import { seriesBadge } from '../lib/versions.ts';
  import { api, cached } from '../lib/api.ts';
  import { router, back, link } from '../lib/router.svelte.ts';
  import { t, i18n, genreName, type Key } from '../lib/i18n.svelte.ts';
  import { haptic, buzz } from '../lib/haptics.ts';
  import { onVisible } from '../lib/infinite.ts';
  import { progress, loadProgress } from '../lib/progress.svelte.ts';
  import type { BookCard as Card } from '../lib/types.ts';
  import { ChevronLeft, ArrowDownUp, Flag, X, Sparkles, BookOpen, Headphones, Clock, CalendarRange, Mic, Clapperboard } from '@lucide/svelte';

  type Sort = 'popular' | 'added' | 'title' | 'author' | 'year' | 'duration' | 'series';
  const BASE_SORTS: Sort[] = ['popular', 'added', 'title', 'author', 'year', 'duration'];
  const PAGE = 48;

  const q = router.route.query;
  let genre = $state(q.get('genre') ?? '');
  let author = $state(q.get('author') ?? '');
  let series = $state(q.get('series') ?? '');
  let narrator = $state(q.get('narrator') ?? '');
  // Moods in TrackHyggeren's tag keys: a ?tags= link means the same mood in both apps.
  let tags = $state<string[]>((q.get('tags') ?? '').split(',').filter(Boolean).slice(0, 4));
  let moods = $state<Record<string, { da: string; en: string }>>({});
  const moodLabel = (k: string) => moods[k]?.[i18n.locale === 'en' ? 'en' : 'da'] ?? k;
  let sort = $state<Sort>((q.get('sort') as Sort) || (series ? 'series' : 'popular'));
  const SORTS = $derived<Sort[]>(series ? ['series', ...BASE_SORTS] : BASE_SORTS);
  let danish = $state(q.get('danish') === '1');
  let known = $state(q.get('known') === '1');
  type Format = '' | 'audio' | 'ebook';
  let format = $state<Format>((q.get('format') as Format) || '');
  let nextOffset = 0;

  let genres = $state<{ name: string; count: number }[]>([]);
  let items = $state<Card[]>([]);
  let loading = $state(false);
  let done = $state(false);
  let error = $state(false);
  let gen = 0;

  onMount(() => {
    if (tags.length) cached('moods', 86400_000, () => api.get<{ moods: typeof moods }>('/api/moods').then((r) => r?.moods ?? {})).then((m) => (moods = m)).catch(() => {});
  });

  onMount(() => {
    loadProgress();
    cached('genres', 3600_000, () => api.get<{ genres: { name: string; count: number }[] }>('/api/catalog/genres').then((r) => r.genres))
      .then((g) => (genres = g.slice(0, 40)))
      .catch(() => {});
  });

  function params(offset: number) {
    const p = new URLSearchParams({ sort, limit: String(PAGE), offset: String(offset) });
    if (genre) p.set('genre', genre);
    if (author) p.set('author', author);
    if (series) p.set('series', series);
    if (narrator) p.set('narrator', narrator);
    if (tags.length) p.set('tags', tags.join(','));
    if (danish) p.set('danish', '1');
    if (known) p.set('known', '1');
    if (format) p.set('format', format);
    return p;
  }

  async function more() {
    if (loading || done) return;
    loading = true;
    const my = gen;
    try {
      const r = await api.get<{ results: Card[]; next: number | null }>(`/api/catalog/browse?${params(nextOffset)}`);
      if (my !== gen) return;
      // A work can straddle two pages; show it once.
      const seen = new Set(items.map((b) => b.workKey ?? b.id));
      items = [...items, ...r.results.filter((b) => !seen.has(b.workKey ?? b.id))];
      nextOffset = r.next ?? nextOffset;
      done = r.next == null;
      error = false;
    } catch {
      if (my === gen) error = true;
    } finally {
      if (my === gen) loading = false;
    }
  }

  // Reset the list whenever a filter changes, and reflect filters in the URL.
  $effect(() => {
    const p = params(0);
    p.delete('limit');
    p.delete('offset');
    if (p.get('sort') === (series ? 'series' : 'popular')) p.delete('sort');
    const qs = p.toString();
    history.replaceState(history.state, '', `/discover${qs ? `?${qs}` : ''}`);
    untrack(() => {
      gen++;
      items = [];
      nextOffset = 0;
      done = false;
      loading = false;
      error = false;
      void more();
    });
  });

  function pickGenre(g: string) {
    buzz('selection');
    genre = genre === g ? '' : g;
  }
  // An author or narrator who is also a TMDB person (actor, writer): their page on TrackHyggeren.
  let tmdbPerson = $state<{ name: string; url: string | null } | null>(null);
  $effect(() => {
    const w = who;
    tmdbPerson = null;
    if (!w || w.kind === 'series') return;
    cached(`plink.${w.name}`, 86400_000, () => api.get<{ person: { name: string; url: string | null } | null }>(`/api/people/link?name=${encodeURIComponent(w.name)}`))
      .then((r) => (tmdbPerson = r.person))
      .catch(() => {});
  });
  type Person = { works: number; audiobooks: number; ebooks: number; hours: number; genres: string[]; narrators: string[]; years: [number, number] | null };
  let person = $state<Person | null>(null);
  $effect(() => {
    const w = who;
    person = null;
    if (!w) return;
    cached(`person.${w.kind}.${w.name}`, 600_000, () => api.get<Person>(`/api/people?kind=${w.kind}&name=${encodeURIComponent(w.name)}`))
      .then((p) => (person = p))
      .catch(() => {});
  });
  const heading = $derived(author || series || narrator || (genre && genreName(genre)) || (tags.length ? tags.map(moodLabel).join(' · ') : '') || t('discover.title'));
  const who = $derived<{ kind: 'author' | 'series' | 'narrator'; name: string } | null>(
    author ? { kind: 'author', name: author } : series ? { kind: 'series', name: series } : narrator ? { kind: 'narrator', name: narrator } : null,
  );
</script>

<main class="pb-nav relative z-10">
  <header class="pt-safe sticky top-0 z-20 bg-gradient-to-b from-ink-950 via-ink-950/92 to-ink-950/0 pb-3 backdrop-blur-[2px]">
    <div class="flex items-center gap-2 px-4 pt-3">
      {#if who}
        <button {@attach haptic()} class="glass -ml-1 grid h-10 w-10 shrink-0 place-items-center rounded-full" onclick={() => back('/discover')} aria-label={t('common.back')}>
          <ChevronLeft size={22} />
        </button>
      {/if}
      <div class="min-w-0 flex-1">
        {#if who}<p class="text-2xs font-semibold tracking-[0.14em] text-ember-300 uppercase">{t(`follow.kind.${who.kind}`)}</p>{/if}
        <h1 class="truncate font-display leading-tight font-semibold tracking-tight {who ? 'text-[1.6rem]' : 'text-[2rem]'}">{heading}</h1>
      </div>
      {#if who}<FollowButton kind={who.kind} name={who.name} />{/if}
    </div>

    <!-- the choices wrap so none hide off-screen; the genres get a row of their own that fades out where it scrolls on -->
    <div class="mt-3 flex flex-wrap gap-2 px-4">
      {#each tags as k (k)}
        <button {@attach haptic()} class="flex shrink-0 items-center gap-1.5 rounded-full ember-gradient py-2 pr-3 pl-3.5 text-small font-semibold text-ink-950" onclick={() => (tags = tags.filter((x) => x !== k))} aria-label="{t('together.mood')}: {moodLabel(k)} ×">{moodLabel(k)}<X size={14} /></button>
      {/each}
      <label class="glass relative flex shrink-0 items-center gap-1.5 rounded-full py-2 pr-3.5 pl-3 text-small font-semibold">
        <ArrowDownUp size={14} class="text-ember-300" />
        {t(`discover.sort.${sort}` as Key)}
        <select class="absolute inset-0 opacity-0" bind:value={sort} aria-label={t('discover.sort')}>
          {#each SORTS as s (s)}<option value={s}>{t(`discover.sort.${s}` as Key)}</option>{/each}
        </select>
      </label>
      <div class="glass flex shrink-0 rounded-full p-0.5" role="radiogroup" aria-label={t('discover.format.all')}>
        {#each [['', t('discover.format.all'), null], ['audio', t('discover.format.audio'), Headphones], ['ebook', t('discover.format.ebook'), BookOpen]] as const as [f, label, Icon] (f)}
          <button
            {@attach haptic('selection')}
            role="radio"
            aria-checked={format === f}
            class="flex items-center gap-1.5 rounded-full px-3 py-1.5 text-small font-semibold transition-colors {format === f ? 'bg-cream-50 text-ink-950' : 'text-cream-300'}"
            onclick={() => (format = f)}
            aria-label={label}
            title={label}
          >{#if Icon}<Icon size={15} />{:else}{label}{/if}</button>
        {/each}
      </div>
      <button
        {@attach haptic('selection')}
        class="flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-2 text-small font-semibold transition-colors {danish ? 'ember-gradient text-ink-950' : 'glass'}"
        onclick={() => (danish = !danish)}
      >
        <Flag size={14} />{t('discover.danishOnly')}
      </button>
      <button
        {@attach haptic('selection')}
        class="flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-2 text-small font-semibold transition-colors {known ? 'ember-gradient text-ink-950' : 'glass'}"
        onclick={() => (known = !known)}
        aria-pressed={known}
      >
        <Sparkles size={14} />{t('discover.knownOnly')}
      </button>
    </div>
    <div {@attach fadeMore} class="no-scrollbar mt-2 flex gap-2 overflow-x-auto px-4 lg:flex-wrap lg:overflow-visible">
      {#if genre && !genres.some((g) => g.name === genre)}
        <button class="ember-gradient flex shrink-0 items-center gap-1 rounded-full px-3.5 py-2 text-small font-semibold text-ink-950" onclick={() => (genre = '')}>{genreName(genre)}<X size={14} /></button>
      {/if}
      {#each genres as g (g.name)}
        <button
          class="shrink-0 rounded-full px-3.5 py-2 text-small font-medium whitespace-nowrap transition-all {genre === g.name ? 'ember-gradient font-semibold text-ink-950' : 'bg-cream-50/6 text-cream-200 active:bg-cream-50/12'}"
          onclick={() => pickGenre(g.name)}
        >
          {genreName(g.name)}
        </button>
      {/each}
    </div>
  </header>

  {#if who && person && person.works > 0}
    <section class="rise mx-5 mb-5 rounded-3xl bg-cream-50/4 p-4 ring-1 ring-cream-50/6">
      <p class="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-small text-cream-300">
        <span class="font-semibold text-cream-50">{t('person.titles', { n: person.works })}</span>
        {#if person.hours}<span class="flex items-center gap-1.5"><Clock size={13} class="text-ember-300" />{t('person.hours', { n: person.hours })}</span>{/if}
        {#if person.ebooks}<span class="flex items-center gap-1.5"><BookOpen size={13} class="text-ember-300" />{t('person.ebooks', { n: person.ebooks })}</span>{/if}
        {#if person.years && person.years[0] !== person.years[1]}<span class="flex items-center gap-1.5"><CalendarRange size={13} class="text-ember-300" />{person.years[0]}–{person.years[1]}</span>{/if}
      </p>
      {#if person.genres.length}
        <div class="mt-3 flex flex-wrap gap-1.5">
          {#each person.genres as g (g)}
            <button class="rounded-full px-3 py-1.5 text-meta transition-colors {genre === g ? 'ember-gradient font-semibold text-ink-950' : 'bg-cream-50/8 text-cream-200'}" onclick={() => pickGenre(g)}>{genreName(g)}</button>
          {/each}
        </div>
      {/if}
      {#if tmdbPerson?.url}
        <a href={tmdbPerson.url} target="_blank" rel="noopener" class="mt-3 inline-flex items-center gap-1.5 text-small font-semibold text-ember-300"><Clapperboard size={13} />{t('together.personLink', { name: tmdbPerson.name })}</a>
      {/if}
      {#if who.kind !== 'narrator' && person.narrators.length}
        <p class="mt-3 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-small text-cream-400">
          <Mic size={13} class="text-ember-300" />{t('person.readBy')}
          {#each person.narrators as n, i (n)}<a href="/discover?narrator={encodeURIComponent(n)}" {@attach link} class="font-semibold text-cream-100 underline-offset-2 active:underline">{n}</a>{#if i < person.narrators.length - 1}<span>·</span>{/if}{/each}
        </p>
      {/if}
    </section>
  {/if}

  <div class="grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-x-4 gap-y-6 px-5 pt-2">
    {#each items as b, i (b.id)}
      {@const p = progress.map[b.id]}
      <BookCard id={b.id} title={b.title} author={b.author} duration={b.duration} danishTitle={b.danishTitle} width="w-full" index={i % PAGE} progress={p?.progress} finished={p?.isFinished} versions={b.versions} formats={b.formats} rating={b.rating} badge={series ? seriesBadge(b.seriesSeq) : ''} />
    {/each}
    {#if loading}
      {#each Array(items.length ? 4 : 10) as _, i (i)}
        <div>
          <div class="shimmer aspect-square w-full rounded-2xl"></div>
          <div class="shimmer mt-3 h-3.5 w-4/5 rounded"></div>
          <div class="shimmer mt-2 h-3 w-1/2 rounded"></div>
        </div>
      {/each}
    {/if}
  </div>

  {#if error}
    <div class="py-10 text-center">
      <p class="text-cream-300">{t('common.error')}</p>
      <button class="glass mt-3 rounded-full px-5 py-2.5 text-sm font-semibold" onclick={() => { error = false; more(); }}>{t('common.retry')}</button>
    </div>
  {:else if !loading && done && !items.length}
    <p class="px-8 py-16 text-center text-cream-400">{t('search.empty', { q: heading })}</p>
  {/if}
  {#if !done && !error && items.length}<div {@attach onVisible(more)} class="h-4"></div>{/if}
</main>
