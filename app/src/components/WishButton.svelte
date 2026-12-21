<script lang="ts">
  import { api, cached, invalidate } from '../lib/api.ts';
  import { t } from '../lib/i18n.svelte.ts';
  import { buzz } from '../lib/haptics.ts';
  import { toast } from '../lib/toast.svelte.ts';
  import { BookmarkPlus, BookmarkCheck } from '@lucide/svelte';

  /** "Want to read": on your list here, and Planned in TrackHyggeren. */
  let { id, class: cls = '' }: { id: string; class?: string } = $props();
  let wanted = $state<boolean | null>(null);
  let busy = $state(false);

  $effect(() => {
    const bookId = id;
    wanted = null;
    cached(`wish.${bookId}`, 300_000, () => api.get<{ wanted: boolean }>(`/api/wishlist/${encodeURIComponent(bookId)}`).then((r) => r.wanted))
      .then((w) => (wanted = w))
      .catch(() => (wanted = false));
  });

  async function toggle() {
    if (busy || wanted == null) return;
    busy = true;
    const next = !wanted;
    wanted = next;
    buzz(next ? 'success' : 'selection');
    try {
      if (next) await api.put(`/api/wishlist/${encodeURIComponent(id)}`);
      else await api.del(`/api/wishlist/${encodeURIComponent(id)}`);
      invalidate(`wish.${id}`);
      invalidate('wishlist');
      toast(next ? t('wish.added') : t('wish.removed'), next ? 'bookmark' : 'check');
    } catch {
      wanted = !next;
      toast(t('common.error'), 'error');
    } finally {
      busy = false;
    }
  }
</script>

<button
  class="grid place-items-center rounded-full transition-all active:scale-90 {wanted ? 'bg-ember-400/18 text-ember-200 ring-1 ring-ember-400/40' : 'glass text-cream-100'} {cls}"
  onclick={toggle}
  aria-pressed={!!wanted}
  aria-label={wanted ? t('wish.remove') : t('wish.add')}
  title={wanted ? t('wish.remove') : t('wish.add')}
>
  {#if wanted}<BookmarkCheck size={19} />{:else}<BookmarkPlus size={19} />{/if}
</button>
