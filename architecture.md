# Architecture

## Overview

Reelraid is a single Node process serving a static SPA and a JSON API. Development serves readable `public/` with no build step; `npm run build` (`scripts/build-assets.mjs`, esbuild file-for-file minification) writes `dist/public/`, which the server prefers when present. SQLite (`node:sqlite`) stores the catalog, providers, watchlist, progress, reports and caches. The client plays direct streams from providers through a signed same-origin proxy, or embeds third-party players in iframes. Header-free sources also expose a `directUrl`; the player only loads it after the viewer chooses **Play direct**, remembers that choice per tab, and retries the same source through its signed proxy if direct playback fails.

## Server

| File | Responsibility |
|---|---|
| `server/index.js` | Boot, listen, keep long streaming responses alive. |
| `server/app.js` | Express wiring, security headers/CSP, cookie id, static `public/` + `/vendor/hls.min.js`, routes, SPA fallback, error handler. |
| `server/config.js` | `.env` loading, paths, generated secrets/token, feature flags. |
| `server/db.js` | SQLite open, schema, inline migrations. |
| `server/routes/api.js` | Public API. |
| `server/routes/admin.js` | Admin API (bearer token). |
| `server/catalog.js` | Home rows, browse/search (movie/series/anime), title detail, source resolution, lazy per-section TMDB collection sync, TMDB import, Stremio title resolution. |
| `server/providers.js` | Provider CRUD, seeded embeds (v1/v2/v3 batches), template rendering. |
| `server/tmdb.js` | TMDB client (`find`, search, trending/popular/top-rated, discover, details, seasons); base URL from `config.tmdbApiBase` (`TMDB_API_BASE`). |
| `server/streamcheck.js` | Browser-playable gate for direct streams + WAF skip reasons. |
| `server/waf.js` | Advisory embed WAF/framing probe and classification. |
| `server/proxy.js` | Signed upstream proxy, SSRF guard, HLS rewriting, byte/tail caches, `dl=1` attachment responses. |
| `server/stremio-media.js` | Stremio link preparation: direct signing plus bounded resolution of PenguPlay, PixelDrain, HubCloud and HubDrive pages. |
| `server/memory.js` | cgroup/host memory snapshot for admin overview. |

## Front end

| File | Responsibility |
|---|---|
| `public/js/app.js` | Router (`/`, `/movies`, `/series`, `/anime`, `/search`, `/title/:slug`, `/watch/:slug`, `/list`, `/admin`), topbar/nav/footer, settings entry, page lifecycle. |
| `public/js/api.js` | Fetch wrapper for `/api/*`. |
| `public/js/ui.js` | DOM helper `h()`, icons, toasts, modals. |
| `public/js/views.js` | Home, browse (`BROWSE_SECTIONS`: movie/series/anime), search, title, list, watch views; watch-source reload persistence and pending Stremio restore. |
| `public/js/player.js` | `<video>` + hls.js + embed iframe player, direct-playback consent gate and same-source proxy fallback, download target/filename helpers (defined in `ui.js`, re-exported), optional outside embed-tools host, failover, stall watchdog, resume, Media Session, WAF overlays, subtitle/quality menus, visibility handling, battery/data-saver HLS caps, lazy hls.js loading (`loadHlsLibrary`). Loaded lazily by `views.js` via dynamic `import()` (`loadPlayerModule`); `app.js` likewise lazy-loads `admin.js`/`settings.js`. |
| `public/js/prefs.js` | `rr_prefs_v1` defaults/normalization/persistence and source ranking. |
| `public/js/settings.js` | Settings modal: prefs, favorite providers, Stremio addons. |
| `public/js/stremio.js` | Pure Stremio helpers: URL/manifest handling, catalog/stream fetches with bounded network retry, playable/resolvable filters, header sanitizing, source conversion, planning, link enrichment. |
| `public/js/admin.js` | Admin panel. |

## Catalog sections and lazy TMDB sync

