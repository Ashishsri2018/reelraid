# Architecture

Design and internal contracts. External behavior: [api.md](api.md). Setup/env: [configuration.md](configuration.md). Providers/checks: [providers.md](providers.md). Caveats: [known-issues.md](known-issues.md).

## Stack

Node 22.5+ ESM, Express 5, `node:sqlite`; vanilla SPA, no bundler. Dev serves `public/`; `scripts/build-assets.mjs` emits preferred `dist/public/` (`resolvePublicDir()`, `PUBLIC_DIR` overrides).

## Server modules

- `index.js` boot/listen. `app.js` Express, `ApiError` `{error:{code,message}}`, 128 KB JSON cap, CSP/cookies, static + SPA fallback, gzip/ETag.
- `config.js` import side effects: root `.env` (real env wins), `DATA_DIR`, `data/secret.key`, `data/admin-token.txt`; empty TMDB vars disable TMDB.
- `db.js` `node:sqlite` at import, inline migrations; adding `titles.cast_members` clears `detail_synced_at`.
- `routes/api.js` public API; `routes/admin.js` bearer admin; `catalog.js` home/browse/search/detail/sources, Continue Watching, TMDB sync/import, Stremio resolve.
- `providers.js` provider CRUD + seeded batches; `resolveSources` (concurrency 6) signs proxy/`manifestProxyUrl`/`directUrl`.
- `util.js` `ApiError`, `slugify`, strict `toInt`, `mapWithConcurrency`. `tmdb.js` TMDB calls (movie/TV details, credits, person filmography, find).
- `streamcheck.js`, `waf.js`, `dash.js`, `proxy.js`, `stremio-media.js`, `memory.js`, `auth.js`, `art.js` — see [providers.md](providers.md) and [api.md](api.md).

## Client modules

- `app.js` routes `/`, `/movies`, `/series`, `/anime`, `/search`, `/title/:slug`, `/person/:id`, `/watch/:slug`, `/list`, `/admin`; admin links open new tab outside the SPA; lazy `admin.js`/`settings.js`. Person views paint from the `rr_person_v1:<id>` localStorage JSON cache (URLs only, no image bytes) and revalidate.
- `api.js` 30 s timeouts; `withTimeoutSignal` separates caller abort from timeout (caller → `AbortError`). `ui.js` safe-URL `h()`, toasts/modals, `createMenuSelect` (one global menu, `clampMenuLeft`, Escape closes topmost only).
- `views.js` pages; `swr-cache.js` home/catalog caches; `player.js` `<video>` + lazy hls.js/dash.js + embeds; `prefs.js` `rr_prefs_v1` (in-memory fallback on failed writes); `settings.js`/`stremio.js` addon UI and pure helpers.

## Shell and caches

- CSS: `public/css/app.css` is the only source, inlined into `index.html` (`<!-- INLINE_APP_CSS -->`); no external/deferred CSS.
- Shared `?v=` release stamp on entry + all imports — bump on any module change. Assets: gzip + per-encoding ETag/304.
- Boot prefetches home data only when no Stremio home is active; home cache 15 s, Stremio catalog cache 60 s/128 LRU (stale paints instantly, revalidates in background).
- Deferred lookups: current season/player first; adjacent-episode and probe work later. Hidden tabs stay quiet (no fetches, watchdog, or error counting).

## Catalog invariants

