/**
 * Bookmarks. Silo books keep them on Silo (Audiobookshelf's /api/me/item/:id/bookmark);
 * the free Danish books keep them on this device.
 */
import { loadMe, abs } from './api.ts';
import { toast } from './toast.svelte.ts';
import { t } from './i18n.svelte.ts';
import { buzz } from './haptics.ts';

export interface Bookmark {
  time: number;
  title: string;
  createdAt?: number;
}
type Kind = 'abs' | 'free';

export const bookmarks = $state<{ id: string | null; list: Bookmark[]; loading: boolean }>({ id: null, list: [], loading: false });

const localKey = (id: string) => `bh.bm.${id}`;
const sort = (l: Bookmark[]) => [...l].sort((a, b) => a.time - b.time);

function readLocal(id: string): Bookmark[] {
  try {
    return JSON.parse(localStorage.getItem(localKey(id)) ?? '[]') as Bookmark[];
  } catch {
    return [];
  }
}
function writeLocal(id: string, list: Bookmark[]) {
  localStorage.setItem(localKey(id), JSON.stringify(list));
}

export async function loadBookmarks(id: string, kind: Kind) {
  if (bookmarks.id !== id) bookmarks.list = [];
  bookmarks.id = id;
  if (kind === 'free') {
    bookmarks.list = sort(readLocal(id));
    return;
  }
  bookmarks.loading = true;
  try {
    const me = await loadMe();
    if (bookmarks.id === id) bookmarks.list = sort((me.bookmarks ?? []).filter((b) => b.libraryItemId === id));
  } catch {
    /* offline: keep what we have */
  } finally {
    bookmarks.loading = false;
  }
}

export async function addBookmark(id: string, kind: Kind, time: number, title: string) {
  time = Math.floor(time);
  title = title.trim() || clockTitle(time);
  if (bookmarks.list.some((b) => b.time === time)) return renameBookmark(id, kind, time, title);
  const bm = { time, title, createdAt: Date.now() };
  try {
    if (kind === 'abs') await abs.post(`/api/me/item/${id}/bookmark`, { time, title });
    else writeLocal(id, [...readLocal(id), bm]);
    if (bookmarks.id === id) bookmarks.list = sort([...bookmarks.list, bm]);
    toast(t('player.bookmarkAdded'), 'bookmark');
    buzz('success');
  } catch {
    toast(t('common.error'), 'error');
  }
}

export async function renameBookmark(id: string, kind: Kind, time: number, title: string) {
  title = title.trim() || clockTitle(time);
  try {
    if (kind === 'abs') await abs.patch(`/api/me/item/${id}/bookmark`, { time, title });
    else writeLocal(id, readLocal(id).map((b) => (b.time === time ? { ...b, title } : b)));
    if (bookmarks.id === id) bookmarks.list = bookmarks.list.map((b) => (b.time === time ? { ...b, title } : b));
    buzz('light');
  } catch {
    toast(t('common.error'), 'error');
  }
}

export async function removeBookmark(id: string, kind: Kind, time: number) {
  try {
    if (kind === 'abs') await abs.del(`/api/me/item/${id}/bookmark/${time}`);
    else writeLocal(id, readLocal(id).filter((b) => b.time !== time));
    if (bookmarks.id === id) bookmarks.list = bookmarks.list.filter((b) => b.time !== time);
    toast(t('bookmarks.deleted'), 'bookmark');
    buzz('warning');
  } catch {
    toast(t('common.error'), 'error');
  }
}

function clockTitle(time: number) {
  const h = Math.floor(time / 3600);
  const m = Math.floor((time % 3600) / 60);
  const s = time % 60;
  return `${t('player.bookmark')} ${h ? `${h}:` : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(s).padStart(2, '0')}`;
}
