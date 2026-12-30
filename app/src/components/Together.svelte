<script lang="ts">
  import { onMount } from 'svelte';
  import Sheet from './Sheet.svelte';
  import { api, cached, invalidate } from '../lib/api.ts';
  import { t, i18n } from '../lib/i18n.svelte.ts';
  import { link } from '../lib/router.svelte.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import { haptic, buzz } from '../lib/haptics.ts';
  import { Send, Star, Clapperboard, Check, Users, ExternalLink } from '@lucide/svelte';

  /**
   * The book with others: the films and series made from it, your score and your
   * friends' (from Lantern Track), and recommending it to a friend there.
   * Each part hides itself when there is nothing to show or Lantern Track is not reachable.
   */
  let { id, finished = false }: { id: string; finished?: boolean } = $props();

  type Adaptation = { tmdb_id: number; kind: string; title: string; year: number | null; poster: string | null; in_silo: number; url: string | null };
  type Friend = { id: number; name: string; avatar: string | null; has_book_app: boolean };
  const TRACKER = (import.meta.env.VITE_LANTERN_TRACK_URL ?? import.meta.env.VITE_SILOTRACK_URL ?? '').replace(/\/+$/, '');

  let screen = $state<Adaptation[]>([]);
  let mine = $state<number | null>(null);
  let friendsScores = $state<{ name: string; score: number }[]>([]);
  let connected = $state(false);

  // Moods, in Lantern Track's tag keys: a chip opens the same mood in Discover.
  let moods = $state<string[]>([]);
  let names = $state<Record<string, { da: string; en: string }>>({});
  onMount(() => {
    cached(`moods.${id}`, 3600_000, () => api.get<{ moods: string[] }>(`/api/books/${encodeURIComponent(id)}/moods`).then((r) => (Array.isArray(r?.moods) ? r.moods : [])))
      .then((m) => {
        moods = m;
        if (m.length) cached('moods', 86400_000, () => api.get<{ moods: typeof names }>('/api/moods').then((r) => r?.moods ?? {})).then((n) => (names = n)).catch(() => {});
      })
      .catch(() => {});
  });

  onMount(() => {
    cached(`adapt.${id}`, 3600_000, () => api.get<{ items: Adaptation[] }>(`/api/books/${encodeURIComponent(id)}/adaptations`))
      .then((r) => (screen = Array.isArray(r?.items) ? r.items : []))
      .catch(() => {});
    api
      .get<{ mine: number | null; friends: { name: string; score: number }[] }>(`/api/th/books/${encodeURIComponent(id)}/ratings`)
      .then((r) => {
        if (!r || !Array.isArray(r.friends)) return;
        mine = typeof r.mine === 'number' ? r.mine : null;
        friendsScores = r.friends;
        connected = true;
      })
      .catch(() => {});
  });

  // ---- your score: five stars, two points each (Lantern Track keeps 0–10)
  const stars = $derived(mine == null ? 0 : Math.round(mine / 2));
  async function rate(n: number) {
    const before = mine;
    const score = stars === n ? null : n * 2; // the same star again takes it away
    mine = score;
    buzz('selection');
    try {
      await api.post(`/api/books/${encodeURIComponent(id)}/rating`, { score });
      if (score != null) toast(t('together.rated', { n: String(score) }), 'check', 2200);
    } catch {
      mine = before;
      toast(t('common.error'), 'error');
    }
  }

  // ---- recommend
  let open = $state(false);
  let friends = $state<Friend[] | null>(null);
  let picked = $state<number[]>([]);
  let note = $state('');
  let sending = $state(false);
  let failed = $state(false);
  function openSheet() {
    open = true;
    failed = false;
    cached('th.friends', 300_000, () => api.get<{ friends: Friend[] }>('/api/th/friends'))
      .then((r) => (friends = Array.isArray(r?.friends) ? r.friends : []))
      .catch(() => {
        friends = [];
        failed = true;
      });
  }
  const toggle = (f: number) => (picked = picked.includes(f) ? picked.filter((x) => x !== f) : [...picked, f]);
  async function send() {
    if (!picked.length || sending) return;
    sending = true;
    try {
      const r = await api.post<{ sent: number; already: number }>(`/api/th/books/${encodeURIComponent(id)}/recommend`, { to: picked, note });
      buzz('success');
      toast(r.sent ? t('together.sent', { n: String(r.sent) }) : t('together.already'), 'check');
      open = false;
      picked = [];
      note = '';
      invalidate('th.recs');
    } catch {
      toast(t('common.error'), 'error');
    } finally {
      sending = false;
    }
  }
</script>

