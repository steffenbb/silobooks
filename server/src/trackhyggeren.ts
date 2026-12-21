/**
 * Optional: push audiobook progress to TrackHyggeren (our Yamtrack fork) so books
 * show up as "In progress"/"Completed" there. The server side lives in TrackHyggeren
 * at POST {TRACKHYGGEREN_URL}/bridge/books/progress, authenticated with a shared secret.
 * Updates are queued in `th_sync` and retried, so nothing is lost while either side is down.
 */
import { config } from './config.ts';
import { db } from './db.ts';
import { logger } from './log.ts';
import { thFetch } from './th.ts';
import { sleep } from './util.ts';

const log = logger('trackhyggeren');

export function queueProgress(absUserId: string, bookId: string, p: { progress: number; isFinished: boolean; currentTime: number }) {
  // Starting any version of a book takes the work off the reader's wish list.
  if (p.progress > 0 || p.currentTime > 0) {
    db.prepare(
      `DELETE FROM wishlist WHERE abs_user_id = ? AND book_id IN (
         SELECT v.id FROM books b JOIN books v ON v.work_key = b.work_key WHERE b.id = ? UNION SELECT ?)`,
    ).run(absUserId, bookId, bookId);
  }
  db.prepare(
    `INSERT INTO th_sync (abs_user_id, book_id, progress, finished, current_time, updated_at, sent_at, last_error)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
     ON CONFLICT(abs_user_id, book_id) DO UPDATE SET progress = excluded.progress, finished = excluded.finished,
       current_time = excluded.current_time, updated_at = excluded.updated_at, sent_at = NULL`,
  ).run(absUserId, bookId, Math.max(0, Math.min(1, p.progress)), p.isFinished ? 1 : 0, p.currentTime, Date.now());
}

interface Pending {
  abs_user_id: string;
  book_id: string;
  progress: number;
  finished: number;
  current_time: number;
  updated_at: number;
}

async function flush() {
  // Send at most one update per book per 5 minutes unless it is a finish.
  const rows = db
    .prepare(
      `SELECT t.*, coalesce(s.username, u.username) username FROM th_sync t
       LEFT JOIN (SELECT abs_user_id, max(username) username FROM sessions GROUP BY abs_user_id) s USING (abs_user_id)
       LEFT JOIN known_readers u USING (abs_user_id)
       WHERE t.sent_at IS NULL AND (t.finished = 1 OR t.updated_at < ?) ORDER BY t.updated_at ASC LIMIT 50`,
    )
    .all(Date.now() - 5 * 60_000) as unknown as (Pending & { username: string | null })[];
  for (const r of rows) {
    if (!r.username) continue; // never signed in here since this was kept: nobody to send it for
    const book = bookPayload(r.book_id);
    if (!book) continue;
    try {
      const res = await post('/bridge/books/progress', {
        silo_username: r.username,
        book,
        progress: r.progress,
        finished: !!r.finished,
        current_time: r.current_time,
        updated_at: r.updated_at,
      });
      if (!res.ok) {
        const msg = `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`;
        // TrackHyggeren refused this one update (not a hiccup): note it and go on with the rest.
        if (refusal(res.status)) {
          db.prepare('UPDATE th_sync SET sent_at = ?, last_error = ? WHERE abs_user_id = ? AND book_id = ? AND updated_at = ?').run(Date.now(), msg.slice(0, 300), r.abs_user_id, r.book_id, r.updated_at);
          log.warn(`TrackHyggeren refused ${book.id}: ${msg}`);
          continue;
        }
        throw new Error(msg);
      }
      db.prepare('UPDATE th_sync SET sent_at = ?, last_error = NULL WHERE abs_user_id = ? AND book_id = ? AND updated_at = ?').run(Date.now(), r.abs_user_id, r.book_id, r.updated_at);
    } catch (err) {
      db.prepare('UPDATE th_sync SET last_error = ? WHERE abs_user_id = ? AND book_id = ?').run(String(err).slice(0, 300), r.abs_user_id, r.book_id);
      log.warn(`send failed for ${r.book_id}`, err);
      return; // back off; retry next round
    }
  }
}

const refusal = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 429;

function post(path: string, body: unknown) {
  return thFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), timeoutMs: 30_000 });
}

