import type { StatementSync } from 'node:sqlite';
import { db } from './db.ts';

const maxRow = db.prepare('SELECT max(rowid) m FROM books');
const STEP = 2000;

/**
 * Books still waiting for a background lookup, newest first, without sorting the whole
 * table for every pick: `range` is asked about 2000 rowids at a time (lo, hi, now) and
 * returns `{ id, first }` for the books in that stretch that need one. Rows with `first`
 * set go ahead of the rest. The walk yields between steps, so requests are answered meanwhile.
 */
export function scanQueue(range: StatementSync, cap = 300) {
  let queue: string[] = [];
  let filled = 0;
  async function refill() {
    const now = Date.now();
    const first: string[] = [];
    const rest: string[] = [];
    let hi = (maxRow.get() as { m: number | null }).m ?? 0;
    for (; hi > 0 && first.length < cap; hi -= STEP) {
      for (const r of range.all(hi - STEP, hi, now) as { id: string; first: number | null }[]) {
        const list = r.first ? first : rest;
        if (list.length < cap) list.push(r.id);
      }
      await new Promise((r) => setImmediate(r));
    }
    queue = [...first, ...rest].slice(0, cap);
    filled = Date.now();
  }
  return {
    /** The next book, or null when nothing waits. */
    async next(): Promise<string | null> {
      // Refilled when empty, and every hour so new books are not stuck behind an old list.
      if (!queue.length || Date.now() - filled > 3600_000) await refill();
      return queue.shift() ?? null;
    },
  };
}