- **Sections:** `Movies` (`/movies`), `Series` (`/series`) and `Anime` (`/anime`) all render `browseView` with `type` = `movie|series|anime`. The SPA fetches only `/api/config` at boot; a section's `/api/titles?type=…` and `/api/genres?type=…` requests happen when the view mounts.
- **Per-section sync:** `refreshCollections({ force, type })` in `server/catalog.js` syncs one section at a time. `GET /api/titles` and `GET /api/genres` call `ensureTypeCatalog(type)` first; `type` omitted syncs nothing. Freshness is tracked in `meta` under `collections_synced_at:<type>` with `COLLECTIONS_TTL_HOURS`; the legacy `collections_synced_at` marker covers only movie and series. In-flight syncs are deduped per type (`collectionSync` map), and sync failures are logged but browse still serves cached/demo rows. Admin `POST /api/admin/sync` calls `refreshCollections({ force: true })` across all three scopes; the admin overview reports the latest timestamp via `collectionsSyncedAt()`.
- **Home cache-only:** `getHome()` never calls TMDB. It emits rows for whichever movie/series/anime collections already have rows, then the demo rows; a cold database shows demo rows only.
- **Anime as a view:** `ANIME_COLLECTIONS` fills `trending_anime` (discover tv, Animation + Japanese language, popularity), `popular_anime_movies` (discover movie, same filters) and `top_anime` (discover tv, rating). Titles are upserted as ordinary `movie`/`series` rows so detail, seasons, providers and playback are unchanged. `browse({ type: 'anime' })` and `listGenres('anime')` filter titles by membership in those three collection names. Home rows whose key contains `anime` link their see-all button to `/anime`.

## Stremio addon flow

### Settings and activation

1. The Settings modal stores `stremioEnabled` (master, default off), `stremioAddons` (max 20) and `stremioTimeoutSec` (5–180, default 60) in `rr_prefs_v1`.
2. Adding an addon validates the URL as `https://`, fetches the manifest in the browser (`fetchManifest`), normalizes it (`normalizeManifest`, `enabled: false`) and appends it disabled. Duplicate manifest URLs are rejected.
3. The per-addon switch edits `enabled` in the draft list and persists on Save. `cleanStoredAddons` preserves only strict boolean `true`; legacy/malformed values become `false`.
4. `activeStremioAddons(value, masterEnabled)` is the single activation gate: returns `[]` unless `masterEnabled === true`, then only addons with `enabled === true`. Home rows and watch planning both call it. Saving prefs dispatches `rr:prefs-changed`.

### Home catalogs

- `selectStremioCatalogs(activeAddons)` collects catalogs without required extras, max 4 per addon and 6 rows total.
- Each row fetches `{base}/catalog/{type}/{catalogId}.json` with a 15 s timeout and 2 MiB body cap, maps up to 20 unique metas (`catalogMeta`), and renders cards with title, year, type and optional poster.
- **Home takeover:** `homeView` wraps the billboard and default home (Continue Watching + server rows) in `.home-default`, and wraps Stremio rows/notes in `.stremio-home`. When `selectStremioCatalogs` returns at least one row, `.home-default` is hidden and `.stremio-home` is shown, so active catalog addons replace the default home entirely. With no active catalog rows the default home stays visible and only the explanatory note appears in `.stremio-home`; toggling the master switch or the last catalog addon restores the default home live.
- Clicking a card calls `openStremioItem`: items without `imdbId`/`tmdbId` show a note; otherwise `api.resolveStremio` posts to `/api/stremio/resolve`, the resulting slug is cached in `stremioResolveCache`, and the router navigates to `/title/<slug>`.
- The home view recomputes a signature (`master flag + every stored addon url/enabled`) on prefs changes and re-renders takeover state, rows or explanatory notes when it changes. Pending catalog fetches are aborted on re-render and on view disposal.

### Watch-page sources

