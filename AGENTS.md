# AGENTS.md

Reelraid — self-hosted movie/series streaming site. Rules only: see `README.md` (overview/setup), `configuration.md`/`providers.md`/`api.md` (reference), `architecture.md` (design/invariants), `known-issues.md` (caveats), `memory.md` (session log). Trust code/tests over prose. **Keep all repo docs concise and short.**

## Commands

- `npm install`; `npm start` (`node --no-warnings server/index.js`); `npm run dev` (`--watch`); `npm run seed` (embeds only)
- `npm test` (`node --no-warnings --test tests/*.test.mjs`); single suite: `node --no-warnings --test tests/proxy.test.mjs` (+ `--test-name-pattern='…'`)
- `--no-warnings` hides `node:sqlite` warning; no lint/typecheck/formatter/CI — run relevant tests.

## Runtime, data, API

- Set env before importing `server/*` (`config.js`/`db.js` run on import). Never commit `.env`/`data/`; tests use offline deterministic temp `DATA_DIR`.
- Empty `TMDB_API_KEY=`/`TMDB_READ_TOKEN=` disables TMDB. No demo catalog/built-in provider — never add one.
- Inline migrations in `server/db.js`; `ffprobe` optional with container/content-type fallback.
- `ApiError` (`{ error: { code, message } }`); JSON bodies ≤128 KB.
- Preserve client performance/lifecycle invariants: boot prefetch/lazy Stremio fallback, deferred watch lookups, bounded probes, SWR caches, hidden-tab quietness.

## Frontend/UI

- Vanilla ES modules in `public/js`, no bundler; keep `resolvePublicDir()`/`PUBLIC_DIR`. `public/css/app.css` sole CSS: no CSS in `index.html`/duplicate/deferred stylesheets; keep smooth scroll, row scroll-snap, card `content-visibility` out.
- Strict CSP (`script-src 'self'`, no inline scripts/`unsafe-eval`); logic in modules, no inline handlers; preserve documented frame/connect/media/img rules unless intentional security change.
- Module changes bump shared `?v=` in `public/index.html` + all relative/dynamic imports; sync docs version refs.
- Admin links open `/admin` new tab (`target="_blank" rel="noopener"`) outside SPA navigation to keep player mounted.
- Watch UI: group subtitles via `subtitleLanguageSummary`; underbar collapsed behind accessible **More actions**; clamp wide menus via `clampMenuLeft`.
- Player: single click never pauses (dblclick fullscreen); manual picks/retries pass `{ gesture: true }` and start immediately (bypass saver skip-autoplay; auto/restore non-gesture); menus close on outside/Escape/selection + block idle-hide; hidden tabs skip stall watchdog/error counting and resume browser-paused video unless explicitly paused; reload restore reload-navigation-only `sessionStorage` (`rr_watch_source_v1:…`), incl late Stremio sources; **Try again** reloads current source keeping resume.

## Streams/proxy/providers

