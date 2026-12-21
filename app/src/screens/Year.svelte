<script lang="ts">
  import { onMount } from 'svelte';
  import Cover from '../components/Cover.svelte';
  import { api, loadMe } from '../lib/api.ts';
  import { loadDays, longestStreak, type DayStats } from '../lib/activity.svelte.ts';
  import { back, link, router } from '../lib/router.svelte.ts';
  import { t, i18n, genreName } from '../lib/i18n.svelte.ts';
  import { haptic, buzz } from '../lib/haptics.ts';
  import { share } from '../lib/share.ts';
  import type { BookCard as Card } from '../lib/types.ts';
  import { ChevronLeft, ChevronRight, Headphones, BookOpen, Flame, BookCheck, CalendarDays, Share2 } from '@lucide/svelte';

  /** Your year in books: time, finished books, favourite authors and genres, longest streak. */
  const now = new Date().getFullYear();
  let year = $state(Number(router.route.query.get('y')) || now);
  let days = $state<Record<string, DayStats>>({});
  let finished = $state<{ card: Card; at: number }[]>([]);
  let loading = $state(true);

  onMount(async () => {
    const [d, me, eb] = await Promise.all([
      loadDays().catch(() => ({})),
      loadMe().catch(() => ({ mediaProgress: [] })),
      api.get<{ items: { book: Card; updatedAt: number }[] }>('/api/ebooks/finished').catch(() => ({ items: [] })),
    ]);
    days = d;
    const audio = me.mediaProgress.filter((p) => p.isFinished).map((p) => ({ id: p.libraryItemId, at: p.finishedAt ?? p.lastUpdate }));
    const cards = audio.length
      ? await api.post<{ cards: Record<string, Card> }>('/api/books/cards', { ids: audio.map((a) => a.id) }).then((r) => r.cards).catch(() => ({}) as Record<string, Card>)
      : {};
    finished = [
      ...audio.filter((a) => cards[a.id]).map((a) => ({ card: cards[a.id]!, at: a.at })),
      ...eb.items.map((e) => ({ card: e.book, at: e.updatedAt })),
    ].sort((a, b) => b.at - a.at);
    loading = false;
  });

  const inYear = (d: string) => d.startsWith(`${year}-`);
  const totals = $derived.by(() => {
    let listen = 0;
    let read = 0;
    let active = 0;
    const months = Array.from({ length: 12 }, () => ({ listen: 0, read: 0 }));
    for (const [d, v] of Object.entries(days)) {
      if (!inYear(d)) continue;
      listen += v.listen + v.free;
      read += v.read;
      if (v.total >= 60) active++;
      const m = months[Number(d.slice(5, 7)) - 1]!;
      m.listen += v.listen + v.free;
      m.read += v.read;
    }
    return { listen, read, active, months };
  });
  const books = $derived(finished.filter((f) => new Date(f.at).getFullYear() === year));
  const top = (key: (c: Card) => string[]) => {
    const n = new Map<string, number>();
    for (const b of books) for (const k of key(b.card)) n.set(k, (n.get(k) ?? 0) + 1);
    return [...n.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  };
  const authors = $derived(top((c) => (c.author ? [c.author.split(',')[0]!.trim()] : [])));
  const genres = $derived(top((c) => c.genres ?? []));
  const streak = $derived(longestStreak(days, year));
  const monthMax = $derived(Math.max(3600, ...totals.months.map((m) => m.listen + m.read)));
  const busiest = $derived(totals.months.reduce((best, m, i) => (m.listen + m.read > totals.months[best]!.listen + totals.months[best]!.read ? i : best), 0));
  const monthName = (i: number, style: 'narrow' | 'long' = 'narrow') => new Date(year, i, 1).toLocaleDateString(i18n.locale === 'da' ? 'da-DK' : 'en-GB', { month: style });
  const hours = (s: number) => (s / 3600).toLocaleString(i18n.locale === 'da' ? 'da-DK' : 'en-GB', { maximumFractionDigits: s < 36000 ? 1 : 0 });

  function shareYear() {
    share({
      title: t('year.title', { year }),
      text: t('year.shareText', { year, listen: hours(totals.listen), read: hours(totals.read), books: books.length }),
    });
  }
  const initials = (name: string) =>
    name
      .split(/[\s.]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0]!.toUpperCase())
      .join('');
  function go(y: number) {
    buzz('selection');
    year = y;
    history.replaceState(history.state, '', `/year?y=${y}`);
  }
</script>

