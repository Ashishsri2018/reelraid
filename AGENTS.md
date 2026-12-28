# AGENTS.md

Reelraid — self-hosted movie/series streaming site. Node 22.5+ ESM, Express 5, built-in `node:sqlite`, no bundler or build step.

## Commands

- `npm install`
- `npm start` — `node --no-warnings server/index.js`
- `npm run dev` — same with `--watch`
- `npm run seed` — seed providers + demo catalog without starting the server
- `npm test` — all 10 suites (`node --test tests/*.test.mjs`, ~15 s)
- Single suite: `node --no-warnings --test tests/proxy.test.mjs`
- Single test: `node --no-warnings --test --test-name-pattern='pattern' tests/proxy.test.mjs`
- `--no-warnings` hides Node's `node:sqlite` experimental warning.
- No lint, typecheck, formatter, or CI config exists.

## Runtime and config

- `server/config.js` runs on import: reads root `.env` (real env vars win), resolves relative `DATA_DIR` against repo root, and creates `data/secret.key` + `data/admin-token.txt` if unset/absent. Set env vars before importing any `server/*` module.
- `server/db.js` opens SQLite at import. Schema and inline migrations (column checks + `ALTER TABLE`) live there; there is no migration framework.
- `.env` and `data/` are local runtime state (gitignored); never commit. Tests use temp `DATA_DIR`s.
- Empty `TMDB_API_KEY=` / `TMDB_READ_TOKEN=` explicitly disables TMDB; without credentials only the demo catalog is served.
- `ffprobe` is optional: without it `checkStream()` falls back to container/content-type checks.

## Architecture

- Entry: `server/index.js` (`startServer`, disables request timeout for long video). App wiring, CSP/security headers, static files, SPA fallback, and error handler: `server/app.js`. Routes: `server/routes/api.js` (public) and `server/routes/admin.js` (bearer token).
- Errors use `ApiError` and return `{ "error": { "code", "message" } }`; JSON bodies are capped at 128 KB.
- Frontend is a no-build vanilla JS SPA in `public/` (`index.html`, `css/app.css`, `js/{app,api,ui,views,player,admin,prefs,settings,stremio}.js`). `/vendor/hls.min.js` is served directly from `node_modules/hls.js/dist/` by `server/app.js`; no copy step.
- CSP is strict for scripts/frames (`script-src 'self'`, no inline scripts or `unsafe-eval`; `frame-src https:`; `frame-ancestors 'self'`). Connect/media/images allow https (`connect-src 'self' https:`, `media-src 'self' blob: https:`, `img-src 'self' data: https:`) for browser-side Stremio addon fetches and direct streams. Keep logic in `public/js` modules, not inline handlers.
- Stremio addons (`public/js/stremio.js`, `public/js/settings.js`, `public/js/views.js`) are fetched only in the browser, never by the server. `stremioEnabled` defaults false and each stored addon defaults `enabled: false`; use `activeStremioAddons()` for home rows and watch planning. `POST /api/stremio/resolve` only maps IMDb/TMDB ids to local slugs (TMDB import when configured).
- Stremio home takeover: `.home-default` (billboard + default rows) is hidden whenever `selectStremioCatalogs(activeAddons)` yields at least one row; `.stremio-home` shows only Stremio rows/notes, and the default home returns when no active catalog rows remain. Watch page keeps local/embed sources in the main `.source-select`; each active Stremio source addon renders its own `.stremio-status-row` card with a `.source-addon-fav` star and a per-addon `.source-addon-select` menu using provider id `stremio-<fnv8>` shared with `favoriteProviders` and Settings.
- Player invariants: single click on the video never toggles pause (pause only via play/pause controls, Space/K, MediaSession); double-click toggles fullscreen. Captions/Quality menus live in `.pc-menu-wrap`/`.pc-menu`, close on outside pointerdown/Escape/selection, and block idle-hide while open. Hidden tabs skip the stall watchdog and HLS error counting, reset on return, and resume a browser-paused video unless the viewer explicitly paused. Browser reload restores the active source from `sessionStorage` (`rr_watch_source_v1:<titleId>:<season>:<episode|movie>`) on reload navigation only, including a late-arriving Stremio source (`pendingRestore`). `retryAll`/Try again reloads the current source and preserves resume position.
- Stremio addon fetches retry only network/CORS-style failures: max 3 attempts, 180/420 ms delays, cache-busting `_rr_retry` query; HTTP/JSON/size/timeout/abort fail fast.

## Providers and streams

- Direct streams must pass `checkStream()` (`server/streamcheck.js`: reachability, HLS marker, content type, optional ffprobe codec allowlist) before listing; results cache in `stream_checks`.
- Embed WAF/framing probes (`server/waf.js`) are advisory only, cached in `embed_checks`. `/api/titles/:slug/sources` must stay probe-free unless `?embedProbe=1`, and probes must never hide or block a source.
- Built-in `demo` provider cannot be deleted or change kind (only disabled/reprioritized). Seeded embed rows insert once per DB per batch using meta markers `default_embed_providers_v1/v2/v3`; editing an existing batch does not update existing DBs or revive admin-deleted rows. Add new providers as a new batch/marker, and update tests + README table together.
- `server/proxy.js` signs every upstream URL with expiring HMAC tokens and enforces an SSRF guard on DNS/IPs and redirect hops. Keep HLS rewriting signed and limited to same-site or `PROXY_ALLOW_HOSTS` hosts. Cache budgets follow `PROXY_CACHE_MB`.

## Workflow and conventions

- Record caveats and known limitations in `known-issues.md`.
- Add comments where they clarify non-obvious decisions or constraints.
- Commit docs-only changes with `[skip ci]`.
- Maintain `memory.md` as a concise running log of what changed and was achieved each session.
- Add or update tests for behavior changes, and run the relevant suite at minimum.
- Document architectural changes in `architecture.md`.
- Never add yourself as a contributor/author or add AI co-author trailers.
- Auto-commit completed work (or commit frequently on larger tasks) to preserve rollback points.
- Put large new features on their own branch.
- Use subagents whenever work can be parallelized or delegated.
- Never swallow errors in empty `catch` blocks; return or throw typed domain errors with actionable context.
- Search existing modules and helpers first and reuse them; avoid parallel implementations.

## Tests

- `tests/helpers.mjs` spawns the real server on a free port with a temp `DATA_DIR`, TMDB disabled, and a fixed admin token; API/admin tests use it over HTTP. Proxy/WAF tests use stubbed `fetch` or local servers — keep the suite offline and deterministic.
- Tests assert seeded provider count/order (17 embeds), template URL shapes, validation messages, and source resolution. Provider seed/validation changes usually require test, README, and `known-issues.md` updates.
- `tests/prefs.test.mjs` loads `public/js/prefs.js` directly under `node:test`; keep it safe outside the browser (guarded `window`/`localStorage`).
- `README.md` documents detailed behavior and API; `known-issues.md` records provider caveats and hosting limits. When prose conflicts with code/tests, trust the code and tests.
