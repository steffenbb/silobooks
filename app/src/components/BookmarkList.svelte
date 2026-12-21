<script lang="ts">
  import { tick } from 'svelte';
  import { bookmarks, renameBookmark, removeBookmark } from '../lib/bookmarks.svelte.ts';
  import { t, clock } from '../lib/i18n.svelte.ts';
  import { haptic } from '../lib/haptics.ts';
  import { Bookmark, Pencil, Trash2, Check, Play } from '@lucide/svelte';

  let {
    id,
    kind,
    chapters = [],
    onplay,
    current = -1,
  }: {
    id: string;
    kind: 'abs' | 'free';
    chapters?: { start: number; end: number; title: string }[];
    onplay: (time: number) => void;
    current?: number;
  } = $props();

  let editing = $state<number | null>(null);
  let draft = $state('');
  let confirm = $state<number | null>(null);
  let confirmTimer: ReturnType<typeof setTimeout> | undefined;

  const chapterOf = (time: number) => chapters.find((c) => time >= c.start && time < c.end)?.title ?? '';

  async function edit(time: number, title: string) {
    editing = time;
    draft = title;
    confirm = null;
    await tick();
    (document.getElementById(`bm-edit-${time}`) as HTMLInputElement | null)?.select();
  }
  async function save(time: number) {
    const title = draft;
    editing = null;
    await renameBookmark(id, kind, time, title);
  }
  function del(time: number) {
    if (confirm !== time) {
      confirm = time;
      clearTimeout(confirmTimer);
      confirmTimer = setTimeout(() => (confirm = null), 3000);
      return;
    }
    confirm = null;
    void removeBookmark(id, kind, time);
  }
</script>

{#if bookmarks.id === id && bookmarks.list.length}
  <ul class="overflow-hidden rounded-2xl bg-cream-50/4 ring-1 ring-cream-50/6">
    {#each bookmarks.list as b (b.time)}
      {@const near = current >= 0 && Math.abs(current - b.time) < 2}
      <li class="flex items-center gap-1 border-b border-cream-50/5 pr-1.5 last:border-0">
        {#if editing === b.time}
          <form class="flex min-w-0 flex-1 items-center gap-2 py-2 pl-4" onsubmit={(e) => { e.preventDefault(); save(b.time); }}>
            <input
              id="bm-edit-{b.time}"
              bind:value={draft}
              maxlength="120"
              placeholder={t('bookmarks.namePlaceholder')}
              class="min-w-0 flex-1 rounded-xl bg-cream-50/10 px-3 py-2 text-body text-cream-50 focus:ring-2 focus:ring-ember-400/60 focus:outline-none"
              onblur={() => save(b.time)}
              onkeydown={(e) => e.key === 'Escape' && (editing = null)}
            />
            <button type="submit" class="grid h-10 w-10 shrink-0 place-items-center rounded-full text-ember-300" aria-label={t('bookmarks.save')}><Check size={19} /></button>
          </form>
        {:else}
          <button {@attach haptic('selection')} class="flex min-w-0 flex-1 items-center gap-3 py-3 pl-4 text-left active:bg-cream-50/6" onclick={() => onplay(b.time)}>
            {#if near}<Play size={15} class="shrink-0 text-ember-300" fill="currentColor" />{:else}<Bookmark size={15} class="shrink-0 text-ember-300" />{/if}
            <span class="min-w-0 flex-1">
              <span class="block truncate text-body text-cream-50">{b.title}</span>
              <span class="block truncate text-meta text-cream-500 tabular-nums">{clock(b.time)}{chapterOf(b.time) ? ` · ${chapterOf(b.time)}` : ''}</span>
            </span>
          </button>
          <button {@attach haptic()} class="grid h-10 w-10 shrink-0 place-items-center rounded-full text-cream-400 active:bg-cream-50/10" onclick={() => edit(b.time, b.title)} aria-label={t('bookmarks.rename')}>
            <Pencil size={16} />
          </button>
          <button
            {@attach haptic('warning')}
            class="flex h-10 shrink-0 items-center justify-center gap-1 rounded-full transition-all {confirm === b.time ? 'bg-red-500/20 px-3 text-xs font-semibold text-red-300' : 'w-10 text-cream-400 active:bg-cream-50/10'}"
            onclick={() => del(b.time)}
            aria-label={confirm === b.time ? t('bookmarks.confirmDelete') : t('common.delete')}
          >
            <Trash2 size={16} />{#if confirm === b.time}{t('common.delete')}{/if}
          </button>
        {/if}
      </li>
    {/each}
  </ul>
{:else if !bookmarks.loading}
  <p class="px-2 py-3 text-sm text-cream-500">{t('bookmarks.empty')}</p>
{/if}
