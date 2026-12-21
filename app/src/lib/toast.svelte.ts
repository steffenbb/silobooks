import { buzz } from './haptics.ts';

export interface Toast {
  id: number;
  text: string;
  icon?: 'check' | 'offline' | 'error' | 'bookmark' | 'download';
  /** A button in the toast, e.g. "Fortryd". */
  action?: { label: string; run: () => unknown };
}
export const toasts = $state<Toast[]>([]);
let n = 0;
export function dismissToast(id: number) {
  const i = toasts.findIndex((x) => x.id === id);
  if (i >= 0) toasts.splice(i, 1);
}
export function toast(text: string, icon?: Toast['icon'], ms = 3200, action?: Toast['action']) {
  const id = ++n;
  toasts.push({ id, text, icon, action });
  // Felt as well as seen: a firm tap for errors, a light one when something worked.
  if (icon === 'error') buzz('warning');
  else if (icon === 'check' || icon === 'bookmark' || icon === 'download') buzz('success');
  setTimeout(() => dismissToast(id), action ? Math.max(ms, 5000) : ms);
}
