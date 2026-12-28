# Architecture

## Overview

Reelraid is a single Node process serving a static, no-build SPA and a JSON API. SQLite (`node:sqlite`) stores the catalog, providers, watchlist, progress, reports and caches. The client plays direct streams from providers through a signed same-origin proxy, or embeds third-party players in iframes.

## Server

| File | Responsibility |
|---|---|
| `server/index.js` | Boot, listen, keep long streaming responses alive. |
| `server/app.js` | Express wiring, security headers/CSP, cookie id, static `public/` + `/vendor/hls.min.js`, routes, SPA fallback, error handler. |
| `server/config.js` | `.env` loading, paths, generated secrets/token, feature flags. |
| `server/db.js` | SQLite open, schema, inline migrations. |
| `server/routes/api.js` | Public API. |
| `server/routes/admin.js` | Admin API (bearer token). |
| `server/catalog.js` | Home rows, browse/search, title detail, source resolution, TMDB import, Stremio title resolution. |
| `server/providers.js` | Provider CRUD, seeded embeds (v1/v2/v3 batches), template rendering. |
| `server/tmdb.js` | TMDB client (`find`, search, details, seasons). |
| `server/streamcheck.js` | Browser-playable gate for direct streams + WAF skip reasons. |
| `server/waf.js` | Advisory embed WAF/framing probe and classification. |
| `server/proxy.js` | Signed upstream proxy, SSRF guard, HLS rewriting, byte/tail caches. |
| `server/stremio-media.js` | Stremio link preparation: direct signing plus bounded resolution of PenguPlay, PixelDrain, HubCloud and HubDrive pages. |
| `server/memory.js` | cgroup/host memory snapshot for admin overview. |

## Front end

| File | Responsibility |
|---|---|
| `public/js/app.js` | Router, topbar, settings entry, page lifecycle. |
| `public/js/api.js` | Fetch wrapper for `/api/*`. |
| `public/js/ui.js` | DOM helper `h()`, icons, toasts, modals. |
| `public/js/views.js` | Home, browse, search, title, list, watch views. |
| `public/js/player.js` | `<video>` + hls.js + embed iframe player, failover, stall watchdog, resume, Media Session, WAF overlays. |
| `public/js/prefs.js` | `rr_prefs_v1` defaults/normalization/persistence and source ranking. |
| `public/js/settings.js` | Settings modal: prefs, favorite providers, Stremio addons. |
| `public/js/stremio.js` | Pure Stremio helpers: URL/manifest handling, catalog/stream fetches, playable/resolvable filters, header sanitizing, source conversion, planning, link enrichment. |
| `public/js/admin.js` | Admin panel. |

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
- Results are capped (100 streams scanned/addon, 300 total), filtered by `classifyMediaUrl` / `classifyResolvableUrl` (HTTPS HLS/MP4/WebM/MKV plus known direct-download pages), deduped against local + previously seen URLs (`stremioSeenUrls`), converted by `sourceFromStream` (with sanitized `headers` from `behaviorHints.proxyHeaders.request`) and passed through `enrichStremioSources` before being applied incrementally to `sources` + the player (`player.addSources`), preserving current playback. Sources that fail preparation are dropped; only enriched sources are appended. The per-addon timeout timer stays armed until preparation finishes, so addon fetch + link prep share one deadline; a late response after timeout/cancel is discarded.
- **Link preparation:** `enrichStremioSources(sources, { signal, fetchImpl, endpoint = '/api/stremio/proxy' })` posts parallel batches of up to 20 items (`{ url, resolve, headers? }`). It accepts only results whose `url` matches strict same-origin `/api/proxy?t=<b64url>.<b64url>` and whose `kind` is `hls|mp4|webm|mkv`; accepted sources keep their original `id`/order/provider, get the proxy URL, updated `kind`, `needsResolve: false`, and `resolvedFrom` (original URL). Batch-level HTTP/network/JSON/shape errors or timeout/cancel return `{ ok: false, sources: [], dropped, error, code, aborted }`; per-item server errors are dropped individually. Dedupe/pruning keys off `resolvedFrom || url` so removing an addon removes its resolved proxy links too.
- **Split pickers:** `rebuildSourceOptions` populates the main `.source-select` with local/embed sources only (`.source-local-row` hides when none exist). Stremio sources are grouped by `providerId` into per-addon menus: `renderStremioStatus` paints one `.stremio-status-row` card per active addon (`pending`, `ok`, `empty`, `timeout`, `error`, `cancelled`) with its own `.source-addon-fav` star and, when it has links, a nested `.source-addon-row` containing `.source-addon-select`. Selecting in either the local picker or any addon menu sets `activeSourceIndex`, calls `player.selectSource(rawIndex)` and `paintSourceMeta()`, which calls `syncSourceMenus()` to keep all menus aligned with the active source (setting non-owning selects to `selectedIndex = -1`). The main favorite star only toggles local/embed providers; each addon star toggles its `stremio-<fnv8>` id via `savePrefs({ favoriteProviders })`, and the resulting `rr:prefs-changed` re-sorts options and refreshes both watch and Settings stars. The player still receives the full merged `sources` array, so failover and ranking span locals + addons. When there are no local sources, a pending panel lists the addon count/timeout until the first playable link arrives or all addons settle without one.
- `syncStremioPlan()` runs on `rr:prefs-changed` and on `pageshow`: recomputes `activeStremioAddons`, aborts pending batches and deletes status/started entries for inactive addons, prunes their sources from `sources` and `stremioSeenUrls`, and calls `player.removeSources(predicate)` when any were removed. If the player ends with no sources it is destroyed and the stage shows the regular no-source panel; if an active addon returns, `startStremioFor` fetches again and `ensurePlayer` recreates the player.
- `player.removeSources(predicate)` remaps indices for `sources`, `failed`, `preferredStart` and `failNextIndex`. If the current source is removed it loads the next untried remaining source, or tears down media when none remain.

