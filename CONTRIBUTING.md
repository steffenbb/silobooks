# Contributing to Lantern Books

Thanks for helping out. Lantern Books is an audiobook and e-book PWA for [Silo](https://github.com/Silo-Server/silo-server) media servers, with optional sync to [Lantern Track](https://github.com/steffenbb/lantern-track).

## Before you start

- For bugs and feature ideas, open an [issue](https://github.com/steffenbb/lantern-books/issues/new/choose) first. Questions and general discussion go to [Lantern Track Discussions](https://github.com/steffenbb/lantern-track/discussions).
- **Don't report security problems in public issues.** See [SECURITY.md](SECURITY.md).
- By contributing you agree that your work is licensed under the [GNU AGPL-3.0](LICENSE), like the rest of the project.

## Setup

You need Node.js 26, the version the Docker image and CI use (any version ≥ 22.18 works for development) and npm. `ffmpeg` is needed for the TTS pipeline tests and for AI-read chapters.

```sh
git clone https://github.com/steffenbb/lantern-books.git
cd lantern-books
npm ci                 # installs both workspaces (app/ and server/) from the root lockfile
cp .env.example .env   # replace the placeholder values
```

## Development

```sh
npm run dev:server     # API (set PORT=8787); reads ../.env if present
npm run dev:app        # Vite on :5173, proxies /api to :8787
```

## Checks (the same ones CI runs)

```sh
npm --workspace server run typecheck   # tsc --noEmit
npm --workspace server run test        # node:test
npm --workspace app run check          # svelte-check
npm --workspace app run test           # vitest
npm --workspace app run build          # production build into app/dist
docker build -t lantern-books .            # optional: full image
```

`npm test` at the root runs both test suites.

## Pull requests

- Branch from `main` and keep each PR focused on one change.
- Add or update tests for behaviour you change. Never skip or disable existing tests to get CI green.
- All CI checks must pass before a PR is merged.
- Explain what you changed and why, and how you tested it. Add screenshots for UI changes.
- Take extra care with authentication, session cookies, stored Silo tokens and the `/api/abs/*` relay. These areas are security-sensitive.
- Don't commit secrets, `.env` files or real server URLs and credentials.
- Use clear commit messages. [Conventional Commits](https://www.conventionalcommits.org/) prefixes (`feat:`, `fix:`, `chore:` …) are welcome.

## Code of Conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).
