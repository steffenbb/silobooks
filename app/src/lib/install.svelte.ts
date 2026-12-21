// Install-to-home-screen support. Chromium browsers (Android, desktop) fire
// `beforeinstallprompt`, which lets us show the native install dialog; iOS has
// no such API, so there we show the Share → "Add to Home Screen" steps.

type PromptEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> };

export type Platform = 'ios-safari' | 'ios-other' | 'android' | 'other';

const SEEN = 'bh.installSeen';

export function detectPlatform(ua = navigator.userAgent, touchMac = navigator.maxTouchPoints > 1): Platform {
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touchMac); // iPadOS reports itself as a Mac
  if (ios) return /CriOS|FxiOS|EdgiOS|OPiOS|GSA\//.test(ua) ? 'ios-other' : 'ios-safari';
  if (/Android/.test(ua)) return 'android';
  return 'other';
}

export function isStandalone() {
  return matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

let deferred: PromptEvent | null = null;

export const install = $state({
  open: false,
  canPrompt: false,
  platform: (typeof navigator !== 'undefined' ? detectPlatform() : 'other') as Platform,
});

/** Can this device be shown something useful (native prompt or manual steps)? */
export function installable() {
  if (isStandalone()) return false;
  return install.canPrompt || install.platform !== 'other';
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e as PromptEvent;
    install.canPrompt = true;
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    install.canPrompt = false;
    install.open = false;
    localStorage.setItem(SEEN, '1');
  });
}

/** Show the modal once, on the first visit, where installing is possible. */
export function offerInstallOnce() {
  if (localStorage.getItem(SEEN) || isStandalone()) return;
  // Give Chromium a moment to fire beforeinstallprompt before deciding.
  setTimeout(() => {
    if (!localStorage.getItem(SEEN) && installable()) install.open = true;
  }, 2500);
}

export function closeInstall() {
  install.open = false;
  localStorage.setItem(SEEN, '1');
}

export async function promptInstall() {
  if (!deferred) return;
  await deferred.prompt();
  const { outcome } = await deferred.userChoice;
  deferred = null;
  install.canPrompt = false;
  if (outcome === 'accepted') closeInstall();
}