- Preserve exact kinds (`hls`/`dash`/`mp4`/`webm`/`mkv`/`mov`; `.mov`/`.mkv` never collapse to `mp4`, `.m4v`→`mp4`). Direct streams pass `checkStream()` + cache in `stream_checks`; keep multi-track/metadata-less fallback; gate codecs before consent/network (codec failures skip transport retries).
- Transport: direct only after per-tab **Play direct** consent → manifest-only for HLS/DASH → `.proxy-prompt` (**Use full proxy**/**Cancel**) before full proxy; direct/manifest failures auto-advance only to manifest-only. No silent full-proxy retry/auto-consent timer. Header-bearing HLS/DASH without `directUrl` try manifest-only first unless consent `'deny'`. **Use full proxy** adds only that source's `proxyFallback` + gesture reload; **Cancel**/Escape resumes failover; reset per-player `manifestFallback`/`proxyFallback` on `selectSource`, auto-failover re-entry, `tryNextFailed`, `retryAll`.
- DASH: unencrypted static single-Period VOD only; reject unsupported manifests/unsafe/non-proxyable refs (never expose live upstream URLs). Never widen `/api/proxy/p/:token/*splat` template/path-confinement. Keep `scheduleWhilePaused: false` permanent, hidden fatal errors deferred.
- `m: 1` (manifest-only) / `s: 1` (subtitle-only) tokens: reject both on path proxy; `resolvePathProxyTarget` rejects `m` + strict; client strictly validates `manifestProxyUrl` (HLS/DASH only, distinct signed URL); subtitle tokens serve only sanitized WebVTT (≤2 MiB, SSRF-guarded, never media/cache/tail); raw addon subtitle URLs never survive.
- Embed WAF/framing probes advisory/cached in `embed_checks`; `/api/titles/:slug/sources` probe-free unless `?embedProbe=1`; probes never hide/block a source.
- Seeded embed batches insert once/DB via markers `default_embed_providers_v1/v2/v3/v4`; never update existing DBs from edited batches or revive admin-deleted rows. Add providers via new batch/marker + update tests, `providers.md` table, `known-issues.md`.
- Proxy: expire every upstream URL via HMAC token; SSRF guard on DNS/IPs/redirects. HLS rewrites signed + same-site/`PROXY_ALLOW_HOSTS` only (except `m` direct rewrites under public-target validation). Cache budgets follow `PROXY_CACHE_MB`.

## Stremio

- Browser addons only, never server fetch. `stremioEnabled`/stored addons default false; use `activeStremioAddons()`. `/api/stremio/resolve` maps ids to local slugs only (TMDB import when configured; series `tvdb:` via TMDB `/find`). Generic ids fallback-only: client sends `genericId` only without IMDb/TMDB id; server ignores wrapper `mal:`/`kitsu:` when valid IMDb/TMDB ids exist.
- Preserve home takeover/lazy fallback + boot-prefetch skip: Stremio rows first, `.home-default` empty/hidden while rendering, no `/api/home`/`/api/list`; load TMDB fallback only if no rows render or all selected catalogs fail/empty.
- Link prep: retry only network/CORS failures (max 3, 180/420 ms, `_rr_retry`); fail fast HTTP/JSON/size/timeout/abort. Batches ≤20 items/96 KB JSON, `STREMIO_ENRICH_CONCURRENCY = 2`; failed batch drops only its links (caller timeout/abort cancels all). Validate/copy only `directUrl`, HLS/DASH `manifestProxyUrl`, signed subtitle sidecars; delete stale/invalid.
- Settings addon refresh/edit/configure icons preserve Enabled, migrate favorite on base change, leave row unchanged on failure; new addons auto-enable if master on. Inline Stremio row `createMenuSelect` genre/search: declared `All` first/selected; else manifest default/first real genre only, never synthetic All; hide when only placeholders (`None`)/no real genres. Collapsed-row hidden **Load more**; `>` title expander wraps rows multiline + in-place paged append; generic-id fallback (addon `/meta` then server `tvdb:`). Support catalog types `movie`/`series`/`anime`/`anime.movie`/`anime.series` (anime items keep meta movie/series type for cards/clicks); stored addons need Settings **Refresh** for catalogs dropped before type support.

## Workflow

- **All docs concise/short**: tight bullets, no repetition/verbose prose.
- Caveats/limitations in `known-issues.md`; architecture changes in `architecture.md`; `memory.md` concise session log.
- Comment non-obvious decisions/constraints.
- Docs-only commits `[skip ci]`.
- Add/update tests for behavior changes; run relevant suite at minimum.
- Never add contributor/author or AI co-author trailers.
- Auto-commit completed work (or commit frequently on larger tasks) for rollback.
- Large features on own branch.
- Use subagents when parallelizable/delegable.
- Never swallow errors in empty `catch`; return/throw typed domain errors with actionable context.
- Search existing modules/helpers first; reuse, avoid parallel implementations.

## Tests

- `tests/helpers.mjs` spawns real server free port/temp `DATA_DIR`, TMDB disabled, fixed admin token; API/admin tests HTTP. Proxy/WAF tests stub `fetch` or local servers — offline/deterministic.
- Tests assert seeded provider count/order (23 embeds), template URL shapes, validation messages, source resolution. Provider seed/validation changes usually need tests, `providers.md`, `known-issues.md`.
- `tests/prefs.test.mjs` loads `public/js/prefs.js` directly under `node:test`; safe outside browser (guarded `window`/`localStorage`).
