# AGENTS.md

Reelraid — self-hosted movie/series streaming site. This file is rules/guidelines only: see `architecture.md` (design/invariants), `README.md` (behavior/API), `known-issues.md` (caveats), `memory.md` (session log). Trust code/tests over conflicting prose.

## Commands

- `npm install`
- `npm start` — `node --no-warnings server/index.js`
- `npm run dev` — start with `--watch`
- `npm run seed` — seed default embed providers without starting the server
- `npm test` — all suites (`node --no-warnings --test tests/*.test.mjs`)
- Single suite/test: `node --no-warnings --test tests/proxy.test.mjs` (add `--test-name-pattern='…'` for one test)
- `--no-warnings` hides Node's `node:sqlite` warning; no lint/typecheck/formatter/CI config exists — run relevant tests.

## Runtime, data, and API

- Set env vars before importing `server/*` (`config.js`/`db.js` run on import). Never commit `.env`/`data/`; tests use temp `DATA_DIR`s and stay offline/deterministic.
- Empty `TMDB_API_KEY=`/`TMDB_READ_TOKEN=` disables TMDB. There is no demo catalog or built-in provider — do not add one.
- Keep migrations inline in `server/db.js` (no framework); keep `ffprobe` optional with container/content-type fallback.
- Use `ApiError` (`{ error: { code, message } }`); keep JSON bodies ≤128 KB.
- Preserve documented client performance/request-lifecycle invariants (boot prefetch/lazy Stremio fallback, deferred watch lookups, bounded probes, SWR caches, hidden-tab quietness).

## Frontend and UI

- Vanilla ES modules in `public/js`, no bundler; keep `resolvePublicDir()`/`PUBLIC_DIR` behavior. `public/css/app.css` is the only CSS source: never paste CSS into `index.html` or add duplicate/deferred stylesheets; keep global smooth scroll, row scroll-snap and card `content-visibility` out.
- Keep strict CSP (`script-src 'self'`, no inline scripts/`unsafe-eval`) and logic in modules, not inline handlers; preserve documented frame/connect/media/img rules unless changing security intentionally.
- Bump the shared `?v=` release query in `public/index.html` and all relative/dynamic module imports on module changes; sync docs version refs.
- Admin links open `/admin` in a new tab (`target="_blank" rel="noopener"`) outside SPA navigation so the watch player stays mounted.
- Watch UI: group subtitles via `subtitleLanguageSummary`; keep the underbar collapsed behind accessible **More actions**; clamp wide menus via `clampMenuLeft`.
- Player: single click never pauses (double-click fullscreen); manual picks/retries pass `{ gesture: true }` and start immediately (bypassing saver skip-autoplay; auto/restore stay non-gesture); menus close on outside/Escape/selection and block idle-hide; hidden tabs skip stall watchdog/error counting and resume browser-paused video unless explicitly paused; reload restore is reload-navigation-only `sessionStorage` (`rr_watch_source_v1:…`), including late Stremio sources; **Try again** reloads current source preserving resume.

## Streams, proxy, and providers

