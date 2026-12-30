# Security Policy

## Reporting a vulnerability

Please **don't** open a public issue for security problems.

Report them privately through GitHub's private vulnerability reporting:
**<https://github.com/steffenbb/lantern-books/security/advisories/new>**

Include what you found, how to reproduce it, and the impact you expect. We'll confirm the report, keep you updated and credit you in the advisory if you like.

## Supported versions

Only the latest `main` branch (and images built from it) gets security fixes.

## Security-sensitive areas

Take particular care with these areas, in reports and in contributions:

- **Sessions and tokens.** Silo tokens are stored server-side, encrypted with `LANTERN_BOOKS_SECRET` (or `SILOBOOKS_SECRET`). The browser only gets an HttpOnly session cookie. Problems here include token leakage, weak encryption, session fixation and cookie flags (`Secure`, `SameSite`).
- **The Silo relay (`/api/abs/*`).** The relay must keep blocking admin endpoints and must not become an open proxy (SSRF).
- **Lantern Track bridge.** Per-reader Silo keys and `LANTERN_TRACK_BOOK_SECRET` (or `SILOTRACK_BOOK_SECRET`).
- **Web Push.** VAPID keys and the push endpoint allowlist.
- **Secrets in configuration.** `LANTERN_BOOKS_SECRET` (or `SILOBOOKS_SECRET`), `GEMINI_API_KEY`, Google credentials and Cloudflare Workers AI credentials.

Related projects have their own policies: [Lantern Track](https://github.com/steffenbb/lantern-track) and [Silo](https://github.com/Silo-Server/silo-server).
