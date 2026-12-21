/**
 * Time spent reading e-books and listening to the free books, per day. Silo keeps
 * its own audiobook listening time; this adds the rest, so goals and streaks see it all.
 */
import { abs, api, cached } from './api.ts';
import { settings } from './settings.svelte.ts';

type Kind = 'read' | 'free';
const PENDING = 'bh.activity.pending';

/** Local date (yyyy-mm-dd) of a moment. */
export const dayOf = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

let pending: Record<string, number> = (() => {
  try {
    return JSON.parse(localStorage.getItem(PENDING) ?? '{}') as Record<string, number>;
  } catch {
    return {};
  }
})();

/** Count `seconds` of `kind` for today; sent in batches. */
export function addActivity(kind: Kind, seconds: number) {
  if (!(seconds > 0)) return;
  const k = `${dayOf()}|${kind}`;
  pending[k] = (pending[k] ?? 0) + seconds;
  localStorage.setItem(PENDING, JSON.stringify(pending));
  today[kind] += seconds;
}

let flushing = false;
export async function flushActivity() {
  if (flushing || !navigator.onLine) return;
  flushing = true;
  try {
    for (const [k, sec] of Object.entries(pending)) {
      const [day, kind] = k.split('|') as [string, Kind];
      const s = Math.round(sec);
      if (s < 1) continue;
      await api.post('/api/activity', { day, kind, seconds: s });
      pending[k] = (pending[k] ?? 0) - sec;
      if (pending[k]! <= 0.5) delete pending[k];
      localStorage.setItem(PENDING, JSON.stringify(pending));
    }
  } catch {
    /* next time */
  } finally {
    flushing = false;
  }
}
setInterval(() => void flushActivity(), 60_000);
addEventListener('pagehide', () => void flushActivity());
addEventListener('online', () => void flushActivity());

/** What was added on this device today but not yet loaded back from the server. */
const today = $state({ read: 0, free: 0 });

export interface DayStats {
  listen: number;
  read: number;
  free: number;
  total: number;
}

/** Every day's listening (Silo) and reading/free listening (here), in seconds. */
export async function loadDays(fresh = false): Promise<Record<string, DayStats>> {
  const [ls, act] = await Promise.all([
    cached(fresh ? `stats.ls.${Date.now()}` : 'stats.ls', 300_000, () => abs.get<{ days?: Record<string, number> }>('/api/me/listening-stats')).catch(() => ({ days: {} })),
    cached(fresh ? `stats.act.${Date.now()}` : 'stats.act', 120_000, () => api.get<{ days: Record<string, { read?: number; free?: number }> }>('/api/activity')).catch(() => ({ days: {} })),
  ]);
  // Silo's listening goes to our server once a day, so TrackHyggeren's stats and Wrapped can count it.
  if (localStorage.getItem('bh.listenSent') !== dayOf() && Object.keys(ls.days ?? {}).length) {
    localStorage.setItem('bh.listenSent', dayOf());
    const recent = Object.fromEntries(Object.entries(ls.days ?? {}).filter(([d]) => d >= `${new Date().getFullYear() - 1}-01-01`));
    api.post('/api/activity/listen', { days: recent }).catch(() => localStorage.removeItem('bh.listenSent'));
  }
  const out: Record<string, DayStats> = {};
  const get = (d: string) => (out[d] ??= { listen: 0, read: 0, free: 0, total: 0 });
  for (const [d, s] of Object.entries(ls.days ?? {})) get(d).listen = Number(s) || 0;
  for (const [d, v] of Object.entries(act.days)) {
    get(d).read = v.read ?? 0;
    get(d).free = v.free ?? 0;
  }
  // Not yet sent from this device
  for (const [k, sec] of Object.entries(pending)) {
    const [d, kind] = k.split('|') as [string, Kind];
    get(d)[kind] += sec;
  }
  for (const v of Object.values(out)) v.total = v.listen + v.read + v.free;
  return out;
}

/** Days in a row that met the goal (or had at least 5 minutes without one), up to today or yesterday. */
export function streakOf(days: Record<string, DayStats>, goalMin = settings.dailyGoal) {
  const need = goalMin > 0 ? goalMin * 60 : 300;
  const d = new Date();
  // Today still counts as on-going: start from yesterday if today is not done yet.
  if ((days[dayOf(d)]?.total ?? 0) < need) d.setDate(d.getDate() - 1);
  let n = 0;
  while ((days[dayOf(d)]?.total ?? 0) >= need) {
    n++;
    d.setDate(d.getDate() - 1);
  }
  return n;
}

/** The longest run of days that met the goal in a list of days. */
export function longestStreak(days: Record<string, DayStats>, year?: number, goalMin = settings.dailyGoal) {
  const need = goalMin > 0 ? goalMin * 60 : 300;
  const keys = Object.keys(days)
    .filter((k) => days[k]!.total >= need && (!year || k.startsWith(`${year}-`)))
    .sort();
  let best = 0;
  let run = 0;
  let prev = '';
  for (const k of keys) {
    const p = new Date(`${k}T12:00:00`);
    p.setDate(p.getDate() - 1);
    run = prev === dayOf(p) ? run + 1 : 1;
    best = Math.max(best, run);
    prev = k;
  }
  return best;
}