- `planStremioStreams(activeAddons, { type, imdbId, tmdbId, season, episode })` picks a base id per addon (IMDb `tt…` first if allowed, else `tmdb:<id>`), appends `:season:episode` for series, filters by manifest stream resource/type/idPrefixes, and builds `{ addon, requestUrl }` entries.
- `startStremioFor(plan)` launches one `fetchStreamsFromAddon` per addon in parallel. Each gets its own timer (`stremioTimeoutSec`) that aborts its controller with reason `stremio-timeout`; all fetches share a signal with view teardown.
- **Addon fetch retry:** `fetchAddonJson` (shared by `fetchManifest`, `fetchStreamsFromAddon`, `fetchCatalogPage`) makes up to `STREMIO_FETCH_ATTEMPTS = 3` attempts only when a fetch throws a network/CORS-style error. Retries wait `STREMIO_FETCH_RETRY_DELAYS_MS = [180, 420]` ms (abort/timeout-aware) and use a cache-busting `_rr_retry=<attempt>-<timestamp>` query; HTTP errors, malformed/oversized JSON, timeouts and external aborts are never retried. Tests can pass `retryDelaysMs`.
- Results are capped (100 streams scanned/addon, 300 total), filtered by `classifyMediaUrl` / `classifyResolvableUrl` (HTTPS HLS/MP4/WebM/MKV plus known direct-download pages), deduped against local + previously seen URLs (`stremioSeenUrls`), converted by `sourceFromStream` (with sanitized `headers` from `behaviorHints.proxyHeaders.request`) and passed through `enrichStremioSources` before being applied incrementally to `sources` + the player (`player.addSources`), preserving current playback. Sources that fail preparation are dropped; only enriched sources are appended. The per-addon timeout timer stays armed until preparation finishes, so addon fetch + link prep share one deadline; a late response after timeout/cancel is discarded.
- **Link preparation:** `enrichStremioSources(sources, { signal, fetchImpl, endpoint = '/api/stremio/proxy' })` posts parallel batches of up to 20 items (`{ url, resolve, headers? }`). It accepts only results whose `url` matches strict same-origin `/api/proxy?t=<b64url>.<b64url>` and whose `kind` is `hls|mp4|webm|mkv`; accepted sources keep their original `id`/order/provider, get the proxy URL, updated `kind`, `needsResolve: false`, and `resolvedFrom` (original URL). A result's `directUrl` is validated with `parseAllowedUrl` and copied onto the enriched source only when valid; invalid or stale `directUrl` values are deleted. Batch-level HTTP/network/JSON/shape errors or timeout/cancel return `{ ok: false, sources: [], dropped, error, code, aborted }`; per-item server errors are dropped individually. Dedupe/pruning keys off `resolvedFrom || url` so removing an addon removes its resolved proxy links too.
- **Split pickers:** `rebuildSourceOptions` populates the main `.source-select` with local/embed sources only (`.source-local-row` hides when none exist). Stremio sources are grouped by `providerId` into per-addon menus: `renderStremioStatus` paints one `.stremio-status-row` card per active addon (`pending`, `ok`, `empty`, `timeout`, `error`, `cancelled`) with its own `.source-addon-fav` star and, when it has links, a nested `.source-addon-row` containing `.source-addon-select`. Selecting in either the local picker or any addon menu sets `activeSourceIndex`, calls `player.selectSource(rawIndex)` and `paintSourceMeta()`, which calls `syncSourceMenus()` to keep all menus aligned with the active source (setting non-owning selects to `selectedIndex = -1`). The main favorite star only toggles local/embed providers; each addon star toggles its `stremio-<fnv8>` id via `savePrefs({ favoriteProviders })`, and the resulting `rr:prefs-changed` re-sorts options and refreshes both watch and Settings stars. The player still receives the full merged `sources` array, so failover and ranking span locals + addons. When there are no local sources, a pending panel lists the addon count/timeout until the first playable link arrives or all addons settle without one.
- `syncStremioPlan()` runs on `rr:prefs-changed` and on `pageshow`: recomputes `activeStremioAddons`, aborts pending batches and deletes status/started entries for inactive addons, prunes their sources from `sources` and `stremioSeenUrls`, and calls `player.removeSources(predicate)` when any were removed. If the player ends with no sources it is destroyed and the stage shows the regular no-source panel; if an active addon returns, `startStremioFor` fetches again and `ensurePlayer` recreates the player.
- `player.removeSources(predicate)` remaps indices for `sources`, `failed`, `preferredStart` and `failNextIndex`. If the current source is removed it loads the next untried remaining source, or tears down media when none remain.
- **Reload restore in `views.js`:** the watch view stores `{ id, resolvedFrom? }` under `sessionStorage['rr_watch_source_v1:<detail.id>:<season>:<episode>']` (movies use `:movie`) on every `onSourceChange`. Only a navigation with `performance.getEntriesByType('navigation')[0].type === 'reload'` (fallback `performance.navigation.type === 1`) reads it. `ensurePlayer()` starts at the matching raw source index when present; otherwise normal preference ranking picks the first source. If the stored entry is a Stremio source that arrives later, `addSources(accepted, { preferredId })` loads it as soon as it is added (if the player is idle or failed) or `applyStremioSources` calls `player.selectSource(match)`; while the restore is pending, fallback local loads do not overwrite the stored target. Manual selection from either source picker or player-driven manual selection clears `pendingRestore`; once all active Stremio addons settle with no match, the pending target is cleared and the active source persisted. If no local sources exist, `ensurePlayer` waits for Stremio sources and applies the same matching.

