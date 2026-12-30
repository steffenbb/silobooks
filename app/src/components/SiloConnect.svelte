<script lang="ts">
  import { api, ApiError, invalidate } from '../lib/api.ts';
  import { t } from '../lib/i18n.svelte.ts';
  import { auth } from '../lib/auth.svelte.ts';
  import { buzz, haptic } from '../lib/haptics.ts';
  import { KeyRound } from '@lucide/svelte';

  /** Asks once for the reader's Silo password, so their own Silo login can open e-book files. */
  let { onconnected }: { onconnected: () => void } = $props();
  let password = $state('');
  let username = $state(auth.user?.username ?? '');
  // The name the reader signs in with (Lantern Books may only know a display name)
  api.get<{ loginName: string }>('/api/silo/session').then((r) => r.loginName && (username = r.loginName)).catch(() => {});
  let busy = $state(false);
  let error = $state('');

  async function connect(e: SubmitEvent) {
    e.preventDefault();
    if (!password || busy) return;
    busy = true;
    error = '';
    try {
      await api.post('/api/silo/session', { username: username.trim(), password });
      password = '';
      buzz('success');
      invalidate('ebook.');
      onconnected();
    } catch (err) {
      const code = err instanceof ApiError ? err.message : '';
      error = code === 'invalid' ? t('silo.wrong') : code === 'rate-limited' ? t('silo.slow') : t('common.error');
      buzz('warning');
    } finally {
      busy = false;
    }
  }
</script>

<form class="rounded-2xl bg-ink-800/70 p-4 text-left ring-1 ring-white/8" onsubmit={connect}>
  <div class="flex items-start gap-3">
    <span class="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-ember-400/15 text-ember-300"><KeyRound size={18} /></span>
    <div class="min-w-0">
      <p class="font-semibold text-cream-100">{t('silo.title')}</p>
      <p class="mt-0.5 text-small leading-snug text-cream-300">{t('silo.why')}</p>
    </div>
  </div>
  <input
    type="text"
    name="username"
    autocomplete="username"
    autocapitalize="off"
    spellcheck="false"
    bind:value={username}
    placeholder={t('silo.username')}
    aria-label={t('silo.username')}
    class="mt-3 w-full rounded-xl bg-ink-950/60 px-3.5 py-3 text-[1rem] text-cream-100 ring-1 ring-white/10 outline-none placeholder:text-cream-500 focus:ring-ember-400/60"
  />
  <input
    type="password"
    name="password"
    autocomplete="current-password"
    bind:value={password}
    placeholder={t('silo.password')}
    aria-label={t('silo.password')}
    class="mt-2 w-full rounded-xl bg-ink-950/60 px-3.5 py-3 text-[1rem] text-cream-100 ring-1 ring-white/10 outline-none placeholder:text-cream-500 focus:ring-ember-400/60"
  />
  {#if error}<p class="mt-2 text-small text-rose-300" role="alert">{error}</p>{/if}
  <button
    {@attach haptic('medium')}
    type="submit"
    disabled={!password || !username.trim() || busy}
    class="ember-gradient mt-3 flex w-full items-center justify-center gap-2 rounded-xl py-3 text-body font-semibold text-ink-950 transition-transform active:scale-[0.98] disabled:opacity-50"
  >
    {#if busy}<span class="h-4 w-4 animate-spin rounded-full border-2 border-ink-950 border-t-transparent"></span>{/if}
    {t('silo.connect')}
  </button>
</form>
