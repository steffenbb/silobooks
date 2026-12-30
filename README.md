# Lantern Books

[![CI](https://github.com/steffenbb/lantern-books/actions/workflows/ci.yml/badge.svg)](https://github.com/steffenbb/lantern-books/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)

An audiobook and e-book app for Silo, installable on iPhone and Android as a PWA.
You sign in with your Silo account. Books stream from Silo's Audiobookshelf-compatible
endpoint, can be downloaded for offline listening, and listening progress is saved back to Silo
(and, optionally, to Lantern Track).

## Lantern suite & related projects

- **[Silo Media Server](https://github.com/Silo-Server/silo-server)**: the media server Lantern Books is built for. It holds the audiobooks, e-books, accounts and listening progress.
- **[Lantern Track](https://github.com/steffenbb/lantern-track)**: an optional companion media tracker. It is a heavily customised fork of [FuzzyGrim/Yamtrack](https://github.com/FuzzyGrim/Yamtrack), also under the AGPL-3.0. Lantern Books can sync progress, ratings and friends to it.
- **[Lantern Bridge](https://github.com/steffenbb/lantern-bridge)**: relays Silo realtime watch events to Lantern Track.
- **[Lantern TV](https://github.com/steffenbb/lantern-tv)**: TV companion app in the Lantern suite.

Lantern Books itself is **not** a fork. It is a separate app written for this ecosystem (see [Licence](#licence)).

## Features

- **Silo login** (`username` or `username#profile`). Silo tokens are kept server-side, encrypted; the browser only gets an HttpOnly session cookie.
- **Streaming that starts at once.** Audio starts from the book's file list straight away; the Silo listening session is created in the background.
- **Offline downloads.** Books are saved in resumable 4 MB chunks in the browser's Cache Storage, and a service worker serves them with Range support. Downloads pause and resume, and the app checks storage space and requests persistent storage.
- **Listening that works offline.** Positions are stored on the device and synced to Silo as local sessions when you are back online.
- **Player.** Chapter or whole-book scrubber; skip back and forward (configurable); speeds from 0.8× to 2×; bookmarks; sleep timer (time or end of chapter, with a fade-out where the browser allows it); lock-screen controls through Media Session; auto-rewind after a pause.
- **Chapters for books that have none.** Many audiobooks have no chapter markers. The server matches each book to its Audible edition by runtime (within ±1.5 %), title and narrator. It then takes the chapter list from Audnexus and keeps it only if the chapters add up to the file's length. An ISBN comes along when available.
- **Danish metadata from real Danish sources, never machine translation.** English books are linked to their Danish edition through the *Originaltitel* note in the Royal Danish Library's catalogue (national bibliography data, CC0). That gives the Danish title, publisher, year, abstract and DBC subject terms. Books with no Danish edition simply show their original metadata.
- **Free Danish audiobooks.** A free Danish shelf from lydbog.com (CC BY-SA 4.0) and LibriVox (public domain), credited on each book.
- **Local catalogue mirror.** Instant full-text search (titles, authors, narrators, series, Danish titles, accent-insensitive), browsing by genre, sorting, and a "Has a Danish edition" filter. The mirror syncs nightly. Books that disappear from Silo are marked as removed, not deleted, so progress and matches survive.
- **Danish and English UI.** Danish is the default.
- **Interface.** Ambient colour from the current cover, view-transition page animations, a drag-to-dismiss player, and haptics: vibration on Android, the Taptic switch trick on iOS 18+.

## Architecture

```
app/      Svelte 5 + Vite + Tailwind 4 PWA (no framework router; own router with View Transitions)
  public/sw.js         hand-written service worker (shell, covers, offline audio from chunks)
server/   Node 26 + Hono, TypeScript run directly by Node (type stripping), SQLite via node:sqlite
  src/abs.ts           Silo session store, token refresh, per-user rate limiting (Silo allows ~5 req/s)
  src/index.ts         auth, /api/abs/* relay (Silo has no CORS), catalogue, metadata, free shelf, static files
  src/catalog.ts       catalogue mirror + FTS5 search
  src/enrich.ts        Audible edition matching + Audnexus chapters
  src/danish.ts        Royal Danish Library SRU lookup (MARCXML)
  src/freeshelf.ts     LibriVox + lydbog.com crawler
  src/lanternTrack.ts     progress outbox for Lantern Track
```

The server relays every Silo call. This is needed because Silo's API sends no CORS headers, and because Silo redirects audio to a signed download host. The relay blocks admin endpoints.

## Configuration

Copy [`.env.example`](.env.example) to `.env` and replace all placeholder values before running.

| Variable | Default | Purpose |
| --- | --- | --- |
| `LANTERN_BOOKS_SECRET` (fallback: `SILOBOOKS_SECRET`) | none; **required in production** | Encrypts stored Silo tokens. Use 32+ random bytes, e.g. `openssl rand -hex 32`. |
| `ABS_URL` | none; **required in production** | Silo's Audiobookshelf endpoint (e.g. `https://abs.example.com`) |
| `SILO_URL` | unset | Silo's own address (API v2) for e-books (e.g. `https://silo.example.com`) |
| `LANTERN_BOOKS_PUBLIC_URL` (fallback: `BOOK_PUBLIC_URL`) | unset | Public URL of this app (used for links, User-Agent and default VAPID contact) |
| `VAPID_SUBJECT` | `LANTERN_BOOKS_PUBLIC_URL` (fallback: `BOOK_PUBLIC_URL`) or example URL | Contact URL or `mailto:` address for Web Push (VAPID) |
| `PUSH_ALLOWED_HOSTS` | unset | Extra comma-separated Web Push endpoint hostnames/suffixes allowed in addition to FCM, Mozilla, Apple and WNS (e.g. `push.example.com,*.push.example.org`) |
| `LANTERN_BOOKS_USER_AGENT` (fallback: `BOOK_USER_AGENT`) | `LanternBooks/1.0` (+ `LANTERN_BOOKS_PUBLIC_URL` (fallback: `BOOK_PUBLIC_URL`) if set) | Outbound `User-Agent` header for metadata lookups |
| `PORT` | `8080` | HTTP port |
| `DATA_DIR` | `./data` (`/data` in Docker) | SQLite database; mount a volume here |
| `SECURE_COOKIES` | `true` when `NODE_ENV=production` | Secure flag on the session cookie |
| `LANTERN_TRACK_URL`, `LANTERN_TRACK_PUBLIC_URL`, `LANTERN_TRACK_BOOK_SECRET` (fallbacks: `SILOTRACK_*`) | unset | Optional progress/ratings/friends sync with [Lantern Track](https://github.com/steffenbb/lantern-track) and e-book keys |
| `VITE_LANTERN_TRACK_URL` (fallback: `VITE_SILOTRACK_URL`) | unset | Build-time frontend link to Lantern Track (for *Find friends* / adaptation links) |
| `EBOOK_SYNC_USER` | latest signed-in reader | Silo login name whose key lists Silo's e-book library for everyone |
| `WORKER_ID`, `WORKER_API`, `WORKER_GATEWAY` | unset | Optional Cloudflare Workers AI credentials for mood tagging |
| `GOOGLE_CLOUD_PROJECT`, `TTS_GCS_BUCKET` | unset | Turn on AI-read Danish classics (Vertex AI) |
| `GOOGLE_CREDENTIALS_JSON` (secret) or `GOOGLE_APPLICATION_CREDENTIALS` | unset | Service account key for Vertex AI and the bucket |
| `GEMINI_API_KEY` (secret) | unset | Gemini API key (AI Studio): batches go there first, at the batch price. Without it, or when it runs out, Vertex AI online is used |
| `TTS_BUDGET_USD` | `10` | Hard cap on total TTS spend across both services, counted from the reported token usage |
| `TTS_MODEL`, `TTS_LOCATION`, `TTS_NARRATOR_VOICE` | `gemini-3.8-flash-tts`, `global`, `Charon` | Model, region and narrator voice |
| `TTS_BATCH_CHUNKS`, `TTS_MAX_RUNNING` | `400`, `2` | Requests per Gemini API batch job, and jobs at once |
| `TTS_ONLINE_CHUNKS`, `TTS_ONLINE_CONCURRENCY` | `24`, `4` | Chunks per Vertex AI online run, and requests in flight |
| `JOB_CATALOG`, `JOB_ENRICH`, `JOB_DANISH`, `JOB_FREE_SHELF`, `JOB_TTS`, `JOB_EBOOKS`, `JOB_MOODS` | `true` | Background jobs |
| `CATALOG_SYNC_HOUR` | `4` | Nightly sync hour (Europe/Copenhagen) |
| `ENRICH_INTERVAL_SEC`, `DANISH_INTERVAL_SEC` | `1.2`, `1.5` | Politeness delays for external APIs |

The first catalogue sync runs at startup and scales with library size. Chapter matching and Danish lookups then run slowly in the background, starting with the books people open.

## Development

```sh
npm install
npm run dev:server   # API on :8787 (set PORT=8787) — reads ../.env if present
npm run dev:app      # Vite on :5173, proxies /api to :8787
npm test             # server (node:test) + app (vitest)
npm run build        # builds app/dist, which the server serves
```

## Deploy

Prebuilt multi-arch images (`linux/amd64`, `linux/arm64`) are published to `ghcr.io/steffenbb/lantern-books:latest`:

```sh
docker pull ghcr.io/steffenbb/lantern-books:latest
```

Or build locally: `docker build -t lantern-books .` creates a single image, about 250 MB. Run it with `LANTERN_BOOKS_SECRET` (fallback: `SILOBOOKS_SECRET`) set and a volume on `/data`. The health check is `GET /healthz`.

## Known platform limits (iOS)

- Downloads only progress while the app is open (iOS has no Background Fetch for web apps).
- iOS ignores volume changes from web apps, so the sleep timer stops without a fade there.
- Haptics on iOS fire only on taps.

## Data sources and credits

- Audiobooks: Silo.
- Chapters: Audnexus, using Audible catalogue data. Only facts are cached: chapter times and titles, ASIN, ISBN.
- Danish titles, abstracts and subjects: Det Kgl. Bibliotek / DBC, CC0 for Danish-language records.
- Free Danish audiobooks: lydbog.com by Kristoffer Hunsdahl (CC BY-SA 4.0) and LibriVox volunteers (public domain).
- AI-read Danish classics: texts from Arkiv for Dansk Litteratur (Det Kgl. Bibliotek and DSL; only volumes the ADL copyright list marks *Free*) and Project Gutenberg (only works whose authors, translators and editors all died more than 70 years ago). Read by Gemini 3.8 Flash TTS (Gemini API batches, Vertex AI as fallback) and labelled as AI-read in the app.

## E-books from Silo

Silo's e-book library (API v2) sits in the same catalogue as the audiobooks (`server/src/ebooks.ts`). One reader's key (`EBOOK_SYNC_USER`) lists it for everyone: new e-books every minute, and a full pass once a day that lists them all, page by page, straight into the catalogue (it resumes where it stopped after a restart), refreshes covers and removes e-books Silo no longer has (each is checked before it goes; an e-book a reader finds gone is removed at once). Series and publisher are fetched only where they help, four at a time: for e-books by authors with audiobooks here, Danish e-books, and any e-book a reader opens. To handle very large e-book libraries smoothly, lists read from partial indexes and a `book_tags` table (author, narrator, series, genre, language) rather than scanning the catalogue.

Reading an e-book needs a Silo key with the e-book scope. Lantern Track gives new keys every reading scope Silo offers and renews older keys (at the reader's next sign-in, or at once when it keeps their Silo password); until then the e-book page says the key lacks the permission. Silo's realtime feed has no catalogue channel, so polling does the work. An e-book is a version of an audiobook when they are the same work (series and number, or the same title by a shared author, however each side spells the name, also with a marketing subtitle); otherwise it is a title of its own. E-books are regrouped on every full pass, so one joins its audiobook when that arrives later, and shares its popularity. Lists show the audiobook as a work's face unless you chose the e-book.

Readers never share keys: Lantern Track gives Lantern Books each reader's own Silo key (`POST /bridge/books/silo-key`), so the in-app reader (EPUB, paginated, themes, contents) opens only what Silo lets that reader open. The reading place is saved to Silo, so Silo's own apps agree, and sent to Lantern Track as pages like listening progress, on the same book as its audiobook. Opening one format after reading or listening further in the other continues from there, by fraction of the book.

## AI-read Danish classics

`server/src/tts/` turns public-domain Danish texts into audiobooks:

1. **Import** (monthly): `sources/adl.ts` reads the TEI volumes from `kb-dk/public-adl-text-sources`, `sources/gutenberg.ts` the Danish Project Gutenberg texts. Novels and plays become books with chapters; poems and short pieces of a volume become one collection. Plays keep their speakers.
2. **Queue**: newest books first (first publication year, then the author's death year), whole books only, while they fit in `TTS_BUDGET_USD`.
3. **Batch**: `text.ts` cuts chapters into 3,500-4,500 character chunks at paragraph or speaker boundaries (at most two speakers each); `gemini.ts` builds verbatim requests with speaker and style in `speechMetadata`. The model refuses `maxOutputTokens` on Vertex AI, so a chunk whose audio is more than 2.5 times longer than its text could take is rejected and retried instead. Chunks go to the **Gemini API** as batch jobs (JSONL uploaded to the Files API, `batches.create`), because Vertex AI has no batch mode for this TTS model. A tiny request checks the key every 6 hours; if the Gemini API refuses `speechMetadata`, text and voices are sent without it. When the Gemini API runs out (429, quota, credit or billing), **Vertex AI** takes over with online requests at twice the price (`v1beta1`, `location: global`; `v1beta` is a Gemini API name and 404s on Vertex), and the Gemini API is tried again after 6 hours.
4. **Results**: batch jobs are polled every 5 minutes and their output streamed line by line. Audio is decoded per chunk and kept as small Opus parts; when a chapter is complete, `audio.ts` stitches it with 0.6 s gaps, normalises to -16 LUFS and encodes MP3 to `gs://$TTS_GCS_BUCKET/audio/<book>/<nnn>.mp3`. Batch files and parts are deleted afterwards. Missing or failed chunks are retried, up to three times.
5. **Listen**: finished books join the free shelf (source `ai`) with `tts://` tracks, which `/api/free/audio` streams from the bucket with Range support, so playback and offline downloads work like any free book.

The service account needs **Vertex AI User** on the project and **Storage Object Admin** on the bucket. `GET /api/status` shows the queue, spend and running jobs under `tts`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Report security problems privately as described in [SECURITY.md](SECURITY.md). For questions, use [Lantern Track Discussions](https://github.com/steffenbb/lantern-track/discussions).

## Licence

Lantern Books is free software, licensed under the **[GNU Affero General Public License v3.0](LICENSE)** (`AGPL-3.0-only`), the same licence as Lantern Track and Yamtrack. If you run a modified version as a network service, you must offer its source code to its users.

This app is our own code. It follows Audiobookshelf's API behaviour but contains no Audiobookshelf code. Third-party data and content keep their own licences (see [Data sources and credits](#data-sources-and-credits)).