### Server link preparation

`POST /api/stremio/proxy` (`server/routes/api.js` → `resolveStremioItems` in `server/stremio-media.js`):

1. Validate `items` is an array of 1–20 entries; anything else → `400 bad_request`.
2. Bind an `AbortController` to the response `close` event so a client disconnect cancels in-flight resolution.
3. Each item: validate URL (HTTPS only, loopback HTTP for local tests, no credentials, ≤8192 chars) and sanitize `headers` through the proxy allowlist.
4. Direct media (`.m3u8`/manifest hints, `.mp4`/`.m4v`, `.webm`, `.mkv`) is signed immediately via `signProxyToken(url, headers, ttl, { crossHost: true })` — no upstream fetch, regardless of `resolve`. `signedMediaResult()` attaches `directUrl: target` only when the sanitized `headers` object is empty.
5. Known pages require `resolve !== false`: PenguPlay `/play/…`, PixelDrain `/api/file/…`, HubCloud `/drive|file/…` (not `/drive/admin`), HubDrive `/file/…`. Resolve via `fetchUpstream` with manual redirects (5-hop bound, SSRF checked per hop), HTML reads capped at 384 KiB, direct candidates tried before intermediates, at most 4 direct probes per page and 2 intermediate hub hops (`/hubcloud.php` or HubCloud/HubDrive pages). Every candidate probe validates media via content type or URL extension; only final direct media URLs get signed, and `directUrl` is added only when the sanitized headers are empty.
6. Successful results are `{ ok: true, url: '/api/proxy?t=…', kind, directUrl? }`, failures `{ ok: false, error }`; results are returned in input order. Resolution cache: 60 s TTL, max 256 entries, keyed by resolver + URL + sanitized headers; tokens are re-signed per call. Per-item resolution timeout 9000 ms, concurrency 4 (a global worker pool, so one batch cannot exceed it). Per-item failures never reject the batch.

`server/auth.js` proxy tokens carry an optional `x` capability set only by this endpoint; `rewriteManifest` signs public off-site nested URIs when `x` is set and propagates the flag, while the SSRF guard still runs on every proxied request. Default (non-`x`) tokens keep same-site / `PROXY_ALLOW_HOSTS` nested-URI rules.

### Server resolve

`POST /api/stremio/resolve` (`server/routes/api.js` → `resolveStremioTitle` in `server/catalog.js`):

1. Validate `type` (`movie|series`), `imdbId` (`tt` + 5–12 digits) and/or positive integer `tmdbId`.
2. Local hit: `titles.id = tmdb:<type>:<id>`, then `titles.imdb_id = ? AND type = ?`.
3. Meta cache hit: `stremio_imdb:<type>:<imdb>` / `stremio_tmdb:<type>:<id>` → slug.
4. If TMDB is not configured → `503 tmdb_unavailable`.
5. Otherwise `tmdb.find(imdbId)` (for IMDb-only) → pick matching movie/tv result → `importTmdb(type, tmdbId)`, store both meta mappings, return `{ slug, title: serializeCard(row) }`.
6. Other failures map to `404 not_found` (no TMDB match) or `502 tmdb_error`.

No server code fetches addon manifests, catalogs or streams.

### CSP

