<script lang="ts">
  import { toasts, dismissToast } from '../lib/toast.svelte.ts';
  import { fly } from 'svelte/transition';
  import { backOut } from 'svelte/easing';
  import { Check, WifiOff, TriangleAlert, Bookmark, ArrowDownToLine, Info } from '@lucide/svelte';
  const icons = { check: Check, offline: WifiOff, error: TriangleAlert, bookmark: Bookmark, download: ArrowDownToLine };
</script>

<div role="status" aria-live="polite" aria-atomic="false" class="pointer-events-none fixed inset-x-0 z-[80] flex flex-col items-center gap-2 px-4" style="top: calc(var(--safe-top) + 10px);">
  {#each toasts as tst (tst.id)}
    {@const Icon = tst.icon ? icons[tst.icon] : Info}
    <div
      class="glass-strong pointer-events-auto flex max-w-sm items-center gap-3 rounded-2xl px-4 py-3 text-sm text-cream-50 shadow-2xl"
      in:fly={{ y: -24, duration: 420, easing: backOut }}
      out:fly={{ y: -16, duration: 220 }}
    >
      <Icon size={18} class="shrink-0 text-ember-300" />
      <span>{tst.text}</span>
      {#if tst.action}
        <button
          class="-my-1 ml-1 shrink-0 rounded-full bg-cream-50/10 px-3 py-1.5 text-small font-semibold text-ember-200 active:scale-95"
          onclick={() => {
            const a = tst.action!;
            dismissToast(tst.id);
            void a.run();
          }}>{tst.action.label}</button
        >
      {/if}
    </div>
  {/each}
</div>