- Sync per type (`collections_synced_at:<type>`, `COLLECTIONS_TTL_HOURS`, 5-min failure backoff); `/api/titles` and `/api/genres` ensure their section.
- No demo catalog (migration purges legacy rows; seed = embeds only).
- Continue Watching: grouped by title, latest unfinished wins; finished series rolls to next episode (later unfinished preserved; finales/movies drop).
- Cast: up to 10 members in `titles.cast_members` as `{id, name, character, profile_path}` (TMDB person id; legacy name strings serialize id-less); `cast` stays the name list, `castMembers` adds the low-quality `w45` face. Preserved across upserts; shown only when non-empty. Person stubs/details live in `persons` (keyed by TMDB id); `/person/:id` imports up to 100 cast credits (merging the person into each title's cast) so filmography cards resolve to local titles.
- Episodes: seasons >10 get a focusable inner scroll region capped at 10 rows.

## Stremio invariants

- Browser-only; server never fetches addon JSON. Off by default; `activeStremioAddons()` gates all traffic. Types `movie|series|anime|anime.movie|anime.series`; anime items keep meta movie/series type.
- Home: any rendered Stremio row hides/empties `.home-default` (no `/api/home`/`/api/list`); TMDB fallback only if no rows or all fail/empty.
- Genre menus: declared `All` first/default; else manifest default or first real genre, never synthetic `All`; placeholder-only (`None`) menus hidden. Collapsed rows hide **Load more**; `>` expands multiline with in-place paging.
- Watch: per-addon menus/status; reload aborts only that addon's batch (keeps old links on failure); toggling prunes via `removeSources` (none left → destroy player).
- Generic ids: client sends `genericId` only without IMDb/TMDB id; server honors `tvdb:` (series, via TMDB `/find`) and ignores `mal:`/`kitsu:` wrappers when valid ids exist. Card click tries addon `/meta` first.
- Link prep: batches ≤20 items/≤96 KB, concurrency 2; a failed batch drops only its links. Only validated `directUrl`, HLS/DASH `manifestProxyUrl`, and signed subtitle sidecars survive. Scan caps: 100 streams/addon, 300 total; catalogs ≤12/addon, 24 rows, 20 items/row.

## Player contracts

- Clicks: no single-click pause (dblclick = fullscreen); one open menu at a time; outside/Escape closes. Manual picks/retries use `{gesture: true}` (immediate start, bypasses saver skip-autoplay); auto/restore are non-gesture.
- Transport chain (per source, marks reset on pick/failover/retry): `directUrl` (needs **Play direct** consent) → `manifestProxyUrl` (HLS/DASH, auto on failure) → full proxy (only via **Use full proxy** prompt). Codec failures skip transport retries. **Try again** reloads current source keeping resume.
- Hidden tabs: skip watchdog/error counting, defer fatal errors, resume browser-paused video unless explicitly paused; `pauseWhenHidden` stops HLS load. Controls idle-hide after 4 s while playing (never with menus open). Saver: Data Saver/2G→480p/360p + no autoplay, 3G or discharging battery ≤20%→720p; DASH `scheduleWhilePaused: false` permanently.
- Errors: 20 s no-progress → fail; 4 non-fatal HLS errors without progress → fail. Progress saves every 30 s + pause/hide/unload.
- Reload restore: reload-navigation only, via `sessionStorage['rr_watch_source_v1:<titleId>:<season>:<episode>']`, consumed once, including late Stremio sources; manual picks clear it.
- Lazy libs: hls.js/dash.js load on demand (15 s, cleanup on settle); native HLS/MP4 never load hls.js; only DASH loads dash.js.
- API: `addSources(extra, {preferredId})` appends uniquely and loads a preferred match when idle/failed; `removeSources(predicate)` remaps state; `setAdjacentEpisodes` refreshes Media Session/countdown.

## Proxy invariants

- HMAC tokens (≤24576 chars), expiry, SSRF guard on DNS/redirects; `/api/proxy/p/:token/*splat` single-decodes the suffix and pins origin — never widen confinement.
- Flags: `x` cross-host nested rewrite, `m` manifest-only, `s` subtitle-only, `b` directory-scoped path token. `m`/`s` rejected on the path proxy.
- `m: 1`: GET only, no media/cache/`dl=1`, rewrites to absolute direct refs, unsafe refs rejected. `s: 1`: sanitized WebVTT only (≤2 MiB), never media.
- DASH validation/rewriting lives in `dash.js`: static single-Period unencrypted VOD only.