{#if moods.length && Object.keys(names).length}
  <div class="mt-6 flex flex-wrap items-center gap-1.5" aria-label={t('together.mood')}>
    {#each moods as k (k)}
      <a href="/discover?tags={k}&sort=popular" {@attach link} class="rounded-full bg-cream-50/8 px-3 py-1.5 text-meta text-cream-100 transition active:scale-95">{names[k]?.[i18n.locale === 'en' ? 'en' : 'da'] ?? k}</a>
    {/each}
  </div>
{/if}

{#if screen.length}
  <section class="mt-7">
    <h2 class="flex items-center gap-2 font-display text-xl font-semibold"><Clapperboard size={18} class="text-ember-300" />{t('together.onScreen')}</h2>
    <div class="mt-3 flex flex-col gap-2">
      {#each screen as a (a.kind + a.tmdb_id)}
        <a href={a.url ?? `${TRACKER}`} target="_blank" rel="noopener" class="glass flex items-center gap-3 rounded-2xl p-2.5 pr-4 transition active:scale-[0.99]">
          {#if a.poster}
            <img src={a.poster} alt="" loading="lazy" class="h-16 w-11 shrink-0 rounded-lg object-cover" />
          {:else}
            <span class="grid h-16 w-11 shrink-0 place-items-center rounded-lg bg-cream-50/8"><Clapperboard size={18} class="text-cream-400" /></span>
          {/if}
          <span class="min-w-0 flex-1">
            <span class="block truncate font-semibold text-cream-50">{a.title}</span>
            <span class="block text-meta text-cream-400">{[a.kind === 'tv' ? t('together.series') : t('together.movie'), a.year].filter(Boolean).join(' · ')}</span>
          </span>
          {#if a.in_silo}<span class="shrink-0 rounded-full bg-emerald-400/15 px-2.5 py-1 text-2xs font-semibold text-emerald-300">{t('together.inSilo')}</span>{/if}
          <ExternalLink size={15} class="shrink-0 text-cream-500" />
        </a>
      {/each}
    </div>
  </section>
{/if}

{#if connected}
  <section class="mt-7">
    {#if finished || mine != null}
      <h2 class="font-display text-xl font-semibold">{t('together.yourRating')}</h2>
      <div class="mt-2 flex items-center gap-1" role="radiogroup" aria-label={t('together.yourRating')}>
        {#each [1, 2, 3, 4, 5] as n (n)}
          <button
            class="grid h-11 w-11 place-items-center rounded-full transition active:scale-90"
            role="radio"
            aria-checked={stars === n}
            aria-label={t('together.stars', { n: String(n) })}
            onclick={() => rate(n)}
          >
            <Star size={26} class={n <= stars ? 'text-ember-300' : 'text-cream-500'} fill={n <= stars ? 'currentColor' : 'none'} />
          </button>
        {/each}
        {#if mine != null}<span class="ml-2 text-meta text-cream-400 tabular-nums">{mine}/10</span>{/if}
      </div>
    {/if}
    {#if friendsScores.length}
      <p class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-small text-cream-300">
        <Users size={14} class="text-cream-500" />
        {#each friendsScores.slice(0, 6) as f (f.name)}<span>{t('together.friendScore', { name: f.name, n: String(f.score) })}</span>{/each}
      </p>
    {/if}
    <button {@attach haptic()} class="glass mt-3 flex w-full items-center justify-center gap-2 rounded-2xl py-3 text-body font-semibold text-cream-50 transition-transform active:scale-[0.98]" onclick={openSheet}>
      <Send size={17} class="text-ember-300" />{t('together.recommend')}
    </button>
  </section>
{/if}

{#if open}
  <Sheet title={t('together.recommend')} onclose={() => (open = false)}>
    <div class="px-3 pb-4">
      {#if friends === null}
        <p class="py-6 text-center text-small text-cream-400">{t('common.loading')}</p>
      {:else if !friends.length}
        <p class="py-4 text-small text-cream-300">{failed ? t('together.noTracker') : t('together.noFriends')}</p>
        {#if TRACKER}<a href="{TRACKER}/friends" target="_blank" rel="noopener" class="inline-flex items-center gap-1.5 text-small font-semibold text-ember-300">{t('together.findFriends')}<ExternalLink size={13} /></a>{/if}
      {:else}
        <ul class="flex flex-col gap-1">
          {#each friends as f (f.id)}
            {@const on = picked.includes(f.id)}
            <li>
              <button class="flex w-full items-center gap-3 rounded-2xl px-2 py-2.5 text-left transition active:bg-cream-50/8 {on ? 'bg-cream-50/8' : ''}" aria-pressed={on} onclick={() => toggle(f.id)}>
                {#if f.avatar}<img src={f.avatar} alt="" class="h-9 w-9 rounded-full object-cover" />{:else}<span class="grid h-9 w-9 place-items-center rounded-full bg-ember-400/15 font-semibold text-ember-200">{f.name.slice(0, 1).toUpperCase()}</span>{/if}
                <span class="min-w-0 flex-1">
                  <span class="block truncate font-semibold">{f.name}</span>
                  {#if !f.has_book_app}<span class="block text-meta text-cream-500">{t('together.seesOnTracker')}</span>{/if}
                </span>
                <span class="grid h-6 w-6 place-items-center rounded-full ring-1 {on ? 'bg-ember-400 text-ink-950 ring-ember-400' : 'ring-cream-500'}">{#if on}<Check size={14} strokeWidth={3} />{/if}</span>
              </button>
            </li>
          {/each}
        </ul>
        <label class="mt-3 block">
          <span class="text-meta text-cream-400">{t('together.note')}</span>
          <textarea bind:value={note} maxlength="200" rows="2" class="mt-1 w-full resize-none rounded-2xl bg-cream-50/6 p-3 text-body text-cream-50 ring-1 ring-cream-50/10 outline-none focus:ring-ember-400/60" placeholder={t('together.notePlaceholder')}></textarea>
        </label>
        <button {@attach haptic('medium')} disabled={!picked.length || sending} class="mt-3 flex w-full items-center justify-center gap-2 rounded-2xl bg-cream-50 py-3.5 font-semibold text-ink-950 transition-transform active:scale-[0.98] disabled:opacity-40" onclick={send}>
          <Send size={17} />{picked.length > 1 ? t('together.sendN', { n: String(picked.length) }) : t('together.send')}
        </button>
      {/if}
    </div>
  </Sheet>
{/if}
