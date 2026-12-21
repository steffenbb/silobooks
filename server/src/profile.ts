import { Session } from 'node:inspector/promises';
import { logger } from './log.ts';

const log = logger('profile');

interface Node {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number };
  hitCount?: number;
  children?: number[];
}

let busy = false;
let last = 0;

/**
 * Sample the main thread's CPU for `seconds` and log the functions that used it most.
 * For finding what keeps the event loop busy; at most once an hour.
 */
export async function profileCpu(seconds = 45, why = '') {
  if (busy || Date.now() - last < 3600_000) return;
  busy = true;
  last = Date.now();
  const s = new Session();
  try {
    s.connect();
    await s.post('Profiler.enable');
    await s.post('Profiler.setSamplingInterval', { interval: 2000 });
    await s.post('Profiler.start');
    await new Promise((r) => setTimeout(r, seconds * 1000));
    const { profile } = (await s.post('Profiler.stop')) as { profile: { nodes: Node[]; startTime: number; endTime: number; samples: number[] } };
    const total = profile.samples.length || 1;
    const byId = new Map(profile.nodes.map((n) => [n.id, n]));
    const parent = new Map<number, number>();
    for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
    const name = (n: Node) => `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.replace(/^.*\/(src|node_modules)\//, '$1/')}:${n.callFrame.lineNumber + 1}`;
    const ours = (n: Node) => /\/src\//.test(n.callFrame.url) && !n.callFrame.url.includes('node_modules');
    const self = new Map<string, number>();
    const mine = new Map<string, number>(); // time under each of our own functions (innermost one)
    let idle = 0;
    for (const n of profile.nodes) {
      const hits = n.hitCount ?? 0;
      if (!hits) continue;
      if (n.callFrame.functionName === '(idle)' || n.callFrame.functionName === '(program)') {
        idle += hits;
        continue;
      }
      self.set(name(n), (self.get(name(n)) ?? 0) + hits);
      // Charge it to the nearest function of ours up the stack
      let p: Node | undefined = n;
      while (p && !ours(p)) p = byId.get(parent.get(p.id) ?? -1);
      const k = p ? name(p) : '(outside our code)';
      mine.set(k, (mine.get(k) ?? 0) + hits);
    }
    const top = (m: Map<string, number>) =>
      [...m].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${Math.round((v / total) * 100)}% ${k}`).join(' · ');
    log.info(`cpu ${seconds}s${why ? ` (${why})` : ''}: busy ${Math.round(((total - idle) / total) * 100)}%`);
    log.info(`cpu by our function: ${top(mine)}`);
    log.info(`cpu by self time: ${top(self)}`);
  } catch (e) {
    log.warn(`profile failed: ${(e as Error).message}`);
  } finally {
    s.disconnect();
    busy = false;
  }
}
