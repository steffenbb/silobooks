<script lang="ts" module>
  import type { Component } from 'svelte';
  export interface MenuAction {
    icon: Component<{ size?: number; class?: string }>;
    label: string;
    sub?: string;
    tone?: 'danger' | 'done';
    run: () => unknown;
  }
</script>

<script lang="ts">
  import Sheet from './Sheet.svelte';
  import { t } from '../lib/i18n.svelte.ts';
  import { buzz, haptic } from '../lib/haptics.ts';
  import { Ellipsis } from '@lucide/svelte';

  /** A "⋯" button with the less frequent actions of a page, in a sheet. */
  let { actions, title = '', class: klass = 'h-12 w-12' }: { actions: (MenuAction | null | false | undefined)[]; title?: string; class?: string } = $props();
  let open = $state(false);
  const list = $derived(actions.filter((a): a is MenuAction => !!a));

  function pick(a: MenuAction) {
    buzz('selection');
    open = false;
    void a.run();
  }
</script>

<button {@attach haptic()} class="glass grid shrink-0 place-items-center rounded-2xl text-cream-200 {klass}" onclick={() => (open = true)} aria-label={t('common.more')} aria-haspopup="dialog" title={t('common.more')}>
  <Ellipsis size={21} />
</button>

{#if open}
  <Sheet {title} onclose={() => (open = false)}>
    <ul class="pb-2">
      {#each list as a (a.label)}
        {@const Icon = a.icon}
        <li>
          <button class="flex w-full items-center gap-3.5 rounded-2xl px-3 py-3 text-left active:bg-cream-50/6" onclick={() => pick(a)}>
            <span class="grid h-10 w-10 shrink-0 place-items-center rounded-full {a.tone === 'danger' ? 'bg-red-500/12 text-red-300' : a.tone === 'done' ? 'bg-emerald-400/12 text-emerald-300' : 'bg-cream-50/8 text-cream-100'}"><Icon size={18} /></span>
            <span class="min-w-0 flex-1">
              <span class="block text-body font-semibold {a.tone === 'danger' ? 'text-red-300' : 'text-cream-50'}">{a.label}</span>
              {#if a.sub}<span class="block truncate text-small text-cream-400">{a.sub}</span>{/if}
            </span>
          </button>
        </li>
      {/each}
    </ul>
  </Sheet>
{/if}
