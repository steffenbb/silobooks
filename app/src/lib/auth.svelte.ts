import { toast } from './toast.svelte.ts';
import { flushPlaces } from './ebookPlace.ts';
import { clearUserCache } from './api.ts';
import { t } from './i18n.svelte.ts';

export interface User {
  id: string;
  username: string;
}

function load(): { user: User | null; libraryId: string | null } {
  try {
    return JSON.parse(localStorage.getItem('bh.auth') ?? 'null') ?? { user: null, libraryId: null };
  } catch {
    return { user: null, libraryId: null };
  }
}

const initial = load();

export const auth = $state({
  user: initial.user as User | null,
  libraryId: initial.libraryId as string | null,
  checked: false,
  set(user: User | null, libraryId: string | null) {
    auth.user = user;
    auth.libraryId = libraryId;
    localStorage.setItem('bh.auth', JSON.stringify({ user, libraryId }));
  },
  expired() {
    if (auth.user) toast(t('toast.sessionExpired'));
    auth.set(null, null);
  },
});

export async function checkSession() {
  try {
    const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
    if (res.status === 401) auth.set(null, null);
    else if (res.ok) {
      const j = (await res.json()) as { user: User; defaultLibraryId: string | null };
      auth.set(j.user, j.defaultLibraryId);
    }
  } catch {
    /* offline: trust the cached user so downloads keep working */
  } finally {
    auth.checked = true;
  }
}

export async function login(username: string, password: string): Promise<'ok' | 'invalid' | 'rate_limited' | 'failed' | 'offline'> {
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ username, password }),
    });
    if (res.status === 429) return 'rate_limited';
    if (res.status === 401 || res.status === 400) return 'invalid';
    if (!res.ok) return 'failed';
    const j = (await res.json()) as { user: User; defaultLibraryId: string | null };
    // Someone else signing in on this device must not see the last reader's shelves.
    const before = (JSON.parse(localStorage.getItem('bh.lastUser') ?? 'null') as string | null) ?? null;
    if (before && before !== j.user.id) clearUserCache();
    localStorage.setItem('bh.lastUser', JSON.stringify(j.user.id));
    auth.set(j.user, j.defaultLibraryId);
    return 'ok';
  } catch {
    return navigator.onLine ? 'failed' : 'offline';
  }
}

export async function logout() {
  // Places read offline go to Silo before the session ends.
  await flushPlaces().catch(() => undefined);
  await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => undefined);
  clearUserCache();
  auth.set(null, null);
}
