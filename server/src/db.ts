import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { config } from './config.ts';

const lanternDb = join(config.dataDir, 'lantern-books.db');
const legacyDb = join(config.dataDir, 'silobooks.db');
export const db = new DatabaseSync(existsSync(lanternDb) || !existsSync(legacyDb) ? lanternDb : legacyDb);
db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA cache_size = -32000; PRAGMA temp_store = MEMORY;');

const migrations: string[] = [
  // 1: sessions, catalogue, enrichment, danish, free shelf
  `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    abs_user_id TEXT NOT NULL,
    username TEXT NOT NULL,
    access_token TEXT NOT NULL,
    refresh_token TEXT,
    default_library_id TEXT,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(abs_user_id);

  CREATE TABLE books (
    id TEXT PRIMARY KEY,
    library_id TEXT NOT NULL,
    title TEXT NOT NULL,
    subtitle TEXT,
    author TEXT,
    narrator TEXT,
    series TEXT,
    genres TEXT,
    published_year TEXT,
    publisher TEXT,
    language TEXT,
    description TEXT,
    duration REAL,
    size INTEGER,
    num_files INTEGER,
    added_at INTEGER,
    updated_at INTEGER,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    removed_at INTEGER
  );
  CREATE INDEX books_added ON books(added_at DESC);
  CREATE INDEX books_removed ON books(removed_at);
  CREATE VIRTUAL TABLE books_fts USING fts5(
    book_id UNINDEXED, title, subtitle, author, narrator, series, danish_title,
    tokenize='unicode61 remove_diacritics 2', prefix='2 3'
  );

  CREATE TABLE enrichment (
    book_id TEXT PRIMARY KEY,
    status TEXT NOT NULL,            -- matched | probable | nomatch | error
    asin TEXT,
    region TEXT,
    isbn TEXT,
    audible_runtime_min INTEGER,
    duration_diff_sec REAL,
    confidence REAL,
    reason TEXT,
    chapters TEXT,                   -- JSON [{start,end,title}]
    chapters_accurate INTEGER,
    checked_at INTEGER NOT NULL,
    retry_after INTEGER
  );
  CREATE INDEX enrichment_retry ON enrichment(retry_after);

  CREATE TABLE danish (
    book_id TEXT PRIMARY KEY,
    status TEXT NOT NULL,            -- found | none | error
    title TEXT,
    publisher TEXT,
    year TEXT,
    abstract TEXT,
    subjects TEXT,                   -- JSON string[]
    faust TEXT,
    checked_at INTEGER NOT NULL,
    retry_after INTEGER
  );

  CREATE TABLE priority (
    book_id TEXT PRIMARY KEY,
    score INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE free_books (
    id TEXT PRIMARY KEY,             -- e.g. librivox:1030, lydbog:Candide
    source TEXT NOT NULL,
    title TEXT NOT NULL,
    author TEXT,
    reader TEXT,
    description TEXT,
    cover_url TEXT,
    page_url TEXT,
    license TEXT NOT NULL,
    duration REAL,
    tracks TEXT NOT NULL,            -- JSON [{title,url,duration}]
    updated_at INTEGER NOT NULL,
    removed_at INTEGER
  );

  CREATE TABLE free_progress (
    abs_user_id TEXT NOT NULL,
    book_id TEXT NOT NULL,
    track INTEGER NOT NULL,
    position REAL NOT NULL,
    finished INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (abs_user_id, book_id)
  );

  CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `,
  // 2: Lantern Track progress sync outbox
  `
  CREATE TABLE th_sync (
    abs_user_id TEXT NOT NULL,
    book_id TEXT NOT NULL,
    progress REAL NOT NULL,
    finished INTEGER NOT NULL,
    current_time REAL NOT NULL,
    updated_at INTEGER NOT NULL,
    sent_at INTEGER,
    last_error TEXT,
    PRIMARY KEY (abs_user_id, book_id)
  );
  `,
  // 3: key the search index on books.rowid (deleting by an UNINDEXED column scanned the whole index)
  `
  DROP TABLE books_fts;
  CREATE VIRTUAL TABLE books_fts USING fts5(
    book_id UNINDEXED, title, subtitle, author, narrator, series, danish_title,
    tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3'
  );
  INSERT INTO books_fts (rowid, book_id, title, subtitle, author, narrator, series, danish_title)
    SELECT b.rowid, b.id, b.title, b.subtitle, b.author, b.narrator, b.series, d.title
    FROM books b LEFT JOIN danish d ON d.book_id = b.id AND d.status = 'found';
  `,
  // 4: versions of the same work, and series order (columns are filled by works.ts)
  `
  ALTER TABLE books ADD COLUMN work_key TEXT;
  ALTER TABLE books ADD COLUMN series_name TEXT;
  ALTER TABLE books ADD COLUMN series_seq REAL;
  CREATE INDEX books_work ON books(work_key);
  CREATE INDEX books_series ON books(series_name, series_seq);
  CREATE TABLE version_pref (
    abs_user_id TEXT NOT NULL,
    work_key TEXT NOT NULL,
    book_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (abs_user_id, work_key)
  );
  `,
  // 5: popularity signals (see popularity.ts); books.popularity is the best score among a work's versions
  `
  CREATE TABLE popularity (
    book_id TEXT PRIMARY KEY,
    audible_ratings INTEGER,
    audible_avg REAL,
    audible_at INTEGER,
    ol_readers INTEGER,
    ol_at INTEGER,
    apple_dk_rank INTEGER,
    apple_at INTEGER,
    trending_rank INTEGER,
    trending_at INTEGER,
    score REAL NOT NULL DEFAULT 0
  );
  CREATE INDEX popularity_apple ON popularity(apple_dk_rank);
  CREATE INDEX popularity_trending ON popularity(trending_rank);
  CREATE INDEX popularity_audible ON popularity(audible_ratings);
  ALTER TABLE books ADD COLUMN popularity REAL NOT NULL DEFAULT 0;
  CREATE INDEX books_popularity ON books(popularity DESC);
  `,
  // 6: AI-read Danish classics (tts/): texts from free sources, synthesized in Vertex AI batch jobs
  `
  CREATE TABLE tts_works (
    id TEXT PRIMARY KEY,               -- e.g. adl:aakjaer06val:workid98027, gutenberg:10686
    source TEXT NOT NULL,              -- adl | gutenberg
    title TEXT NOT NULL,
    author TEXT,
    author_died INTEGER,
    published INTEGER,                 -- first publication year when known; newest first
    license TEXT NOT NULL,
    page_url TEXT,
    description TEXT,
    chapters TEXT NOT NULL,            -- JSON [{title, segments:[{speaker?, text}]}]
    chars INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'new',-- new | queued | stitching | done | failed | skipped
    error TEXT,
    cost_usd REAL NOT NULL DEFAULT 0,
    added_at INTEGER NOT NULL,
    done_at INTEGER
  );
  CREATE INDEX tts_works_queue ON tts_works(status, published DESC, author_died DESC);
  CREATE TABLE tts_chunks (
    work_id TEXT NOT NULL,
    chapter INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    request TEXT NOT NULL,             -- JSON GenerateContentRequest for the batch file
    chars INTEGER NOT NULL,
    batch_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending', -- pending | sent | done | failed
    attempts INTEGER NOT NULL DEFAULT 0,
    audio_tokens INTEGER,
    error TEXT,
    PRIMARY KEY (work_id, chapter, seq)
  );
  CREATE INDEX tts_chunks_batch ON tts_chunks(batch_id);
  CREATE TABLE tts_tracks (
    work_id TEXT NOT NULL,
    chapter INTEGER NOT NULL,
    object TEXT NOT NULL,              -- GCS object of the chapter MP3
    seconds REAL NOT NULL,
    bytes INTEGER NOT NULL,
    PRIMARY KEY (work_id, chapter)
  );
  CREATE TABLE tts_batches (
    id TEXT PRIMARY KEY,               -- our id, also the GCS folder
    job_name TEXT,                     -- Vertex batch job resource name
    state TEXT NOT NULL,
    chunks INTEGER NOT NULL,
    est_usd REAL NOT NULL,
    cost_usd REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    error TEXT
  );
  `,
  // 7: batches can run on the Gemini API (batch) or Vertex AI (online requests).
  `
  ALTER TABLE tts_batches ADD COLUMN provider TEXT NOT NULL DEFAULT 'vertex';
  ALTER TABLE tts_batches ADD COLUMN input_ref TEXT;
  DELETE FROM kv WHERE k = 'tts.pauseUntil';
  `,
  // 8: e-books from Silo's e-book library live beside the audiobooks, grouped into the same works.
  `
  ALTER TABLE books ADD COLUMN format TEXT NOT NULL DEFAULT 'audio';
  ALTER TABLE books ADD COLUMN cover_url TEXT;
  CREATE INDEX books_format ON books(format, removed_at);
  CREATE TABLE ebook_progress (
    abs_user_id TEXT NOT NULL,
    book_id TEXT NOT NULL,
    file_id TEXT,
    location TEXT,
    progress REAL NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (abs_user_id, book_id)
  );
  `,
  // 9: e-books are listed first and their details (series, publisher) fetched afterwards.
  `
  ALTER TABLE books ADD COLUMN detail_at INTEGER;
  UPDATE books SET detail_at = last_seen_at WHERE format = 'ebook';
  `,
  // 10: who each Silo user is, kept past their sessions (Lantern Track updates still go out after a sign-out).
  `
  CREATE TABLE known_readers (abs_user_id TEXT PRIMARY KEY, username TEXT NOT NULL, seen_at INTEGER NOT NULL);
  INSERT OR IGNORE INTO known_readers (abs_user_id, username, seen_at) SELECT abs_user_id, max(username), max(last_seen_at) FROM sessions GROUP BY abs_user_id;
  `,
  // 11: authors, series and narrators a reader follows; their "want to read" list (sent to Lantern Track as Planned).
  `
  CREATE TABLE follows (
    abs_user_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('author', 'series', 'narrator')),
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    seen_at INTEGER NOT NULL,
    PRIMARY KEY (abs_user_id, kind, name)
  );
  CREATE TABLE wishlist (
    abs_user_id TEXT NOT NULL,
    book_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (abs_user_id, book_id)
  );
  CREATE TABLE th_plan (
    abs_user_id TEXT NOT NULL,
    book_id TEXT NOT NULL,
    planned INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    sent_at INTEGER,
    last_error TEXT,
    PRIMARY KEY (abs_user_id, book_id)
  );
  `,
  // 12: e-book details are fetched only where they help (an audiobook author, a Danish e-book, a page
  // someone opened): hundreds of thousands of e-books, one request each, is days of Silo's time.
  `
  ALTER TABLE books ADD COLUMN detail_want INTEGER;
  CREATE INDEX books_detail_todo ON books(detail_want) WHERE detail_want IS NOT NULL AND detail_at IS NULL;
  `,
  // 13: a catalogue of a million books. Lists read the live books in their order straight from an index
  // (the old removed_at index matched nearly every row, so each list sorted them all), and authors,
  // narrators, series, genres and languages are looked up in book_tags instead of scanning every book.
  `
  DROP INDEX IF EXISTS books_removed;
  CREATE INDEX books_gone ON books(removed_at) WHERE removed_at IS NOT NULL;
  CREATE INDEX books_live_added ON books(added_at DESC) WHERE removed_at IS NULL;
  CREATE INDEX books_live_pop ON books(popularity DESC, added_at DESC) WHERE removed_at IS NULL;
  CREATE INDEX books_live_fmt_added ON books(format, added_at DESC) WHERE removed_at IS NULL;
  CREATE INDEX books_live_fmt_pop ON books(format, popularity DESC, added_at DESC) WHERE removed_at IS NULL;
  CREATE INDEX books_live_title ON books(title COLLATE NOCASE) WHERE removed_at IS NULL;
  CREATE TABLE book_tags (
    kind TEXT NOT NULL,  -- a author key, n narrator key, s series name, g genre, l language (lower case)
    value TEXT NOT NULL,
    book INTEGER NOT NULL, -- books.rowid (as books_fts uses it)
    PRIMARY KEY (kind, value, book)
  ) WITHOUT ROWID;
  CREATE INDEX book_tags_book ON book_tags(book);
  `,
  // 14: each reader's own Silo login session (refresh token, sealed), for what API keys may not do: reading e-book files.
  `
  CREATE TABLE silo_sessions (
    abs_user_id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    refresh_token TEXT NOT NULL,
    access_token TEXT,
    access_until INTEGER NOT NULL DEFAULT 0,
    profile_id TEXT,
    updated_at INTEGER NOT NULL
  );
  `,
  // 15: the name a reader signs in with (Silo's ABS side reports a display name instead, which Silo's own login refuses).
  `ALTER TABLE known_readers ADD COLUMN login_name TEXT;`,
  // 16: books a reader took off "Continue" (until they play or read on), and more about the free Danish books.
  `CREATE TABLE continue_hidden (
    abs_user_id TEXT NOT NULL,
    book_id TEXT NOT NULL,
    hidden_at INTEGER NOT NULL,
    PRIMARY KEY (abs_user_id, book_id)
  );
  CREATE TABLE free_meta (
    book_id TEXT PRIMARY KEY,
    year INTEGER,
    cover_url TEXT,
    subjects TEXT,
    author_bio TEXT,
    author_url TEXT,
    looked_at INTEGER NOT NULL
  );`,
  // 17: time spent reading e-books and listening to the free books, per reader and day (Silo counts its own audiobooks).
  `CREATE TABLE activity_days (
    abs_user_id TEXT NOT NULL,
    day TEXT NOT NULL,
    kind TEXT NOT NULL,
    seconds INTEGER NOT NULL,
    PRIMARY KEY (abs_user_id, day, kind)
  );`,
  // 18: the removal check asked Silo's audiobook side about e-books too (they share a work's popularity), and
  // marked every e-book that had joined an audiobook removed. Bring them back; the e-book crawl removes the truly gone.
  `UPDATE books SET removed_at = NULL WHERE format = 'ebook' AND removed_at IS NOT NULL AND popularity > 0;`,
  // 19: push notifications: each device a reader turned them on for, and when they were last told about new books.
  `
  CREATE TABLE push_subs (
    endpoint TEXT PRIMARY KEY,
    abs_user_id TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    lang TEXT NOT NULL DEFAULT 'da',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX push_subs_user ON push_subs(abs_user_id);
  CREATE TABLE push_state (
    abs_user_id TEXT PRIMARY KEY,
    follows_at INTEGER NOT NULL
  );
  `,
  // 20: the lookup jobs take the most wanted book first; without this each pick sorted the whole table.
  `
  CREATE INDEX priority_score ON priority(score DESC, updated_at DESC);
  `,
  // 21: Lantern Track integration. Mood tags per work in Lantern Track's keys (from genres and Gemini), the
  // films and series made from books (Lantern Track matches them), and authors/narrators who are TMDB people.
  `
  CREATE TABLE work_tags (
    work_key TEXT NOT NULL,
    tag TEXT NOT NULL,
    weight REAL NOT NULL,
    source TEXT NOT NULL,          -- genre | ai
    PRIMARY KEY (work_key, tag, source)
  ) WITHOUT ROWID;
  CREATE INDEX work_tags_tag ON work_tags(tag, weight DESC);
  CREATE TABLE work_tags_ai (work_key TEXT PRIMARY KEY, done_at INTEGER NOT NULL, ok INTEGER NOT NULL);
  CREATE TABLE adaptations (
    work_key TEXT NOT NULL,
    tmdb_id INTEGER NOT NULL,
    kind TEXT NOT NULL,            -- movie | tv
    title TEXT NOT NULL,
    year INTEGER,
    poster TEXT,
    in_silo INTEGER NOT NULL DEFAULT 0,
    url TEXT,
    confidence REAL NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (work_key, tmdb_id, kind)
  );
  CREATE INDEX adaptations_tmdb ON adaptations(tmdb_id, kind);
  CREATE TABLE people_links (
    name_key TEXT PRIMARY KEY,     -- authorKeys() form of the name
    name TEXT NOT NULL,
    tmdb_id INTEGER NOT NULL,
    image TEXT,
    url TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE th_ratings (
    abs_user_id TEXT NOT NULL,
    book_id TEXT NOT NULL,
    score REAL,
    updated_at INTEGER NOT NULL,
    sent_at INTEGER,
    PRIMARY KEY (abs_user_id, book_id)
  );
  `,
  // 22: send everyone's current progress and wishes to Lantern Track once more, so it learns our book ids
  // (it answers recommendations, scores and finished books with them). Unchanged progress is a no-op there.
  `
  UPDATE th_sync SET sent_at = NULL WHERE progress > 0 OR finished = 1;
  UPDATE th_plan SET sent_at = NULL WHERE planned = 1;
  `,
  // 23: partial indexes for Discover sorts (author, year, duration), unsent sync queues, and TTS status
  `
  CREATE INDEX IF NOT EXISTS books_live_author ON books(author COLLATE NOCASE, title COLLATE NOCASE) WHERE removed_at IS NULL;
  CREATE INDEX IF NOT EXISTS books_live_year ON books(published_year DESC) WHERE removed_at IS NULL;
  CREATE INDEX IF NOT EXISTS books_live_duration ON books(duration DESC) WHERE removed_at IS NULL;
  CREATE INDEX IF NOT EXISTS th_sync_unsent ON th_sync(updated_at) WHERE sent_at IS NULL;
  CREATE INDEX IF NOT EXISTS th_plan_unsent ON th_plan(updated_at) WHERE sent_at IS NULL;
  CREATE INDEX IF NOT EXISTS th_ratings_unsent ON th_ratings(abs_user_id) WHERE sent_at IS NULL;
  CREATE INDEX IF NOT EXISTS tts_chunks_status ON tts_chunks(status, work_id, chapter, seq);
  `,
];

db.exec('CREATE TABLE IF NOT EXISTS schema_version (v INTEGER NOT NULL)');
const row = db.prepare('SELECT v FROM schema_version').get() as { v: number } | undefined;
let version = row?.v ?? 0;
if (!row) db.prepare('INSERT INTO schema_version (v) VALUES (0)').run();
while (version < migrations.length) {
  db.exec('BEGIN');
  try {
    db.exec(migrations[version]!);
    version += 1;
    db.prepare('UPDATE schema_version SET v = ?').run(version);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
// Fresh statistics for the query planner (cheap; only tables that changed a lot are analysed).
db.exec('PRAGMA analysis_limit = 1000; PRAGMA optimize = 0x10002;');
// Sessions nobody has used for half a year (the cookie has expired too).
db.prepare('DELETE FROM sessions WHERE last_seen_at < ?').run(Date.now() - 181 * 86400_000);

export function kvGet(k: string): string | undefined {
  return (db.prepare('SELECT v FROM kv WHERE k = ?').get(k) as { v: string } | undefined)?.v;
}
export function kvSet(k: string, v: string) {
  db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
}

export function tx<T>(fn: () => T): T {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