`server/app.js` sends `connect-src 'self' https:`, `media-src 'self' blob: https:` and `img-src 'self' data: https:` so browser-side addon requests and direct HTTPS playback work. `script-src 'self'` (no `unsafe-eval`), `frame-src https:` and `frame-ancestors 'self'` are unchanged.

## Player controls, menus and tab visibility

- **Controls:** The control bar keeps play/pause, ±10 s, volume/mute, seek, caption and quality buttons, PiP and fullscreen. `showControls()` removes `is-idle`; while actively playing it re-idles after 4 s unless a subtitle/quality menu is open, scrubbing is in progress, or the player is paused/failed. Pointer movement or key presses bring controls back; pointer leave hides them only during playback.
- **Under-player bar and download:** the watch view wraps `playerMount` and `.watch-underbar` in `.player-shell`. `createPlayer` accepts `embedToolsHost`; when provided, the **New tab / Reload / Captcha?** `.embed-tools` node mounts there instead of inside `.player` so the buttons sit below the player and never cover embedded controls. `syncUnderbar()` runs from `paintSourceMeta()` on every source change: `downloadFileTarget(source)` returns `{ href, ext }` only for mode `direct` sources of kind `mp4`, `webm` or `mkv` (proxy URLs get `&dl=1`), and `downloadFileName()` builds the `download` attribute label; otherwise the download host is emptied and the bar hides unless an embed is active. `destroy()` removes the embed-tools node from its external host.
- **Captions menu:** `btnSubs` / `.pc-subs` opens `.pc-menu[aria-label="Subtitles"]` with Off plus `hls.subtitleTracks` when hls.js is active or native `video.textTracks` (`subtitles`/`captions`) otherwise. Selecting Off sets `hls.subtitleDisplay = false`, `subtitleTrack = -1` or disables native tracks; selecting a track sets `manualSubtitleChoice = { mode: 'track', lang, label, index }`, enables it, and persists that manual choice across source switches for the player instance without calling `savePrefs()`. Without a manual choice the viewer preference (`subtitleLanguage`) is applied.
- **Quality menu:** `btnQuality` / `.pc-quality` opens `.pc-menu[aria-label="Quality"]`. When hls.js exposes `hls.levels`, it lists Auto (sets `hls.currentLevel = -1`) plus each level sorted by height (sets `hls.currentLevel = index`); the button shows `Quality: Auto` or the selected level height/bitrate. Otherwise it lists direct-source qualities grouped by normalized `quality` (plus unlabeled direct sources) and calls `selectSourceForQuality` / `selectSource` to switch source, preferring the same provider and language.
- **Menu lifecycle:** only one menu is open at a time (`openMenuName = 'subtitles' | 'quality'`). Opening toggles `hidden`/`aria-expanded`; selecting an item runs its action then closes the menu; `pointerdown` outside `.pc-menu-wrap` or `Escape` closes it (Escape returns focus to its button); outside pointerdown does not pause. `showControls` and the idle timer check `openMenuName`.
- **Click / pause:** There is no single-click play/pause listener or timer on the video. The video only binds `dblclick` → `toggleFullscreen()`. Pause/play comes from `btnPlay`, `bigPlay`, keyboard Space/K, and MediaSession handlers. `togglePlay` sets `userPaused = true` before pausing and `false` before playing; `playing` resets it to false.
- **Direct playback consent:** pure helpers `directPlaybackUrl`, `needsDirectConsent`, `sourcePlaybackUrl` and `shouldFallbackToProxy` decide URL choice. Only sources with a safe `directUrl` distinct from `url` (emitted by the server only when no upstream headers are configured) trigger the `.direct-consent` overlay; `loadSource()` returns before touching `<video>`/hls.js until the viewer clicks **Play direct** (`'allow'`) or **Use proxy** (`'deny'`). The choice is stored in `sessionStorage[DIRECT_CONSENT_KEY]` (`rr_direct_consent_v1`) for the tab; when no `directUrl` exists the source loads through the signed proxy with no prompt. On an approved direct failure, `failCurrent()` adds the source object to the per-player `proxyFallback` WeakSet and reloads the same source once via `url` (toast: direct link failed — retrying through the proxy); `mediaAttempt` invalidates stale `<video>` error microtasks across that reload. `selectSource` deletes the fallback mark for the chosen source and `retryAll` replaces the WeakSet, so direct is retried on a later attempt. Switching sources while the prompt is open closes it via `teardownMedia()` → `hideDirectConsent()` without writing a choice.
- **Stall watchdog and visibility:** `isPageHidden()` returns `document.visibilityState === 'hidden'`. The 2 s watchdog tick and `stallWatchActive()` return early while hidden; non-fatal HLS network error counting in `Hls.Events.ERROR` is skipped while hidden. `handleVisibilityChange` records `wasPlayingWhenHidden` when the page becomes hidden (only for an active non-embed video that is playing, not ended/failed). When visible again it resets `hlsNetworkErrors` and the stall clock, and if playback was active before hiding, the video is now paused, the viewer did not explicitly pause (`!userPaused`), and it is not ended/failed, calls `video.play()` (showing the big-play overlay if autoplay is blocked). Teardown/source load resets `wasPlayingWhenHidden` and `userPaused`.
- **Battery saver:** `saverProfile(navigator)` (pure, in `player.js`) maps `connection.saveData` → 480p cap + no-autoplay, `slow-2g`/`2g` → 360p + no-autoplay, `3g` → 720p cap; a one-shot Battery API probe (discharging ≤20%) upgrades to a 720p cap and re-applies to the live instance. `applySaverCap()` sets `hls.autoLevelCapping` at `MANIFEST_PARSED`; saver mode also lowers `maxBufferLength`/`backBufferLength` (15 s/10 s vs 40 s/30 s). `pauseWhenHidden` (pref, default on) makes the hide path pause the video (flush progress first), `hls.stopLoad()` while hidden and `hls.startLoad()` on return (skipped in Picture-in-Picture); native sources resume via the existing `shouldResume` path. Progress saves throttle to `PROGRESS_SAVE_MS` = 30 s (final flushes unaffected); `updateProgressUi()` skips same-second writes. `loadHlsLibrary()` injects `/vendor/hls.min.js` on demand (guarded by the `mediaAttempt`/`currentSource` identity pair so a stale load never clobbers a newer source); native-HLS and MP4 paths never load it.
- **Reload / Try again:** `retryAll()` clears `failed`, resets the `proxyFallback` WeakSet, hides the failure overlay, and calls `loadSource()` on the current index when valid (falling back to `preferredStart` only if the current index is invalid); it does not reset `resumePoint`, so playback resumes from the last position. Browser reload restore is handled by `views.js` as described above; the per-tab direct-consent choice also survives reload because it lives in `sessionStorage`.