/** The book as TrackHyggeren knows it: an e-book is reported as its audiobook when there is one (one book there). */
export function bookPayload(bookId: string) {
  const sameWork = db
    .prepare(
      `SELECT a.id FROM books e JOIN books a ON a.work_key = e.work_key AND +a.format = 'audio' AND +a.removed_at IS NULL
       WHERE e.id = ? AND e.format = 'ebook' ORDER BY a.popularity DESC LIMIT 1`,
    )
    .get(bookId) as { id: string } | undefined;
  const reportId = sameWork?.id ?? bookId;
  const b = db.prepare('SELECT title, author, narrator, published_year, duration FROM books WHERE id = ?').get(reportId) as
    | { title: string; author: string | null; narrator: string | null; published_year: string | null; duration: number | null }
    | undefined;
  if (!b) return freePayload(bookId);
  const e = db.prepare('SELECT isbn, asin FROM enrichment WHERE book_id = ?').get(reportId) as { isbn: string | null; asin: string | null } | undefined;
  return { id: reportId, title: b.title, author: b.author, narrator: b.narrator, year: b.published_year, duration: b.duration, isbn: e?.isbn ?? null, asin: e?.asin ?? null };
}

/** A free Danish book (LibriVox, lydbog.com or AI-read): TrackHyggeren matches it by title and author. */
function freePayload(bookId: string) {
  const f = db
    .prepare(
      `SELECT f.title, f.author, f.reader, f.duration, coalesce(w.published, m.year) year FROM free_books f
       LEFT JOIN free_meta m ON m.book_id = f.id LEFT JOIN tts_works w ON f.source = 'ai' AND w.id = substr(f.id, 4) WHERE f.id = ?`,
    )
    .get(bookId) as { title: string; author: string | null; reader: string | null; duration: number | null; year: number | null } | undefined;
  if (!f) return null;
  return { id: bookId, title: f.title, author: f.author, narrator: f.reader === 'AI-stemme' ? null : f.reader, year: f.year ? String(f.year) : null, duration: f.duration, isbn: null, asin: null };
}

/** "Want to read" changes, as Planned in TrackHyggeren (it never downgrades a book already started). */
async function flushPlans() {
  const rows = db
    .prepare(
      `SELECT t.abs_user_id, t.book_id, t.planned, t.updated_at, coalesce(s.username, u.username) username FROM th_plan t
       LEFT JOIN (SELECT abs_user_id, max(username) username FROM sessions GROUP BY abs_user_id) s USING (abs_user_id)
       LEFT JOIN known_readers u USING (abs_user_id)
       WHERE t.sent_at IS NULL ORDER BY t.updated_at ASC LIMIT 50`,
    )
    .all() as { abs_user_id: string; book_id: string; planned: number; updated_at: number; username: string | null }[];
  for (const r of rows) {
    const book = bookPayload(r.book_id);
    const done = (err: string | null) =>
      db.prepare('UPDATE th_plan SET sent_at = ?, last_error = ? WHERE abs_user_id = ? AND book_id = ? AND updated_at = ?').run(Date.now(), err, r.abs_user_id, r.book_id, r.updated_at);
    if (!r.username || !book) {
      done('nobody or no book');
      continue;
    }
    try {
      const res = await post('/bridge/books/plan', { silo_username: r.username, book, planned: !!r.planned });
      if (!res.ok) {
        const msg = `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`;
        if (refusal(res.status)) {
          done(msg.slice(0, 300));
          log.warn(`TrackHyggeren refused plan for ${book.id}: ${msg}`);
          continue;
        }
        throw new Error(msg);
      }
      done(null);
    } catch (err) {
      db.prepare('UPDATE th_plan SET last_error = ? WHERE abs_user_id = ? AND book_id = ?').run(String(err).slice(0, 300), r.abs_user_id, r.book_id);
      log.warn(`plan send failed for ${r.book_id}`, err);
      return;
    }
  }
}

export function startTrackhyggerenJob() {
  if (!config.jobs.trackhyggeren || !config.trackhyggerenUrl || !config.trackhyggerenSecret) {
    log.info('TrackHyggeren sync disabled (TRACKHYGGEREN_URL / TRACKHYGGEREN_BOOK_SECRET not set)');
    return;
  }
  (async () => {
    for (;;) {
      await flush().catch((e) => log.error('flush crashed', e));
      await flushPlans().catch((e) => log.error('plan flush crashed', e));
      await sleep(60_000);
    }
  })();
}

export function trackhyggerenStatus() {
  const r = db.prepare('SELECT count(*) total, sum(sent_at IS NULL) pending, max(last_error) err FROM th_sync').get() as { total: number; pending: number | null; err: string | null };
  return { enabled: !!(config.trackhyggerenUrl && config.trackhyggerenSecret), total: r.total, pending: r.pending ?? 0, lastError: r.err };
}
