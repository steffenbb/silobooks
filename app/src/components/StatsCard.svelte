<script lang="ts">
  import { onMount } from 'svelte';
  import { loadDays, streakOf, dayOf, type DayStats } from '../lib/activity.svelte.ts';
  import { settings } from '../lib/settings.svelte.ts';
  import { t, i18n, formatDuration } from '../lib/i18n.svelte.ts';
  import { link } from '../lib/router.svelte.ts';
  import { peek } from '../lib/api.ts';
  import { buzz } from '../lib/haptics.ts';
  import { Flame, ChevronRight, Headphones, BookOpen } from '@lucide/svelte';

  /** Today's listening and reading against your goal, your streak, and the week. */
  let days = $state<Record<string, DayStats> | null>(peek('stats.days') ?? null);
  onMount(() => {
    loadDays().then((d) => (days = d)).catch(() => {});
  });

  const today = $derived(days?.[dayOf()] ?? { listen: 0, read: 0, free: 0, total: 0 });
  const goal = $derived(settings.dailyGoal * 60);
  const done = $derived(goal ? Math.min(1, today.total / goal) : 0);
  const streak = $derived(days ? streakOf(days, settings.dailyGoal) : 0);
  const week = $derived.by(() => {
    const out: { label: string; listen: number; read: number; today: boolean }[] = [];
    const fmt = new Intl.DateTimeFormat(i18n.locale, { weekday: 'narrow' });
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const s = days?.[dayOf(d)];
      out.push({ label: fmt.format(d), listen: (s?.listen ?? 0) + (s?.free ?? 0), read: s?.read ?? 0, today: i === 0 });
    }
    return out;
  });
  const max = $derived(Math.max(goal, 60, ...week.map((d) => d.listen + d.read)));
  // Nothing yet and no goal: the empty week says nothing, so offer a goal instead.
  const quiet = $derived(!goal && week.every((d) => !d.listen && !d.read));
  function setGoal(min: number) {
    buzz('success');
    settings.dailyGoal = min;
  }
  const R = 26;
  const C = 2 * Math.PI * R;
</script>

<section class="glass mx-5 mt-4 rounded-3xl p-4">
  <div class="flex items-center gap-4">
    {#if goal}
      <div class="relative grid h-16 w-16 shrink-0 place-items-center" role="img" aria-label={t('stats.goalLabel', { pct: Math.round(done * 100) })}>
        <svg viewBox="0 0 64 64" class="absolute inset-0 -rotate-90">
          <circle cx="32" cy="32" r={R} fill="none" stroke="rgb(255 240 220 / 0.1)" stroke-width="6" />
          <circle cx="32" cy="32" r={R} fill="none" stroke="url(#goalg)" stroke-width="6" stroke-linecap="round" stroke-dasharray={C} stroke-dashoffset={C * (1 - done)} style="transition: stroke-dashoffset 0.9s var(--ease-out-soft)" />
          <defs><linearGradient id="goalg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffd28a" /><stop offset="1" stop-color="#e0761c" /></linearGradient></defs>
        </svg>
        <span class="text-small font-bold tabular-nums">{Math.round(done * 100)}%</span>
      </div>
    {/if}
    <div class="min-w-0 flex-1">
      <p class="text-2xs font-semibold tracking-[0.14em] text-ember-300 uppercase">{t('stats.today')}</p>
      {#if today.total > 0}
        <p class="mt-0.5 font-display text-2xl font-semibold">{formatDuration(today.total)}{#if goal}<span class="text-body font-normal text-cream-400"> / {settings.dailyGoal} min</span>{/if}</p>
        <p class="flex items-center gap-2.5 text-meta text-cream-400">
          <span class="flex items-center gap-1"><Headphones size={12} />{formatDuration(today.listen + today.free) || '0 min'}</span>
          <span class="flex items-center gap-1"><BookOpen size={12} />{formatDuration(today.read) || '0 min'}</span>
        </p>
      {:else}
        <!-- Nothing yet today: one line, not "0 min" three times. -->
        <p class="mt-1 font-display text-lg font-semibold">{t('stats.nothingYet')}{#if goal}<span class="text-body font-normal text-cream-400"> · {t('stats.goalMin', { n: settings.dailyGoal })}</span>{/if}</p>
      {/if}
    </div>
    {#if streak > 0}
      <div class="flex shrink-0 flex-col items-center rounded-2xl bg-ember-400/12 px-3 py-2 text-ember-200" title={t('stats.streak', { n: streak })}>
        <Flame size={18} class="text-ember-300" fill="currentColor" />
        <span class="mt-0.5 text-label font-bold tabular-nums">{streak}</span>
        <span class="text-2xs text-cream-400">{streak === 1 ? t('stats.day') : t('stats.days')}</span>
      </div>
    {/if}
  </div>

  {#if quiet}
    <p class="mt-3 text-small text-cream-300">{t('stats.setGoal')}</p>
    <div class="mt-2.5 flex items-center gap-2">
      {#each [15, 30, 45, 60] as m (m)}
        <button class="rounded-full bg-cream-50/8 px-3 py-1.5 text-small font-semibold whitespace-nowrap text-cream-100 tabular-nums active:scale-95 active:bg-cream-50/14" onclick={() => setGoal(m)} aria-label="{m} min">{m}</button>
      {/each}
      <a href="/year" {@attach link} class="ml-auto flex shrink-0 items-center gap-0.5 rounded-full bg-cream-50/8 py-1.5 pr-2 pl-3 text-small font-semibold text-cream-100 active:bg-cream-50/14">
        {new Date().getFullYear()}<ChevronRight size={15} />
      </a>
    </div>
  {:else}
  <div class="mt-4 flex items-end justify-between gap-2" aria-label={t('library.days')}>
    {#each week as d, i (i)}
      {@const h = 52}
      <div class="flex flex-1 flex-col items-center gap-1">
        <div class="relative flex w-3.5 flex-col justify-end overflow-hidden rounded-full bg-cream-50/8" style="height: {h}px">
          {#if goal}<span class="absolute inset-x-0 border-t border-dashed border-cream-50/25" style="bottom: {(goal / max) * h}px"></span>{/if}
          <span class="w-full bg-plum-400/80" style="height: {(d.read / max) * h}px; transition: height .6s var(--ease-spring) {i * 40}ms"></span>
          <span class="w-full {d.today ? 'ember-gradient' : 'bg-ember-400/60'}" style="height: {(d.listen / max) * h}px; transition: height .6s var(--ease-spring) {i * 40}ms"></span>
        </div>
        <span class="text-2xs uppercase {d.today ? 'font-bold text-cream-100' : 'text-cream-500'}">{d.label}</span>
      </div>
    {/each}
    <a href="/year" {@attach link} class="ml-2 flex shrink-0 items-center gap-0.5 self-center rounded-full bg-cream-50/8 py-2 pr-2 pl-3 text-small font-semibold text-cream-100 active:bg-cream-50/14">
      {t('year.link', { year: new Date().getFullYear() })}<ChevronRight size={15} />
    </a>
  </div>
  {/if}
</section>
