// What a reader keeps: authors, series and narrators they follow, and books they
// want to read or listen to (sent to TrackHyggeren as Planned).

import { db } from './db.ts';
import { getBooks, toCard, whoCondition, LIST_COLS, LIST_FROM, type BookRow } from './catalog.ts';
import { collapseVersions } from './works.ts';

export type FollowKind = 'author' | 'series' | 'narrator';
export const FOLLOW_KINDS: FollowKind[] = ['author', 'series', 'narrator'];

export function follows(userId: string) {
  return db.prepare('SELECT kind, name, created_at, seen_at FROM follows WHERE abs_user_id = ? ORDER BY created_at DESC').all(userId) as {
    kind: FollowKind;
    name: string;
    created_at: number;
    seen_at: number;
  }[];
}

export function isFollowing(userId: string, kind: FollowKind, name: string) {
  return !!db.prepare('SELECT 1 FROM follows WHERE abs_user_id = ? AND kind = ? AND name = ?').get(userId, kind, name);
}

export function follow(userId: string, kind: FollowKind, name: string, on: boolean) {
  if (on) {
    const now = Date.now();
    db.prepare('INSERT OR IGNORE INTO follows (abs_user_id, kind, name, created_at, seen_at) VALUES (?, ?, ?, ?, ?)').run(userId, kind, name, now, now);
  } else db.prepare('DELETE FROM follows WHERE abs_user_id = ? AND kind = ? AND name = ?').run(userId, kind, name);
}

/**
 * Books added in the last 30 days by anyone the reader follows, newest first;
 * `fresh` marks those added since they last looked.
 */
export function followedNew(userId: string, limit = 40) {
  const out = new Map<string, ReturnType<typeof toCard> & { because: { kind: FollowKind; name: string }; fresh: boolean }>();
  const floor = Date.now() - 30 * 86400_000;
  for (const f of follows(userId)) {
    const [cond, args] = whoCondition(f.kind, f.name);
    const rows = db
      .prepare(`SELECT ${LIST_COLS} FROM ${LIST_FROM} WHERE b.removed_at IS NULL AND b.added_at > ? AND ${cond} ORDER BY b.added_at DESC LIMIT 30`)
      .all(floor, ...args) as unknown as BookRow[];
    for (const r of rows) if (!out.has(r.id)) out.set(r.id, { ...toCard(r), because: { kind: f.kind, name: f.name }, fresh: (r.added_at ?? 0) > f.seen_at });
  }
  const cards = [...out.values()].sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0));
  return collapseVersions(cards, userId).slice(0, limit);
}

export function markFollowsSeen(userId: string) {
  db.prepare('UPDATE follows SET seen_at = ? WHERE abs_user_id = ?').run(Date.now(), userId);
}

// ---------------- want to read ----------------

export function wishlist(userId: string) {
  const ids = db.prepare('SELECT book_id FROM wishlist WHERE abs_user_id = ? ORDER BY created_at DESC').all(userId) as { book_id: string }[];
  const byId = getBooks(ids.map((r) => r.book_id));
  return ids.map((r) => byId.get(r.book_id)).filter((b): b is NonNullable<typeof b> => !!b && !b.removed);
}

export function inWishlist(userId: string, bookId: string) {
  return !!db.prepare('SELECT 1 FROM wishlist WHERE abs_user_id = ? AND book_id = ?').get(userId, bookId);
}

export function setWish(userId: string, bookId: string, on: boolean) {
  const now = Date.now();
  if (on) db.prepare('INSERT OR IGNORE INTO wishlist (abs_user_id, book_id, created_at) VALUES (?, ?, ?)').run(userId, bookId, now);
  else db.prepare('DELETE FROM wishlist WHERE abs_user_id = ? AND book_id = ?').run(userId, bookId);
  // TrackHyggeren hears about it on its next round.
  db.prepare(
    `INSERT INTO th_plan (abs_user_id, book_id, planned, updated_at, sent_at, last_error) VALUES (?, ?, ?, ?, NULL, NULL)
     ON CONFLICT(abs_user_id, book_id) DO UPDATE SET planned = excluded.planned, updated_at = excluded.updated_at, sent_at = NULL`,
  ).run(userId, bookId, on ? 1 : 0, now);
}

/** Starting a book takes it off the list. */
export function dropWishOnStart(userId: string, bookId: string) {
  db.prepare('DELETE FROM wishlist WHERE abs_user_id = ? AND book_id = ?').run(userId, bookId);
}
