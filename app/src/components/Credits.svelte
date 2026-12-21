<script lang="ts">
  import FollowButton from './FollowButton.svelte';
  import { link } from '../lib/router.svelte.ts';
  import { t } from '../lib/i18n.svelte.ts';
  import { PenLine, Mic, Library, ChevronRight } from '@lucide/svelte';

  /** Who made a book and the series it is in: each opens its books, and can be followed. */
  let { author, narrator = null, series = null }: { author: string | null | undefined; narrator?: string | null; series?: string | null } = $props();

  const split = (s: string | null | undefined) =>
    (s ?? '')
      .split(/,|&|;/)
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 3);
  const rows = $derived([
    ...split(author).map((name) => ({ kind: 'author' as const, name, href: `/discover?author=${encodeURIComponent(name)}` })),
    ...split(narrator).map((name) => ({ kind: 'narrator' as const, name, href: `/discover?narrator=${encodeURIComponent(name)}` })),
    ...(series ? [{ kind: 'series' as const, name: series, href: `/discover?series=${encodeURIComponent(series)}&sort=series` }] : []),
  ]);
  const ICON = { author: PenLine, narrator: Mic, series: Library };
</script>

{#if rows.length}
  <ul class="overflow-hidden rounded-2xl bg-cream-50/4 ring-1 ring-cream-50/6">
    {#each rows as r (r.kind + r.name)}
      {@const Icon = ICON[r.kind]}
      <li class="flex items-center gap-3 border-b border-cream-50/5 px-3 py-2.5 last:border-0">
        <span class="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-ember-400/12 text-ember-300"><Icon size={16} /></span>
        <a href={r.href} {@attach link} class="group flex min-w-0 flex-1 items-center gap-1">
          <span class="min-w-0">
            <span class="block text-2xs text-cream-500">{t(`follow.kind.${r.kind}`)}</span>
            <span class="block truncate text-body font-semibold text-cream-50">{r.name}</span>
          </span>
          <ChevronRight size={16} class="shrink-0 text-cream-500 transition-transform group-active:translate-x-0.5" />
        </a>
        <FollowButton kind={r.kind} name={r.name} compact />
      </li>
    {/each}
  </ul>
{/if}
