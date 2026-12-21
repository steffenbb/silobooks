import '@fontsource-variable/inter';
import '@fontsource-variable/fraunces';
import './app.css';
import './lib/report.ts';
import { mount } from 'svelte';
import App from './App.svelte';
import { auth, checkSession } from './lib/auth.svelte.ts';
import { refreshDownloads, pump } from './lib/downloads.svelte.ts';
import { flushOutbox, restoreLast, player } from './lib/player.svelte.ts';
import { flushPlaces } from './lib/ebookPlace.ts';
import { checkPush } from './lib/push.svelte.ts';
import { i18n, ensureLocale } from './lib/i18n.svelte.ts';

document.documentElement.lang = i18n.locale;

// English readers: their texts first (a small file, saved for offline), so nothing shows in Danish.
// (Not a top-level await: that splits the app into many small files.)
void ensureLocale(i18n.locale)
  .catch(() => undefined)
  .then(() => mount(App, { target: document.getElementById('app')! }));

if ('serviceWorker' in navigator && !import.meta.env.DEV) {
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
}

(async () => {
  await refreshDownloads().catch(() => {});
  await checkSession();
  if (!auth.user) return;
  void restoreLast();
  void flushOutbox();
  void flushPlaces();
  void pump();
  void checkPush();
  // Later, when the app has settled: finished books leave the device (if chosen in Settings).
  setTimeout(() => void import('./lib/cleanup.ts').then((m) => m.removeFinishedDownloads(player.now?.id)), 20_000);
})();

addEventListener('online', () => {
  if (!auth.user) return;
  void flushOutbox();
  void pump();
});

