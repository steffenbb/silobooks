<script lang="ts">
  import { onMount } from 'svelte';
  import { loadDays, streakOf, dayOf, type DayStats } from '../lib/activity.svelte.ts';
  import { progress } from '../lib/progress.svelte.ts';
  import { settings } from '../lib/settings.svelte.ts';
  import { t, i18n, formatDuration } from '../lib/i18n.svelte.ts';
  import { link } from '../lib/router.svelte.ts';
  import { haptic } from '../lib/haptics.ts';
  import { CalendarCheck, Flame, BookCheck, X } from '@lucide/svelte';

  /**
   * Your week in one card, on Sundays (this week so far) and Mondays (last week).
   * Shown once a week: closing it hides it until next Sunday.
   */
  const KEY = 'bh.weekSeen';
  const now = new Date();
  const dow = now.getDay(); // 0 = Sunday
  const show = dow === 0 || dow === 1;
  // The Monday the week starts on.
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (dow === 0 ? 6 : 7));
  const end = new Date(start);
  end.setDate(end.getDate() + 7);
  const week = dayOf(start);

  let dismissed = $state(localStorage.getItem(KEY) === week);
  let days = $state<Record<string, DayStats> | null>(null);
  onMount(() => {
    if (show && !dismissed) loadDays().then((d) => (days = d)).catch(() => {});
  });

  const stats = $derived.by(() => {
    if (!days) return null;
    let total = 0;
    let best = { day: '', sec: 0 };
    let active = 0;
    for (let d = new Date(start); d < end && d <= now; d.setDate(d.getDate() + 1)) {
      const sec = days[dayOf(d)]?.total ?? 0;
      total += sec;
      if (sec >= 60) active++;
      if (sec > best.sec) best = { day: new Intl.DateTimeFormat(i18n.locale, { weekday: 'long' }).format(d), sec };
    }
    const finished = Object.values(progress.map).filter((p) => p.isFinished && (p.finishedAt ?? 0) >= +start && (p.finishedAt ?? 0) < +end).length;
    return { total, best, active, finished, streak: streakOf(days, settings.dailyGoal) };
  });

  function close() {
    localStorage.setItem(KEY, week);
    dismissed = true;
  }
</script>

{#if show && !dismissed && stats && stats.total >= 300}
  <section class="rise glass mx-5 mt-4 rounded-3xl p-4">
    <div class="flex items-center justify-between gap-2">
      <p class="flex items-center gap-1.5 text-2xs font-semibold tracking-[0.14em] text-ember-300 uppercase">
        <CalendarCheck size={13} />{dow === 0 ? t('week.soFar') : t('week.last')}
      </p>
      <button {@attach haptic()} class="-my-2 -mr-2 grid h-9 w-9 place-items-center rounded-full text-cream-400 transition active:bg-cream-50/10" onclick={close} aria-label={t('common.close')}><X size={17} /></button>
    </div>
    <p class="mt-1 font-display text-2xl font-semibold">{formatDuration(stats.total)}</p>
    <p class="text-meta text-cream-400">{t('week.active', { n: stats.active })}{#if stats.best.sec >= 600} · {t('week.best', { day: stats.best.day })}{/if}</p>
    {#if stats.finished || stats.streak > 1}
      <div class="mt-3 flex flex-wrap gap-2">
        {#if stats.finished}
          <span class="flex items-center gap-1.5 rounded-full bg-cream-50/8 px-3 py-1.5 text-small text-cream-100"><BookCheck size={14} class="text-ember-300" />{stats.finished === 1 ? t('week.finishedOne') : t('week.finished', { n: stats.finished })}</span>
        {/if}
        {#if stats.streak > 1}
          <span class="flex items-center gap-1.5 rounded-full bg-ember-400/12 px-3 py-1.5 text-small text-ember-200"><Flame size={14} fill="currentColor" />{t('stats.streak', { n: stats.streak })}</span>
        {/if}
      </div>
    {/if}
    <a href="/year" {@attach link} class="mt-3 inline-block text-small font-semibold text-ember-300">{t('week.more')}</a>
  </section>
{/if}