- Preserve exact kinds (`hls`/`dash`/`mp4`/`webm`/`mkv`/`mov`; `.mov`/`.mkv` never collapse to `mp4`, `.m4v` maps to `mp4`). Direct streams must pass `checkStream()` and cache in `stream_checks`; keep multi-track/metadata-less fallback and gate codecs before consent/network (codec failures skip transport retries).
- Transport chain: direct only after per-tab **Play direct** consent → manifest-only for HLS/DASH → `.proxy-prompt` (**Use full proxy**/**Cancel**) before full proxy; direct/manifest failures auto-advance only to manifest-only. No silent full-proxy retry/auto-consent timer. Header-bearing HLS/DASH without `directUrl` try manifest-only first unless consent is `'deny'`. **Use full proxy** adds only that source's `proxyFallback` and reloads with gesture; **Cancel**/Escape resumes failover; reset per-player `manifestFallback`/`proxyFallback` on `selectSource`, auto-failover re-entry, `tryNextFailed`, `retryAll`.
- DASH: unencrypted static single-Period VOD only; reject unsupported manifests and unsafe/non-proxyable refs rather than leaving upstream URLs live. Never widen `/api/proxy/p/:token/*splat` template/path-confinement boundaries. Keep `scheduleWhilePaused: false` permanent and hidden fatal errors deferred.
- Manifest-only (`m: 1`) and subtitle-only (`s: 1`) tokens: reject both on the path proxy, keep `resolvePathProxyTarget` rejecting `m` and strict, validate `manifestProxyUrl` strictly client-side (HLS/DASH only, distinct signed URL), and serve only sanitized WebVTT through subtitle tokens (≤2 MiB, SSRF-guarded, never media/cache/tail prefetch); raw addon subtitle URLs must never survive.
- Embed WAF/framing probes stay advisory/cached in `embed_checks`; `/api/titles/:slug/sources` stays probe-free unless `?embedProbe=1`, and probes never hide/block a source.
- Seeded embed batches insert once per DB via markers `default_embed_providers_v1/v2/v3`; never update existing DBs from edited batches or revive admin-deleted rows. Add providers as a new batch/marker and update tests, README table, `known-issues.md`.
- Proxy: expire every upstream URL via HMAC token; enforce SSRF guard on DNS/IPs/redirects. Keep HLS rewrites signed and same-site/`PROXY_ALLOW_HOSTS` only (except `m` direct rewrites under public-target validation). Cache budgets follow `PROXY_CACHE_MB`.

## Stremio

- Fetch addons only in the browser, never server-side. `stremioEnabled`/stored addons default false; use `activeStremioAddons()`. `/api/stremio/resolve` maps ids to local slugs only (TMDB import when configured; series `tvdb:` via TMDB `/find`). Generic ids are fallback-only: the client sends `genericId` only when no IMDb/TMDB id exists, and the server ignores wrapper `mal:`/`kitsu:` namespaces when valid IMDb/TMDB ids are supplied.
- Preserve home takeover/lazy fallback and boot-prefetch skip: Stremio rows first, `.home-default` empty/hidden while they render with no `/api/home`/`/api/list` traffic; load TMDB fallback only when no rows render or all selected catalogs fail/empty.
- Link preparation: retry only network/CORS failures (max 3, 180/420 ms, `_rr_retry`); fail fast on HTTP/JSON/size/timeout/abort. Batches ≤20 items / 96 KB JSON, `STREMIO_ENRICH_CONCURRENCY = 2`; failed batch drops only its links (caller timeout/abort cancels all). Validate/copy `directUrl`, HLS/DASH `manifestProxyUrl`, signed subtitle sidecars only; delete stale/invalid values.
- Keep Settings addon refresh/edit/configure icon controls (preserve Enabled, migrate favorite on base change, leave row unchanged on failure; new addons auto-enable when the master switch is on), inline Stremio row `createMenuSelect` genre/search controls (All first for optional/unfiltered and declared-All catalogs; required genre rows use the manifest default or first declared genre with real options only, never a synthetic All when options exist; hide genre menu when options are only placeholders like `None`/no real categories), collapsed-row hidden **Load more** with the `>` title expander wrapping rows multiline and in-place paged append, and generic-id fallback (addon `/meta` then server `tvdb:`). Support catalog types `movie`/`series`/`anime`/`anime.movie`/`anime.series` (anime items keep their meta movie/series type for cards and clicks); stored addons need Settings **Refresh** to gain catalogs dropped before their type was supported.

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

- `tests/helpers.mjs` spawns the real server on a free port with a temp `DATA_DIR`, TMDB disabled, and a fixed admin token; API/admin tests use HTTP. Proxy/WAF tests use stubbed `fetch` or local servers — keep the suite offline and deterministic.
- Tests assert seeded provider count/order (17 embeds), template URL shapes, validation messages, and source resolution. Provider seed/validation changes usually require test, README, and `known-issues.md` updates.
- `tests/prefs.test.mjs` loads `public/js/prefs.js` directly under `node:test`; keep it safe outside the browser (guarded `window`/`localStorage`).
