import { api } from './api.ts';
import { i18n } from './i18n.svelte.ts';

/**
 * Push notifications for new books from authors, series and narrators you follow.
 * Needs notification permission; on iPhone only in the installed app (iOS 16.4+).
 */
export const push = $state({ on: false, checked: false });

export const pushSupported = () =>
  typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && typeof Notification !== 'undefined' && !import.meta.env.DEV;

async function registration() {
  return Promise.race([navigator.serviceWorker.ready, new Promise<null>((r) => setTimeout(() => r(null), 4000))]);
}

function keyBytes(b64: string): Uint8Array {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** Is this device signed up? (Asked once per visit; also re-sends it, so the server knows the language.) */
export async function checkPush() {
  if (!pushSupported() || Notification.permission !== 'granted') {
    push.on = false;
    push.checked = true;
    return;
  }
  const reg = await registration();
  const sub = await reg?.pushManager.getSubscription().catch(() => null);
  push.on = !!sub;
  push.checked = true;
  if (sub) void api.post('/api/push/subscribe', { subscription: sub.toJSON(), lang: i18n.locale }).catch(() => {});
}

/** Sign this device up. Only once notifications are allowed (this does not ask for them). */
export async function enablePush(): Promise<boolean> {
  if (!pushSupported() || Notification.permission !== 'granted') return false;
  try {
    const reg = await registration();
    if (!reg) return false;
    const { key } = await api.get<{ key: string }>('/api/push/key');
    const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) as BufferSource }));
    await api.post('/api/push/subscribe', { subscription: sub.toJSON(), lang: i18n.locale });
    push.on = true;
    return true;
  } catch {
    return false;
  }
}

export async function disablePush() {
  const reg = await registration();
  const sub = await reg?.pushManager.getSubscription().catch(() => null);
  if (sub) {
    await api.post('/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe().catch(() => false);
  }
  push.on = false;
}