<main class="pb-nav relative z-10" style="--content-max: 72rem">
  <header class="pt-safe flex items-center gap-2 px-4">
    <button {@attach haptic()} class="glass mt-3 grid h-10 w-10 place-items-center rounded-full" onclick={() => back('/library')} aria-label={t('common.back')}><ChevronLeft size={22} /></button>
    <div class="mt-3 ml-auto flex items-center gap-1">
      <button class="grid h-10 w-10 place-items-center rounded-full text-cream-300 active:bg-cream-50/8" onclick={() => go(year - 1)} aria-label={String(year - 1)}><ChevronLeft size={20} /></button>
      <span class="text-label font-semibold tabular-nums">{year}</span>
      <button class="grid h-10 w-10 place-items-center rounded-full text-cream-300 active:bg-cream-50/8 disabled:opacity-25" disabled={year >= now} onclick={() => go(year + 1)} aria-label={String(year + 1)}><ChevronRight size={20} /></button>
    </div>
  </header>

  <section class="rise px-6 pt-6">
    <p class="text-2xs font-semibold tracking-[0.16em] text-ember-300 uppercase">{t('year.kicker')}</p>
    <h1 class="mt-1 font-display text-[2.6rem] leading-none font-semibold tracking-tight">{t('year.title', { year })}</h1>
  </section>

  <div class="mt-6 grid grid-cols-2 gap-3 px-5 lg:grid-cols-4">
    {#each [
      { icon: Headphones, value: hours(totals.listen), unit: t('year.hours'), label: t('year.listened') },
      { icon: BookOpen, value: hours(totals.read), unit: t('year.hours'), label: t('year.read') },
      { icon: BookCheck, value: String(books.length), unit: '', label: t('year.finished') },
      { icon: Flame, value: String(streak), unit: streak === 1 ? t('stats.day') : t('stats.days'), label: t('year.streak') },
    ] as s, i (s.label)}
      {@const Icon = s.icon}
      <div class="rise glass rounded-3xl p-4" style="animation-delay: {80 + i * 50}ms">
        <Icon size={18} class="text-ember-300" />
        <p class="mt-2 font-display text-[2rem] leading-none font-semibold tabular-nums">{loading ? '–' : s.value}<span class="ml-1 text-small font-normal text-cream-400">{s.unit}</span></p>
        <p class="mt-1 text-small text-cream-400">{s.label}</p>
      </div>
    {/each}
  </div>

  <section class="glass mx-5 mt-3 rounded-3xl p-4">
    <div class="flex items-baseline justify-between">
      <h2 class="font-display text-lg font-semibold">{t('year.months')}</h2>
      {#if totals.listen + totals.read > 0}<p class="text-small text-cream-400">{t('year.busiest', { month: monthName(busiest, 'long') })}</p>{/if}
    </div>
    <div class="mt-4 flex h-28 items-end justify-between gap-1.5">
      {#each totals.months as m, i (i)}
        <div class="flex flex-1 flex-col items-center gap-1">
          <div class="flex w-full max-w-5 flex-col justify-end overflow-hidden rounded-md bg-cream-50/6" style="height: 96px">
            <span class="w-full bg-plum-400/80" style="height: {(m.read / monthMax) * 96}px"></span>
            <span class="w-full {i === busiest && m.listen + m.read > 0 ? 'ember-gradient' : 'bg-ember-400/60'}" style="height: {(m.listen / monthMax) * 96}px"></span>
          </div>
          <span class="text-2xs text-cream-500 uppercase">{monthName(i)}</span>
        </div>
      {/each}
    </div>
    <p class="mt-3 flex items-center gap-4 text-meta text-cream-400">
      <span class="flex items-center gap-1.5"><span class="h-2 w-2 rounded-full bg-ember-400"></span>{t('year.listened')}</span>
      <span class="flex items-center gap-1.5"><span class="h-2 w-2 rounded-full bg-plum-400"></span>{t('year.read')}</span>
      <span class="ml-auto flex items-center gap-1.5"><CalendarDays size={13} />{totals.active === 1 ? t('year.activeDay') : t('year.activeDays', { n: totals.active })}</span>
    </p>
  </section>

  <!-- side by side where there is room -->
  <div class="lg:grid lg:grid-cols-2 lg:items-start">
  {#if authors.length}
    <section class="mx-5 mt-6">
      <h2 class="font-display text-xl font-semibold">{t('year.authors')}</h2>
      <ol class="mt-2 overflow-hidden rounded-2xl bg-cream-50/4 ring-1 ring-cream-50/6">
        {#each authors as [name, n], i (name)}
          <li class="border-b border-cream-50/5 last:border-0">
            <a href="/discover?author={encodeURIComponent(name)}" {@attach link} class="flex items-center gap-3 px-3 py-2.5 active:bg-cream-50/6">
              <span class="w-5 text-center font-display text-lg font-semibold text-ember-300">{i + 1}</span>
              <span class="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-cream-50/8 text-small font-semibold text-cream-200" aria-hidden="true">{initials(name)}</span>
              <span class="min-w-0 flex-1 truncate font-semibold">{name}</span>
              <span class="text-small text-cream-400">{n === 1 ? t('year.book1') : t('year.booksN', { n })}</span>
            </a>
          </li>
        {/each}
      </ol>
    </section>
  {/if}

  {#if genres.length}
    <section class="mx-5 mt-6">
      <h2 class="font-display text-xl font-semibold">{t('year.genres')}</h2>
      <div class="mt-2 flex flex-wrap gap-2">
        {#each genres as [g, n] (g)}
          <a href="/discover?genre={encodeURIComponent(g)}" {@attach link} class="rounded-full bg-cream-50/6 px-3.5 py-2 text-small text-cream-100 ring-1 ring-cream-50/8">{genreName(g)} <span class="text-cream-500">{n}</span></a>
        {/each}
      </div>
    </section>
  {/if}
  </div>

  <section class="mt-6">
    <h2 class="mx-5 font-display text-xl font-semibold">{t('year.books', { n: books.length })}</h2>
    {#if books.length}
      <div class="mt-3 grid grid-cols-[repeat(auto-fill,minmax(5.5rem,1fr))] gap-3 px-5">
        {#each books as b, i (b.card.id)}
          <a href="/book/{encodeURIComponent(b.card.id)}" {@attach link} class="rise block" style="animation-delay: {Math.min(i, 20) * 25}ms" title={b.card.title}>
            <Cover id={b.card.id} title={b.card.title} size={160} class="aspect-square w-full" rounded="rounded-xl" />
          </a>
        {/each}
      </div>
    {:else if !loading}
      <p class="mx-5 mt-2 text-sm text-cream-400">{t('year.none')}</p>
    {/if}
  </section>

  <div class="mx-5 mt-8">
    <button {@attach haptic('medium')} class="glass flex w-full items-center justify-center gap-2 rounded-2xl py-3.5 font-semibold active:scale-[0.98]" onclick={shareYear}>
      <Share2 size={18} class="text-ember-300" />{t('year.share')}
    </button>
  </div>
</main>