## Existing player contracts touched


- `addSources(extra, { preferredId } = {})` appends new sources (by id and URL), and if a preferred added source matches `preferredId` and the player is idle or failed, loads that source (clearing the failure overlay); otherwise if no source is loaded yet or the player is failed, loads the first added source; otherwise leaves the active source/iframe alone. Embed loading sets `root.dataset.state = 'embed'` so an active embed is never mistaken for idle.
- `onSourceChange(index, source, { auto, manual })` notifies the watch view; `selectSource()` passes `{ manual: true }` and programmatic loads pass `auto`. Reload/restore logic uses these flags to drop a pending reload target on manual selection.
- `removeSources(predicate)` keeps player state consistent after adding/removing Stremio sources.
- **Stall watchdog:** while `mode === 'video'` and the direct source is loading metadata (`loading` state with play attempted), playing, or buffering, a 2 s interval checks `playbackTime()`. Without >0.05 s progress for 20 s it calls `failCurrent('stream stalled')` so auto-switch can move on. Paused, ended, failed, embed, and autoplay-blocked states stop the clock. Reset on play, seek, source load, and destroy; cleared in `destroy()`.
- **HLS non-fatal network errors:** a counter increments on non-fatal `Hls.ErrorTypes.NETWORK_ERROR` and resets on `Hls.Events.FRAG_LOADED`; errors are not counted while `isPageHidden()`; reaching 4 without progress calls `failCurrent` (source failure) instead of retrying indefinitely. Fatal network/media retries remain bounded by the existing retry counters.