### Server link preparation

`POST /api/stremio/proxy` (`server/routes/api.js` → `resolveStremioItems` in `server/stremio-media.js`):

1. Validate `items` is an array of 1–20 entries; anything else → `400 bad_request`.
2. Bind an `AbortController` to the response `close` event so a client disconnect cancels in-flight resolution.
3. Each item: validate URL (HTTPS only, loopback HTTP for local tests, no credentials, ≤4096 chars) and sanitize `headers` through the proxy allowlist.
4. Direct media (`.m3u8`/manifest hints, `.mp4`/`.m4v`, `.webm`, `.mkv`) is signed immediately via `signProxyToken(url, headers, ttl, { crossHost: true })` — no upstream fetch, regardless of `resolve`.
5. Known pages require `resolve !== false`: PenguPlay `/play/…`, PixelDrain `/api/file/…`, HubCloud `/drive|file/…` (not `/drive/admin`), HubDrive `/file/…`. Resolve via `fetchUpstream` with manual redirects (5-hop bound, SSRF checked per hop), HTML reads capped at 384 KiB, direct candidates tried before intermediates, at most 4 direct probes per page and 2 intermediate hub hops (`/hubcloud.php` or HubCloud/HubDrive pages). Every candidate probe validates media via content type or URL extension; only final direct media URLs get signed.
6. Successful results are `{ ok: true, url: '/api/proxy?t=…', kind }`, failures `{ ok: false, error }`; results are returned in input order. Resolution cache: 60 s TTL, max 256 entries, keyed by resolver + URL + sanitized headers; tokens are re-signed per call. Per-item resolution timeout 9000 ms, concurrency 4 (a global worker pool, so one batch cannot exceed it). Per-item failures never reject the batch.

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

## Existing player contracts touched

- `addSources(extra)` appends to `sources`, and if no source is loaded yet or the player is failed, loads the first added source; otherwise leaves the active source/iframe alone. Embed loading sets `root.dataset.state = 'embed'` so an active embed is never mistaken for idle.
- `removeSources(predicate)` keeps player state consistent after adding/removing Stremio sources.
- **Stall watchdog:** while `mode === 'video'` and the direct source is loading metadata (`loading` state with play attempted), playing, or buffering, a 2 s interval checks `playbackTime()`. Without >0.05 s progress for 20 s it calls `failCurrent('stream stalled')` so auto-switch can move on. Paused, ended, failed, embed, and autoplay-blocked states stop the clock. Reset on play, seek, source load, and destroy; cleared in `destroy()`.
- **HLS non-fatal network errors:** a counter increments on non-fatal `Hls.ErrorTypes.NETWORK_ERROR` and resets on `Hls.Events.FRAG_LOADED`; reaching 4 without progress calls `failCurrent` (source failure) instead of retrying indefinitely. Fatal network/media retries remain bounded by the existing retry counters.
