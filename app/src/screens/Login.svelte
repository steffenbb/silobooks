<script lang="ts">
  import Candle from '../components/Candle.svelte';
  import { login } from '../lib/auth.svelte.ts';
  import { navigate } from '../lib/router.svelte.ts';
  import { t, i18n, setLocale } from '../lib/i18n.svelte.ts';
  import { haptic, buzz } from '../lib/haptics.ts';
  import { Eye, EyeOff, LoaderCircle, ArrowRight } from '@lucide/svelte';

  let username = $state('');
  let password = $state('');
  let show = $state(false);
  let busy = $state(false);
  let error = $state('');
  let shake = $state(false);

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (busy) return;
    busy = true;
    error = '';
    const r = await login(username, password);
    busy = false;
    if (r === 'ok') {
      buzz('success');
      navigate('/', { replace: true });
      return;
    }
    buzz('warning');
    error = t(r === 'invalid' ? 'login.invalid' : r === 'rate_limited' ? 'login.rateLimited' : r === 'offline' ? 'login.offline' : 'login.failed');
    shake = true;
    setTimeout(() => (shake = false), 500);
  }
</script>

<main class="relative z-10 flex min-h-[100dvh] flex-col px-6" style="padding-top: calc(var(--safe-top) + 24px); padding-bottom: calc(var(--safe-bottom) + 24px);">
  <div class="flex justify-end">
    <button class="rounded-full px-3 py-1.5 text-xs font-semibold tracking-wider text-cream-400 uppercase active:bg-cream-50/8" onclick={() => setLocale(i18n.locale === 'da' ? 'en' : 'da')}>
      {i18n.locale === 'da' ? 'English' : 'Dansk'}
    </button>
  </div>

  <div class="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center">
    <div class="rise flex flex-col items-center text-center">
      <Candle size={58} />
      <h1 class="mt-5 font-display text-[2.6rem] leading-none font-semibold tracking-tight">
        Book<span class="ember-text">Hyggeren</span>
      </h1>
      <p class="mt-3 text-cream-400">{t('app.tagline')}</p>
    </div>

    <form class="rise mt-12 space-y-4 {shake ? 'animate-[shake_0.4s]' : ''}" style="animation-delay: 120ms" onsubmit={submit}>
      <div>
        <label for="u" class="mb-1.5 block text-small font-medium text-cream-300">{t('login.username')}</label>
        <input
          id="u"
          bind:value={username}
          autocomplete="username"
          autocapitalize="none"
          spellcheck="false"
          required
          class="w-full rounded-2xl border border-cream-50/10 bg-cream-50/5 px-4 py-3.5 text-[1rem] text-cream-50 outline-none placeholder:text-cream-500 focus:border-ember-400/70 focus:bg-cream-50/8"
        />
        <p class="mt-1.5 text-meta text-cream-500">{t('login.usernameHint')}</p>
      </div>
      <div>
        <label for="p" class="mb-1.5 block text-small font-medium text-cream-300">{t('login.password')}</label>
        <div class="relative">
          <input
            id="p"
            bind:value={password}
            type={show ? 'text' : 'password'}
            autocomplete="current-password"
            required
            class="w-full rounded-2xl border border-cream-50/10 bg-cream-50/5 py-3.5 pr-12 pl-4 text-[1rem] text-cream-50 outline-none focus:border-ember-400/70 focus:bg-cream-50/8"
          />
          <button type="button" class="absolute inset-y-0 right-1 grid w-11 place-items-center text-cream-400" onclick={() => (show = !show)} aria-label={t('login.showPassword')}>
            {#if show}<EyeOff size={19} />{:else}<Eye size={19} />{/if}
          </button>
        </div>
      </div>

      {#if error}
        <p class="rounded-xl bg-red-500/10 px-3.5 py-2.5 text-sm text-red-200" role="alert">{error}</p>
      {/if}

      <button
        {@attach haptic('medium')}
        type="submit"
        disabled={busy}
        class="glow mt-2 flex w-full items-center justify-center gap-2 rounded-2xl ember-gradient py-4 text-body font-semibold text-ink-950 transition-transform active:scale-[0.98] disabled:opacity-70"
      >
        {#if busy}
          <LoaderCircle size={20} class="animate-spin" />{t('login.busy')}
        {:else}
          {t('login.submit')}<ArrowRight size={19} />
        {/if}
      </button>
    </form>
  </div>
</main>

<style>
  @keyframes -global-shake {
    0%, 100% { transform: translateX(0); }
    20%, 60% { transform: translateX(-8px); }
    40%, 80% { transform: translateX(8px); }
  }
</style>
