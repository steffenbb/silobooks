<script lang="ts">
  import { api, cached, invalidate } from '../lib/api.ts';
  import { t } from '../lib/i18n.svelte.ts';
  import { buzz } from '../lib/haptics.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import { Bell, BellRing } from '@lucide/svelte';
  import { askNotifications } from '../lib/downloads.svelte.ts';
  import { enablePush } from '../lib/push.svelte.ts';

  let { kind, name, compact = false }: { kind: 'author' | 'series' | 'narrator'; name: string; compact?: boolean } = $props();
  let following = $state<boolean | null>(null);
  let busy = $state(false);

  $effect(() => {
    const k = `follow.${kind}.${name}`;
    following = null;
    cached(k, 300_000, () => api.get<{ following: boolean }>(`/api/follows?kind=${kind}&name=${encodeURIComponent(name)}`).then((r) => r.following))
      .then((f) => (following = f))
      .catch(() => (following = false));
  });

  async function toggle(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (busy || following == null) return;
    busy = true;
    const next = !following;
    // Following is the natural moment to ask: "tell me when they have a new book".
    // Asked straight from the tap (browsers require that), before anything is awaited.
    const asking = next ? askNotifications() : null;
    following = next;
    buzz(next ? 'success' : 'selection');
    try {
      if (next) await api.put('/api/follows', { kind, name });
      else await api.del(`/api/follows?kind=${kind}&name=${encodeURIComponent(name)}`);
      invalidate(`follow.${kind}.${name}`);
      invalidate('follows');
      if (next) {
        await asking;
        const told = await enablePush();
        toast(t(told ? 'follow.onPush' : 'follow.on', { name }), 'check');
      }
    } catch {
      following = !next;
      toast(t('common.error'), 'error');
    } finally {
      busy = false;
    }
  }
</script>

<button
  class="flex shrink-0 items-center gap-1.5 rounded-full font-semibold transition-all active:scale-95 {compact ? 'px-2.5 py-1 text-meta' : 'px-3.5 py-2 text-small'} {following ? 'bg-ember-400/18 text-ember-200 ring-1 ring-ember-400/40' : 'glass text-cream-100'} {following == null ? 'opacity-50' : ''}"
  onclick={toggle}
  aria-pressed={!!following}
  aria-label={following ? t('follow.unfollowName', { name }) : t('follow.followName', { name })}
>
  {#if following}<BellRing size={compact ? 12 : 14} />{t('follow.following')}{:else}<Bell size={compact ? 12 : 14} class="text-ember-300" />{t('follow.follow')}{/if}
</button>
