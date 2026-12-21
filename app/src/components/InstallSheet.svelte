<script lang="ts">
  import Sheet from './Sheet.svelte';
  import { Share, SquarePlus, Download, EllipsisVertical, Check } from '@lucide/svelte';
  import { install, closeInstall, promptInstall } from '../lib/install.svelte.ts';
  import { t, type Key } from '../lib/i18n.svelte.ts';

  const ios = $derived(install.platform.startsWith('ios'));
  const steps = $derived<{ key: Key; icon: typeof Share }[]>(
    ios
      ? [
          { key: install.platform === 'ios-safari' ? 'install.iosSafari1' : 'install.iosOther1', icon: Share },
          { key: 'install.ios2', icon: SquarePlus },
          { key: 'install.ios3', icon: Check },
        ]
      : [
          { key: 'install.android1', icon: EllipsisVertical },
          { key: 'install.android2', icon: Download },
          { key: 'install.android3', icon: Check },
        ],
  );
</script>

<Sheet title={t('install.title')} onclose={closeInstall}>
  <div class="px-3 pb-2">
    <div class="flex items-center gap-4">
      <img src="/icons/icon-192.png" alt="" class="h-16 w-16 rounded-2xl shadow-lg shadow-black/40" />
      <p class="text-sm leading-relaxed text-cream-300">{t('install.lead')}</p>
    </div>

    {#if install.canPrompt}
      <button class="mt-6 flex w-full items-center justify-center gap-2 rounded-full bg-ember-400 py-3.5 font-semibold text-ink-950 active:scale-[0.98]" onclick={promptInstall}>
        <Download size={18} />{t('install.button')}
      </button>
    {:else}
      <ol class="mt-5 space-y-3">
        {#each steps as s, i (s.key)}
          {@const Icon = s.icon}
          <li class="flex items-center gap-3 rounded-2xl bg-cream-50/5 p-3">
            <span class="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-ember-400/15 text-sm font-semibold text-ember-300">{i + 1}</span>
            <span class="flex-1 text-sm text-cream-100">{t(s.key)}</span>
            <Icon size={20} class="shrink-0 text-ember-300" />
          </li>
        {/each}
      </ol>
      {#if install.platform === 'ios-other'}<p class="mt-3 px-1 text-xs text-cream-400">{t('install.oldIos')}</p>{/if}
    {/if}

    <button class="mt-4 w-full rounded-full py-3 text-sm font-medium text-cream-300 active:bg-cream-50/5" onclick={closeInstall}>
      {install.canPrompt ? t('install.later') : t('install.done')}
    </button>
  </div>
</Sheet>
