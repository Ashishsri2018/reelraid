# Memory

Running log of changes shipped each session.

## 2026-12-28 — Stremio addons (branch `feat/stremio-addons`)

### What changed

- **`public/js/stremio.js` (new)** — browser-side Stremio client helpers:
  - constants (`STREMIO_TIMEOUT_DEFAULT/MIN/MAX = 60/5/180`, caps: 20 addons, 100 streams/addon, 300 scan, 4 catalogs/addon, 6 rows, 20 items/row, 2 MiB stream/catalog bodies, 512 KiB manifests, 15 s catalog/manifest timeout);
  - manifest URL normalization/base extraction, `normalizeManifest` (always `enabled: false`), `cleanStoredAddons` (`enabled: item.enabled === true`), `activeStremioAddons(value, masterEnabled)`;
  - `stremioProviderId`, `addonSupportsStream`, `planStremioStreams`, `streamUrl`, `catalogUrl`;
  - `classifyMediaUrl` (HTTPS HLS/MP4/WebM filter, localhost HTTP allowed for tests), `detectQuality`, `sourceFromStream`, `extractPlayableSources`;
  - `anySignal`, `readJsonCapped`, `fetchManifest`, `fetchStreamsFromAddon`, `fetchCatalogPage`, `catalogMeta`, `selectStremioCatalogs`.
- **`public/js/prefs.js`** — `stremioEnabled: false` default/normalization; `stremioAddons` via `cleanStoredAddons`; `stremioTimeoutSec` default 60 clamped 5–180.
- **`public/js/settings.js`** — Stremio section in Settings: master switch (`name=stremioEnabled`, unchecked by default), add-by-manifest form (browser `fetchManifest`, duplicate check, invalid URL error), stored addon rows with favorite star, Enabled/Disabled flag, per-addon `.settings-addon-switch`, remove; addon timeout input; new addons push `{ ...manifest, enabled: false }` and show `Added <name> — disabled by default.`; Reset restores defaults, Cancel discards drafts.
- **`public/js/views.js`** — home renders Stremio catalog rows only for `activeStremioAddons`, signature tracks master flag + each addon url/enabled, notes for off/no-enabled/no-catalogs, card click resolves via `/api/stremio/resolve` and navigates to `/title/<slug>` with in-memory cache. Watch view plans active addons, fetches in parallel with per-addon timeout timers and incremental append, renders pending panel + per-addon status list, appends to player via `addSources`, and `syncStremioPlan()` prunes sources/status/started when toggles change, calls `player.removeSources`, tears down Stremio-only player to no-source panel, or recreates player when re-enabled.
- **`public/js/player.js`** — `addSources(extra)` for late Stremio sources; `removeSources(predicate)` with index remapping and active-source failover/teardown; embed load sets `root.dataset.state = 'embed'`.
- **`public/js/api.js`** — `resolveStremio(payload, signal)`.
- **`public/css/app.css`** — Stremio settings/addon list styling, generic `.switch`, status/notes/cards, pending panel, Stremio status list.
- **`server/app.js`** — CSP relaxed to `img-src 'self' data: https:`, `media-src 'self' blob: https:`, `connect-src 'self' https:`.
- **`server/catalog.js`** — `stremioTitlePayload` + `resolveStremioTitle`: local id/imdb lookup, meta cache `stremio_imdb:*` / `stremio_tmdb:*`, TMDB `find` + `importTmdb`, typed errors.
- **`server/routes/api.js`** — `POST /api/stremio/resolve` validation and handler.
- **`server/tmdb.js`** — `tmdb.find(imdbId)` wrapper.
- **Tests** — new `tests/stremio.test.mjs`; `tests/prefs.test.mjs` updated for default-off fields; `tests/api.test.mjs` updated for CSP and resolve endpoint. `npm test` → 84/84 across 8 suites.
- **Docs** — `README.md`, `known-issues.md`, `AGENTS.md`, this file, `architecture.md`.
- **Browser smoke** (`/tmp/opencode/smoke-stremio.cjs`) — full Playwright run against local server: default-off storage/UI, settings add/duplicate/invalid/failure/clamp/reset/cancel, home rows + resolve + notes + live toggle, series IMDb stream URL, watch merge without interrupting embed, favorite ordering, live per-addon off with locals remaining, pending/timeout/incremental append, all-timeout panel + remove addon, new addon disabled by default, enable while watching, disable while pending (abort), disable while playing (teardown), re-enable recreates player. Exit 0, 0 page errors, only expected mocked network console errors.

### Decisions / invariants

- Stremio addon traffic is browser-only; server only resolves catalog ids to local slugs via `/api/stremio/resolve`.
- Defaults are off at both levels: `stremioEnabled === false`, every stored addon `enabled === false` unless explicitly `true`.
- Home rows and watch sources go through `activeStremioAddons`; toggling updates both views live.
- Playable filter is strict HTTPS HLS/MP4/WebM; torrents/external links/unplayable containers ignored; `proxyHeaders` never applied; `notWebReady` ignored.
- Stremio direct sources bypass `/api/proxy`; they participate in the existing player failover, ranking and Media Session.
- Stremio-only watch page teardown returns to no-source panel; local sources stay untouched.

### Open follow-ups

- Merge `feat/stremio-addons` to `main`, deploy via Render, verify live site + `/api/stremio/resolve`.

## 2026-12-28 — Stremio home takeover + per-addon source menus (follow-up)

### What changed

- **`public/js/views.js`**
  - Home: wrapped billboard + default `.home-page` in `.home-default`; wrapped Stremio rows + note in `.stremio-home`. `renderStremioHomeRows` toggles `defaultHomeHost.hidden` on whenever `selectStremioCatalogs(activeAddons)` returns rows, so active catalog addons take over the home page and the default home returns live when they are off/removed or have no home catalogs. Notes stay below the default home when no takeover is active.
  - Watch: main `.source-select` + favorite now list local/embed sources only (`.source-local-row`, hidden when no locals). `sourceMeta`/`prefNote`/`stremioStatusHost` live under `.source-picker`. Each active Stremio addon card `.stremio-status-row` now renders `.stremio-status-head` (dot, name, status text, `.source-addon-fav` star) and, once links exist, its own `.source-addon-row` with `.source-addon-select` filtered to that addon's `providerId`. `syncSourceMenus()` keeps main and all addon selects synchronized to the active source (`selectedIndex = -1` for non-owning menus); selecting from any menu calls `player.selectSource(rawIndex)` and `paintSourceMeta()`. Per-addon star toggles `stremio-<fnv8>` in `favoriteProviders` via `savePrefs`, synced with Settings; main star only handles local/embed and is disabled for Stremio active source. Addon select change can lazily `ensurePlayer()`.
- **`public/css/app.css`** — card-style `.stremio-status-row`, `.stremio-status-head` grid, `.source-addon-fav`, `.source-addon-row`, `.source-addon-select`; `.stremio-rows .row:first-child` top margin fix.
- **Docs** — `README.md`, `architecture.md`, `known-issues.md`, `AGENTS.md` updated for takeover and split menus/favorites.
- **Tests** — `npm test` 84/84 clean. Updated `/tmp/opencode/smoke-stremio.cjs`: added Beta Streams fixture/addon; Test 1 asserts default home hidden during takeover and restored live; Test 3 uses Alpha + Beta + Slow with locals and asserts separate addon menus, synchronized selection, Beta watch-star favorite synced to Settings, Alpha favorite from Settings prefixed in its menu, live Alpha disable keeping locals + Beta; Test 4/6 assert addon menu counts/options. Smoke exit 0, 0 page errors.

### Decisions / invariants

- Catalog takeover is all-or-nothing: any active addon with a home catalog hides default home; if all selected catalogs fail/empty, Stremio note remains and default home stays hidden until active catalog addons are turned off. Stream-only addons never trigger takeover.
- Favorite identity stays `stremio-<fnv8>` from `stremioProviderId`; no new provider id scheme. Main picker favorite never touches Stremio providers; per-addon stars do.
- Player still owns the full merged `sources` array for ranking/failover; menus are views over that array, not separate players.
- Browser-only addon fetches, timeout, playable filter, default-off switches unchanged.

### Open follow-ups

- Commit, push, deploy via Render, verify live home takeover and per-addon watch menus/stars.

## 2026-12-28 — Stremio stream playback fixes (local prep + stall watchdog)

### What changed

- **`server/auth.js`** — `signProxyToken`/`verifyProxyToken` carry optional `x: 1` cross-host capability (default false). `server/proxy.js` `rewriteManifest` accepts `{ crossHost }`, signs public off-site nested URIs when set and propagates the flag; literal private hosts and non-http schemes stay untouched, SSRF/DNS still runs per fetch. `fetchUpstream` exported for resolver use. `guessContentType` maps `.mkv` → `video/x-matroska`; proxy relays upstream `video/*` content types as-is.
- **`server/stremio-media.js` (new)** — `classifyStremioMedia`, `classifyResolvablePage`, `sanitize` via `sanitizeUpstreamHeaders`, `resolveStremioItem`, `resolveStremioItems`, `clearStremioResolveCache`. Plain HTTP accepted only for loopback (matching client). Direct media signed immediately with `crossHost: true` and sanitized headers; known pages (PenguPlay `/play/`, PixelDrain `/api/file/`, HubCloud/HubDrive) resolved through `fetchUpstream` with 384 KiB HTML cap, 4 direct probes/page, 2 intermediate hops, 9 s item timeout, concurrency 4, 60 s / 256-entry cache keyed by resolver+URL+headers. Errors are per-item (`Invalid/Unsupported stream link.`, `No playable media found at that link.`, `Timed out…`, `Cancelled.`).
- **`server/routes/api.js`** — `POST /api/stremio/proxy` (before client cookie middleware): validates `items` 1–20, aborts on response close, returns `{ results }` in order.
- **`public/js/stremio.js`** — accepts `.mkv` (`kind: 'mkv'`); `classifyResolvableUrl` for known pages (HubCloud/HubDrive host regex single-label TLD; `/drive/admin` excluded); `sanitizeStreamHeaders`; `sourceFromStream` emits `headers`, `needsResolve`, `resolver?`, `kind: 'page'` for pages; `STREMIO_ENRICH_BATCH_SIZE = 20`; `enrichStremioSources` posts parallel batches to `/api/stremio/proxy`, validates strict `/api/proxy?t=<b64url>.<b64url>` results and known kinds, preserves id/order, sets `resolvedFrom`, `needsResolve: false`, refreshed `kind`.
- **`public/js/views.js`** — `startStremioFor` runs `enrichStremioSources` under the same per-addon timeout controller before `applyStremioSources`; only enriched sources applied/counted; dedupe/prune use `resolvedFrom || url`; late timeout responses discarded.
- **`public/js/player.js`** — 20 s stall watchdog (2 s tick, resets on progress, excludes paused/ended/failed/embed/autoplay-blocked, fails `stream stalled` for failover, cleaned up in destroy); hls.js non-fatal network errors count to 4 without `FRAG_LOADED`, then `failCurrent`; `play` sets `dataset.state='playing'`.
- **Tests** — new `tests/stremio-media.test.mjs` (15); updated `stremio.test.mjs`, `proxy.test.mjs`, `api.test.mjs`. `npm test` 107/107 across 9 suites.
- **Browser smoke** (`/tmp/opencode/smoke-stremio-fix.cjs`) against local server: enrichment request shape + dropped MPD/HubCloud links + 4-link menu, H.264/AAC MKV autoplay via signed proxy, 5 s per-addon timeout holding through enrichment and late response discarded, HLS segment 503 cutoff after 4 errors → fallback MP4, 20 s stall watchdog → failover to Good MKV. Exit 0, 0 page errors.
- **Docs** — README, architecture, known-issues updated for `/api/stremio/proxy`, enrichment, MKV, x capability, stall watchdog and provider caveats.

### Decisions / invariants

- Addon manifests/catalogs/stream payloads stay browser-only; only signing and known-page resolution hit the server, through the same SSRF-guarded `fetchUpstream`.
- Direct media is never fetched during preparation; tokens are fresh per call even on a cache hit.
- Only enriched sources reach the player; unsupported/failed links are dropped silently and not counted.
- Provider caveats remain: HdHub R2 403 ExpiredRequest, Google links dead, HubDrive login/JS-gated, HubCloud workers.dev largely unverified (one quota 403), MovieBox H.265 428/429, HEVC MKV not decodable in current Chromium (H.264/AAC MKV plays).

## 2026-12-28 — Player controls, reload restore, tab resume, addon retry

### What changed

- **`public/js/player.js`**
  - Removed single-click pause timer/listener; only `dblclick` toggles fullscreen. Pause/play stays on play/pause buttons, Space/K and MediaSession. `userPaused` tracks explicit pauses (set by `togglePlay`/MediaSession pause/stop, cleared on play/`playing`, source load and teardown).
  - Added Captions (`.pc-subs`) and Quality (`.pc-quality`) buttons with `.pc-menu-wrap` / `.pc-menu` popovers. Captions lists Off + hls.js subtitle tracks or native `video.textTracks`; Quality lists Auto + HLS levels when available, else direct-source qualities with provider/language preference. Menus close on outside `pointerdown`, Escape (restores focus), selection or source load; controls do not idle while a menu is open; ≤480 px hides skip/PiP. Manual subtitle choice persists across source changes inside the player without `savePrefs`.
  - Tab visibility: `isPageHidden()` pauses/reset the stall watchdog and skips non-fatal HLS network-error counting while hidden; `wasPlayingWhenHidden` + `handleVisibilityChange` reset counters on return and resume a browser-paused video when it was playing before hiding and not user-paused. `stallWatchActive` excludes hidden pages.
  - `retryAll()` reloads the current source (fallback to `preferredStart` only if index invalid), clears `failed`, keeps resume point.
  - `loadSource(index, { auto, manual })`, `selectSource` marks manual, `onSourceChange(index, source, meta)`; `addSources(extra, { preferredId })` loads a preferred incoming source when idle/failed.
- **`public/js/views.js`**
  - Reload restore: sessionStorage `rr_watch_source_v1:<detail.id>:<season>:<episode>` (`:movie` for films) stores `{ id, resolvedFrom? }` from every `onSourceChange`. Read only on reload navigation (`performance.getEntriesByType('navigation')[0].type === 'reload'`, fallback `performance.navigation.type === 1`).
  - `persistActiveSource` skips overwriting while a delayed Stremio restore is pending; `ensurePlayer` starts at matching raw index; `applyStremioSources` matches late Stremio sources by id or `resolvedFrom`, loads preferred source via `addSources(..., { preferredId })` / `selectSource`, clears pending restore on match; manual selection from either source select or player `manual` metadata clears pending restore; `clearPendingRestoreIfSettled` persists the active fallback when all Stremio addons settle without a match.
  - Source picker change handlers now `pendingRestore = null` and call `ensurePlayer()` when no player exists.
- **`public/js/stremio.js`** — addon fetches retry network/CORS-style failures only: `STREMIO_FETCH_ATTEMPTS = 3`, delays `[180, 420]` ms, cache-busting `_rr_retry=<attempt>-<timestamp>` query; timeout/abort-aware wait; HTTP/JSON/size/timeout/abort never retried; optional `retryDelaysMs` for tests; shared by manifests, streams and catalog pages.
- **`public/js/ui.js`** — added `captions` and `hd` icons.
- **`public/css/app.css`** — menu wrap/popover styling, active/disabled menu states, mobile control hiding at ≤480 px.
- **`tests/stremio.test.mjs`** — added retry tests: retry success with cache-busted URL, HTTP error single-shot, exhausted retries (3 calls), abort during retry wait, internal timeout not retried (with keep-alive timer for `AbortSignal.timeout`). `node --test tests/stremio.test.mjs` 28/28.
- **Smoke** (`/tmp/opencode/smoke-player-controls.cjs`) against local dev server: click no-pause, pause button + paused state, dblclick fullscreen stub, source quality menu A→B and stored source, browser reload restores B (fresh goto resets A), Try again current source + ~12 s resume, HLS fixture playback + English subtitle track select/off, HLS quality 720p manual + Auto, hidden-tab watchdog skip for 21 s + return, browser-paused auto-resume, explicit pause stays paused, flaky addon retry recovers with `_rr_retry=1-*`, Stremio selection persisted, reload restores late Stremio source after local fallback, unmatched pending restore cleared after addons settle. Exit 0, 0 significant page errors.
- **Tests** — `npm test` 109/109 across 9 suites.
- **Docs** — `README.md`, `architecture.md`, `known-issues.md`, `AGENTS.md`, this file.

### Decisions / invariants

- Pause only from explicit controls/keyboard/MediaSession; a single click on the video never toggles pause. Double-click fullscreen retained.
- Manual subtitle selection is player-session state, not a prefs write; persistent default still comes from `subtitleLanguage`.
- Quality menu uses hls.js levels when available, otherwise source quality switching.
- Reload restore is reload-only and per-tab via sessionStorage; fresh navigation starts at ranked first source. Pending late Stremio restore must not be overwritten by temporary fallback.
- Hidden tabs are excluded from watchdog/HLS error failover; explicit user pause survives visibility changes.
- `retryAll`/Try again reloads current source and preserves resume point.
- Addon retry is bounded (3 attempts, network failures only) and cache-busted; non-network errors fail fast.

### Open follow-ups

- Commit, push `main`, deploy Render (`srv-dcohfddckfvc738nqc6g`), verify live health/assets/JS and watch page.
- Unified Streams upstream intermittent CORS/network failures remain mitigated by browser retry; root cause in upstream/CDN still unconfirmed.

## 2026-12-28 — Client-side scraper plugins + proxy-egress feasibility (report + POC, no code changes)

### What changed

- **`feasibility-client-scraper-plugins.md` (new)** — consolidated report: static analysis of Unified Streams fleets (Nuvio/SA7/Vega) against Reelraid, executed browser POC results, and the data-usage/proxy-bypass feasibility with a phased plan (direct-first + proxied fallback → eligibility probe → optional manifest-only proxy → optional bundled-plugin runtime).
- **`known-issues.md`** — short pointer entries for the plugin constraints and the measured direct-vs-proxied byte results.

### POC evidence (headless Chrome on the live `https://reelraid.onrender.com` origin; scripts/results in `/tmp/opencode/poc*.cjs` + `poc*-results.json`)

- Forbidden-header proof: attempted `Origin`/`Referer`/`User-Agent` spoofs were replaced by the browser (`Origin`/`Referer` = reelraid origin, UA = browser, `Cookie` dropped); custom allowed headers pass.
- API matrix (15 fetches): archive.org + TMDB readable (`ACAO: *`); Wikimedia fails as coded, passes with `origin=*`; vidrock/vidy/wecollege/cinejoy/shegu/vidlink CORS-blocked (server curl: Cloudflare challenge, no ACAO); `api.wing.st` root readable; `enc-dec.app` timed out.
- Real `getStreams()` runs in-browser: Brellor → 9 Archive streams (TMDB 10331); Evyrith/Rynara/Fendrix → 0 streams (550).
- Direct playback: archive MP4, unified-streaming HLS (hls.js), Wikimedia WebM all play with 0 `/api/proxy` requests; one huge brellor serve file stalled on seek direct (file-specific).
- CDP wire bytes (seek-to-300s + play recipe): direct MP4 = 0 Reelraid bytes vs proxied 4.31 MB (BBB) / 4.60 MB (ToS); HLS fixed-window comparison caveated (proxied delivers less in-window due to relay throughput; full-watch totals converge — the saving is who carries the bytes).

### Decisions / open follow-ups

- No implementation yet. Recommended first build step if approved: Option-A direct-first + same-source proxied fallback for empty-header sources (demo/headerless direct/headerless Stremio finals), then a cached browser-condition eligibility probe, then the bundled-plugin runtime (Brellor/Jyniq tier only, per-plugin default-disabled).
- Unproven by POC: cross-egress IP affinity (single test IP), long-form direct stability, mobile Safari native HLS.

## 2026-12-28 — Approval-gated direct playback with same-source proxy fallback

### What changed

- **`server/providers.js`** — demo streams and direct providers whose sanitized headers are empty now attach `directUrl` alongside the existing signed proxy `url`; direct providers with configured headers remain proxy-only (no `directUrl`).
- **`server/stremio-media.js`** — `signedMediaResult()` adds `directUrl` (the final target URL) only when sanitized headers are empty, covering direct media links and resolved pages.
- **`public/js/stremio.js`** — `enrichStremioSources()` validates any server `directUrl` through `parseAllowedUrl`, copies valid values onto the enriched source, and deletes invalid/stale ones.
- **`public/js/player.js`** — exported `DIRECT_CONSENT_KEY`, `directPlaybackUrl`, `needsDirectConsent`, `sourcePlaybackUrl`, `shouldFallbackToProxy`. Added the `.direct-consent` dialog (**Play direct** / **Use proxy**) that appears before any media request for sources with `directUrl`; consent is stored per tab in `sessionStorage['rr_direct_consent_v1']` (`'allow'`/`'deny'`). With `'allow'`, a direct failure retries the same source once through its signed proxy (per-player `proxyFallback` WeakSet + toast) before counting the source failed; `selectSource` clears that source's fallback mark, `retryAll` resets the WeakSet, and `mediaAttempt` guards stale video error microtasks across the reload. Selecting another source while the prompt is open clears it without storing a choice.
- **`public/css/app.css`** — `.direct-mark` icon style for the consent dialog.
- **`public/js/admin.js`** — updated "How playback stays browser-safe" copy and the direct-provider kind option to describe consent-gated direct playback and proxy fallback.
- **Tests (`115/115` passing, 10 suites)** — new `tests/player.test.mjs` (helper semantics); `tests/api.test.mjs`, `tests/providers.test.mjs`, `tests/stremio-media.test.mjs`, `tests/stremio.test.mjs` assert `directUrl` presence/absence, header gating, validation and removal.
- **Docs** — `README.md`, `architecture.md`, `known-issues.md` updated for the consent prompt, per-tab storage key, `directUrl` shape, fallback and browser-visibility tradeoff.
- **Smoke** (`/tmp/opencode/smoke-direct-consent.cjs` against local dev server `127.0.0.1:8090`, mocked `/sources`, direct CDN and `/api/proxy` routes): no direct/proxy media request before clicking; **Use proxy** stores `'deny'` and survives reload without prompting; **Play direct** stores `'allow'`, plays direct, survives reload and applies to later sources in the tab; failing direct C retries the same source through its signed proxy without failing the source; `selectSource` clears fallback (direct retried on re-select); both direct+proxy failure shows the fail overlay and **Try again** resets fallback, retries direct then proxy successfully; proxy-only sources skip the prompt, abandoning an open prompt by switching sources hides it without writing consent.

### Decisions / invariants

- Direct playback happens only after explicit viewer approval; there is no direct-first auto-load path. Both consent interpretations are covered by the two buttons: **Play direct** (`'allow'`) and **Use proxy** (`'deny'`).
- `url` is always the signed `/api/proxy?t=…` token (compatibility, restore keys, dedupe, fallback); `directUrl` is optional and only present for header-free demo/direct/Stremio results.
- A failed approved direct attempt falls back to the same source's proxy once; proxy failure then follows normal failover. Fallback does not mark the source failed and does not change the stored consent.
- Plugin system remains deferred; this is the direct-playback half of the feasibility plan only.

### Open follow-ups

- Phase 2 (optional): browser-condition eligibility probe in `server/streamcheck.js` cached in `stream_checks`.
- Commit, push `main`, deploy Render (`srv-dcohfddckfvc738nqc6g`), verify live behavior.

## 2026-12-28 — Battery/data savings pass (branch `battery-savings`)

### What changed

- **Lazy JS**: `player.js` (92 KB), `admin.js` (39 KB), `settings.js` (18 KB) and `hls.js` (625 KB, via `loadHlsLibrary()`) download only when first needed (watch page / `/admin` / Settings dialog / first HLS source). `index.html` no longer eager-loads hls.js. Download helpers moved to `ui.js` (re-exported from `player.js`) so the watch view's underbar does not need the player module.
- **Server assets**: `/js`, `/css`, `/vendor` served with in-memory gzip + `Cache-Control: public, max-age=604800`; `index.html` shell stays `no-cache`. Card backdrops dropped w1280 → w780 (billboard/detail heroes keep w1280).
- **Player battery**: progress saves 5 s → 30 s (`PROGRESS_SAVE_MS`; pause/hide/tab-close still flush), `timeupdate` UI throttled to 1 Hz, hidden-tab pause + `hls.stopLoad()`/`startLoad()` (new `pauseWhenHidden` pref, default on, PiP-exempt), saver caps from `saveData`/2G/3G + low-battery probe (`saverProfile`, `applySaverCap`, shorter buffers, no-autoplay on save-data/2G).
- **Home**: billboard rotation/Ken Burns pause offscreen/hidden (`IntersectionObserver` + `visibilitychange`), deferred slide images (`data-src`, eager only on activation), removed all `backdrop-filter` blur, `content-visibility: auto` on row tracks.
- **Tests**: `tests/player.test.mjs` (saver profiles, lazy-loader, throttle const), `tests/prefs.test.mjs` (`pauseWhenHidden`), `tests/api.test.mjs` (no eager hls.js, gzip + cache headers). Full suite 125/125.
- **Docs**: `README.md`, `architecture.md`, `known-issues.md` updated.

### Decisions / open follow-ups

- No versioned asset URLs (`?v=`) yet — the 7-day cache is bounded by redeploy; add `?v=<build>` if stale-cache reports appear.
- Safari has no `navigator.connection`/`getBattery`, so saver caps no-op there (native HLS unaffected).
- Embed iframes still run in hidden tabs (cross-origin, cannot be paused from the parent); `pauseWhenHidden` covers direct sources only.

## 2026-12-28 — bugs.md re-audit + residual fixes (branch `battery-savings`)

### What changed

- **H4 residual**: `registrableDomain` no longer collapses a 3-label tenant (`foo.github.io`, `example.co.uk`) to its public suffix — cross-tenant nested HLS URIs stay unsigned; same-registrable signing unchanged.
- **L11**: `fetchPublic`/`fetchUpstream` drop `Referer`/`Origin` on redirect hops crossing registrable domains (`headersForHost`); same-domain hops keep them.
- **L12**: removed `Access-Control-Allow-Origin: *` from all four token-gated proxy responses (same-origin playback never needed it).
- **L29**: `parseAllowedUrl` now refuses `localhost`/`*.localhost` HTTPS, `[::]`, and IPv4-mapped forms like `[::ffff:127.0.0.1]`; `fc*`/`fd*` DNS names (fcdn.example.com) no longer false-positive.
- **L28 residue**: `isSafeMediaUrl` strips C0 controls/space before scheme checks — `' java\tscript:'` etc. now rejected.
- **M1**: `importTmdb` no longer double-fetches detail (`ensureDetail({force:true})` removed; stamps `detail_synced_at` + seasons from the one fetch).
- **L3 residue**: detail-failure negative cache (`detailMisses`) alongside the season one.
- **L15**: TMDB list wrappers null-safe via `resultsList`; season `episode_count` stores the inserted-episode count.
- **L7 residue**: pre-existing empty `secret.key`/`admin-token.txt` regenerated instead of crashing on `wx`.
- **L5/L6/L16b/L16d/L14/L24/L26/L40(comment)**: auth-window expiry in `authBackoffMs`, empty-string position/duration rejected, `transaction()` rolls back + refuses async fns, CSP split on `;` only, `verified: 'container-only'` when ffprobe missing, genres/season fetches threaded with abort signals, subtitle index fallback dropped when a label was given but unmatched.
- **Tests**: H4 tenant cases (`tests/proxy.test.mjs`), L29/L28 cases (`tests/stremio.test.mjs`, `tests/player.test.mjs`), Pengu hop-scoping + ACAO assertions updated. Suite 126/126.
- **Docs**: `bugs.md` re-audit header.

### Decisions / open follow-ups

- Accepted residuals (documented in `bugs.md`): legacy bare-UUID `rr_cid` migration (L8), 32-bit provider-id hashes (L32, case-preserving now), legacy `res.text()` fallback (L40), search/resolve rate-limit-only mitigation without eviction (M1).

## 2026-12-28 — PageSpeed mobile fixes + build-time minification (branch `pagespeed-mobile`, not yet shipped)

### What changed

- **Critical CSS generated, single source**: `public/css/app.css` is the only CSS source. `scripts/critical-css.mjs` slices everything before the pages marker; `server/app.js` stamps it into the `<style><!-- INLINE_CRITICAL_CSS --></style>` placeholder at request time in dev (mtime-cached), `scripts/build-assets.mjs` stamps it (minified) into `dist/public/index.html` at build. Template shrank 23 KB → 1.6 KB.
- **Build-time minification**: `npm run build` (esbuild devDependency, file-for-file, no bundling) writes gitignored `dist/public/`; JS −41–55% raw, CSS −25%. Server prefers `dist/public/` (`resolvePublicDir`, `PUBLIC_DIR` override; tests pin `public`). Docker builds assets in stage 1, ships only `dist/` + server (no esbuild in runtime). Vercel unaffected (no build configured; platform Brotli/gzip still applies).
- **PageSpeed mobile fixes** (local LH 13.9.1, before → after incl. pagespeed batch): Performance 55→78, Accessibility 93→97, Best Practices 100, SEO 91→100. FCP 1.5s→0.7s, TBT 140ms→30ms, CLS 1.0→0.108 (boot/page-loading reserve + billboard skeleton + footer reserve), render-blocking CSS deferred via preload + `defer-css.js` (external, CSP-safe), LCP hero preloaded + `fetchpriority=high` (discovery fixed; render delay remains — hero paints after `/api/home`, ~4.6s locally), badge contrast `#cc3a1f` (5.0:1), 48px mobile search target, descriptive billboard link text, art/favicon `max-age=604800`.
- **Tests**: `tests/build-assets.test.mjs` (placeholder contract, build output minified+parseable, dir resolution); suite 129/129.
- **Uncommitted** per instruction ("stop here… dont ship it yet") — branch `pagespeed-mobile` holds the batch.

## 2026-12-28 — Lag/slow/UI regression fix after recent changes (branch `main`)

### What changed

- **Single inline stylesheet**: `scripts/shell-css.mjs` replaces `scripts/critical-css.mjs`; `public/index.html` uses one `<style><!-- INLINE_APP_CSS --></style>` placeholder. Dev stamps the full readable `app.css` at request time (mtime/size shell cache), `npm run build` stamps the minified full CSS into `dist/public/index.html`. Removed `public/js/defer-css.js` and the critical+deferred duplicate-CSS promotion; no external stylesheet `<link>`. Docker asset stage copies `shell-css.mjs` and still runs `scripts/build-assets.mjs`.
- **Asset caching fixed**: unhashed `/js`, `/css`, `/vendor/hls.min.js` and the HTML shell now serve in-memory gzip with strong per-encoding ETags and `Cache-Control: no-cache` + `304` on `If-None-Match` (was 7-day `max-age` on unhashed modules, which mixed stale/current ES modules after deploys). Explicit `/index.html` route goes through shell stamping; images keep `public, max-age=604800`.
- **Boot waterfall removed**: on `/` boot prefetches `/api/home` and `/api/list` parallel with `/api/config` (`pendingHomePrefetch` → `ctx.homePrefetch`), aborts on config failure/unmount; `homeView` consumes prefetch and keeps its normal error state.
- **Watch page unblocked**: adjacent-season episode lookups deferred until after player/DOM mount; `refreshNeighborNav()` swaps Prev/Next and `player.setAdjacentEpisodes()` updates Media Session + ended-overlay Up-next when they arrive.
- **Direct source probes bounded parallel**: `mapWithConcurrency()` in `server/util.js`; `resolveSources()` probes direct providers with `STREAM_CHECK_CONCURRENCY = 6` while preserving provider priority order in `sources`/`skipped` (then stable direct-before-embed sort).
- **UI/scroll jank**: removed global `scroll-behavior: smooth`, row `scroll-snap-type` + card `content-visibility`/`contain-intrinsic-size`; mobile search control expands from icon on `:focus-within` with submit button active instead of clipped/collapsed.
- **Tests**: `tests/build-assets.test.mjs` (full inline CSS contract, no external stylesheet), `tests/api.test.mjs` (inline CSS once, gzip, strong ETag/304, per-encoding ETag mismatch, `no-cache` assets, explicit `/index.html`), `tests/providers.test.mjs` (bounded parallel direct probes + stable order, `mapWithConcurrency` order/limit). Full suite 131/131, 12 suites, ~22.7 s.
- **Docs**: `README.md`, `architecture.md`, `known-issues.md`, `AGENTS.md`, `memory.md` updated for inline full CSS, ETag revalidation tradeoff, boot prefetch, deferred watch lookups, bounded probing and scroll/mobile-search rules.

### Measurements / verification

- `npm run build` emits `dist/public/index.html` 55,357 B raw / 12,034 B gzip with one `<style>`, no placeholder; `dist/public/css/app.css` 54,144 B minified / 11,359 B gzip.
- CDP audit against rebuilt `dist/public` (server `127.0.0.1:18991`): single inline stylesheet (527 rules, no external CSS request). Desktop LCP 352 ms / FCP 84 ms / CLS 0.0644, no long tasks; mobile throttled FCP 452 ms / LCP 1832 ms / CLS 0.1082. Screenshots `/tmp/opencode/shot-desktop.png`, `/tmp/opencode/shot-mobile.png` checked (mobile search icon-only until focused; layout intact).
- Local audit server stopped; build output gitignored.

### Decisions / open follow-ups

- Unhashed assets use conditional revalidation (`no-cache` + ETag) rather than a build version query; documented as an accepted tradeoff in `known-issues.md`.
- Committed on `main`; no push/deploy requested.

## 2026-12-28 — Fast return to home from `/title` with Cinemeta active (branch `main`)

### What changed

- **SWR cache module**: new `public/js/swr-cache.js` with pure `createSwrCache(freshMs)` and `createKeyedSwrCache(freshMs, { maxEntries })` (`peek` returns `{ value, sig, fresh }`; keyed cache tracks per-entry timestamps and LRU order). Safe under `node:test`.
- **Home data SWR**: `homeView` in `public/js/views.js` caches the last `/api/home` + `/api/list` response for 15 s. Cached mounts paint `.home-default` and `.stremio-home` synchronously before any await (no loading skeleton); stale entries revalidate in the background, log failures while keeping cached content, and only repaint `.home-default` when the response signature changes. Removing Continue Watching progress updates the cached list. No-cache path keeps the existing prefetch, loading skeleton and error page.
- **Stremio catalog SWR**: `stremioCatalogCache` (60 s fresh, 32-entry LRU) keys successful `fetchCatalogPage` results by `addon.base + catalog.type + catalog.id`. `renderStremioHomeRows` paints cached sections immediately, hides the default home in the same tick, and only fetches missing/stale rows (stale failures keep cached sections + warn; aborts leave cache; empty `ok` catalogs cached; failures never cached). Prefs signature changes still re-render, while cached pages survive addon toggles. First load with Stremio active shows a loading row instead of a blank page.
- **AGENTS command note**: `npm test` line now names the command without fixed suite/time counts (per request).

### Measurements / verification

- `npm test`: 135/135 across 13 suites (~22.5 s) — added `tests/swr-cache.test.mjs` (4 tests: TTL boundaries, clamping/invalid TTL, keyed isolation/LRU, slot limits).
- `npm run build`: shell 54,144 B minified CSS inline; 13 files emitted, 11 minified.
- Local CDP audit with real `https://v3-cinemeta.strem.io/manifest.json` prefs (4 catalogs: movie/series `top` + `year`): initial load 80 cards / 4 rows in 1,264 ms with 4 catalog requests; SPA navigate to `/title/big-buck-bunny-2008` then click Home painted 80 cards / 4 rows in **25 ms**, no loading state, and **zero `/api/` or `/catalog/` requests**. Local audit server stopped.

### Decisions / open follow-ups

- Cache is SPA-memory only (cleared on tab reload); TTLs (15 s home, 60 s catalogs) trade freshness for instant back navigation. Documented in `known-issues.md`.
- No push/deploy requested; commit on `main`.

## 2026-12-28 — Embed probe timeout raised to 15s

### What changed

- Raised the default `EMBED_PROBE_TIMEOUT_MS` from `5000` to `15000` in `server/config.js`, `.env.example` and `README.md`; noted the change in `known-issues.md`. Local testing showed `vidfast`, `vidy`, `vidprime` and `anyembed` timing out at 5 s but returning HTTP 200 within 15 s.
- Removed the downloaded Playwright Chromium / temporary browser test install; added workspace-level `/root/iptv/machine.md` documenting this machine's constraints.

### Verification

- `node --no-warnings --test tests/waf.test.mjs`: 5/5 pass.
- Fight Club (TMDB 550) all 17 embed providers probed via localhost: 12 reachable (200), 5 blocked/error (`vidrift` 403, `videm` 403, `vidbolt` 404, `vixsrc` 403 Cloudflare challenge, `multiembed` 403 Cloudflare + XFO). Demo MP4 + HLS streams verified via `/api/proxy` range requests + `ffprobe` without downloading full movies.

## 2026-12-29 — Home TMDB fallback, all Stremio catalogs, demo removal

### What changed

- **Demo removed end-to-end**: deleted `server/demo.js`; dropped `SEED_DEMO` config and env example; `scripts/seed.js` seeds embed providers only; fresh schema defaults `titles.source` to `tmdb` and `providers.kind` allows only `direct|embed`; legacy DB migration rebuilds `providers` without `builtin`/`demo`, purges `demo` providers/titles/reports. Removed demo provider restrictions, serialization, stream resolution and admin/settings/WAF UI branches.
- **Home TMDB fallback**: `getHome()` awaits `refreshCollections()` when TMDB is configured (TTL + in-flight dedupe), syncing movie/series/anime scopes in parallel and returning cached collection rows/billboard; unconfigured TMDB returns `{ billboard: [], rows: [], tmdb: false }`. `/api/home` rate-limited 120/min per IP. Client renders default home with an empty-state guidance card when no billboard/rows/continue exist.
- **Stremio all catalogs**: `selectStremioCatalogs` returns every non-required-extra catalog across active addons (removed 4-per-addon / 6-row / 50-stored caps); client fetches at concurrency `STREMIO_CATALOG_FETCH_CONCURRENCY = 6` and raises the Stremio catalog SWR cache to 128 entries. Stremio rows replace default home only while at least one row section renders; otherwise TMDB home stays visible with a status note explaining off/no-enabled/catalog failure/empty results.
- **Tests/fixtures**: `seedCatalogFixture(dataDir)` inserts 10 TMDB-shaped rows directly into temp DBs (8 movies, 2 series, 5 episodes) with fresh sync markers; API/admin/providers/lazy-catalog/stremio/prefs/waf tests updated for fixture ids, 17 embed providers, empty TMDB home, full cold-home collection sync, all-catalog selection and >50 catalog addons.
- **Docs**: README, architecture, known-issues, .env.example, memory updated; generated art fallback label now `Reelraid`.

### Verification

- `npm test`: 135/135 pass.
- `npm run build`: 13 files emitted (11 minified), full CSS inlined into `dist/public/index.html`.
- `git diff --check` clean; demo footprint grep only leaves intentional legacy-purge strings in `server/db.js` and doc references to demo removal.

### Decisions / open follow-ups

- Commit on `main`; no push/deploy unless requested.

## 2026-12-29 — Watch/title UI polish (custom menus, under-player Report, inline dates, `!` pref notes)

### What changed

- **`public/js/ui.js`** — added `createMenuSelect({ className, ariaLabel, placeholder, options, value, onChange, disabled })`: site-styled listbox replacement for native `<select>` with ARIA listbox/option semantics, keyboard navigation (Arrows/Home/End/Escape/Tab), outside pointerdown/scroll/resize dismiss, viewport flip above trigger, single-open-menu coordination, and `setOptions`/`setValue`/`getValue`/`setOnChange`/`setDisabled`/`close`/`destroy` APIs.
- **`public/js/views.js`** — replaced native season/source selects with `createMenuSelect`:
  - Title-page series season picker and watch episode-strip season picker (`.season-select`).
  - Main local/embed source picker and per-Stremio-addon source pickers (`.source-select`, `.source-addon-select`), synced via `setValue(null)` for non-owning menus and closed on view teardown.
  - `buildSeriesSection` now receives the detail view's `signal` (fixes latent `ac` `ReferenceError` in the old season change handler); season loading refactored into `loadSeason()`.
- **Under-player Report**: moved Report from `.watch-top` to `.embed-tool.watch-report-btn` in `.watch-underbar` beside download + embed helper buttons; `.watch-top-right` only holds Prev/Next for series; underbar hides only when no active source exists.
- **Dates in about meta**: watch `.watch-about-meta` now starts with `Released <date>` (movies / series fallback) or `Aired <date>` (current episode) before runtime/rating/genres; removed separate `.watch-ep-meta` block.
- **Preference notes behind `!`**: `.source-meta` badges include an inline `.source-pref-trigger` `!` button inside `.source-pref-wrap` when `preferenceNotes()` is non-empty; clicking toggles a fixed `.source-pref-note` popover with one `<p>` per note, positioned/flipped within viewport and closed on outside pointerdown, Escape, resize/scroll, source change or popover cleanup.
- **`public/css/app.css`** — `.menu-select*` styles (trigger, arrow rotation, popover, options, check, empty state), `.source-pref-*` trigger/popover styles, removed `.watch-ep-meta`; section-head sizing updated for `.menu-select`.
- **Docs** — `README.md`, `architecture.md`, this file.

### Verification

- `npm test`: 135/135 pass.
- Playwright smoke (`/tmp/opencode/smoke-ui.mjs`) against local server + fixture: detail season switch via custom menu, watch source selection via custom menu, Report under player + report modal opens, release/aired dates in `.watch-about-meta` with no `.watch-ep-meta`, `!` preference popover hidden/shown/Escape, watch season menu navigation. Screenshots `/tmp/opencode/watch-menu.png` and `/tmp/opencode/watch-note.png` inspected.
- `git diff --check` clean.

### Decisions / open follow-ups

- Custom menu popover is constrained to the trigger width and truncates long labels with `title` tooltips.
- Commit on `main`; no push/deploy unless requested.

## 2026-12-29 — Full-codebase battery audit + Stremio/Cinemeta catalog pass

### What changed

- **Player (`public/js/player.js`)** — battery/network and lifecycle fixes: HLS `autoStartLoad: false` gated by data-saver and hidden-tab `pauseWhenHidden` (`startHlsLoad`/`stopHlsLoad`), hidden-init autoplay deferred, visibility hide/return stops/restarts HLS and countdown, stall watchdog only runs via `syncStallWatchdog()`, progress cadence reduced to 30 s (`PROGRESS_SAVE_MS`) with duplicate final beacons deduped, `destroy()` cleans consent/timers, external-return timer deduped, pointer wakeup throttled, HLS buffers lowered to 30 s forward/20 s back (saver 15/10).
- **UI/router/views (`ui.js`, `app.js`, `views.js`)** — modal/menu teardown on route change (`openModals`/`closeAllModals`, `closeMenuSelects`), rAF-coalesced row scroll arrows, passive scroll dismiss, pref-popover/season listeners only while mounted, lazy admin cleanup honors cancellation, and Stremio home takeover skips `/api/home` + `/api/list` boot prefetch, keeps `.home-default` empty/hidden while catalog rows render, and lazy-loads the TMDB fallback (cached/loading/error, reuses prefetch once).
- **Stremio (`public/js/stremio.js`)** — `enrichStremioSources` now uses a 20-item batch worker pool bounded to `STREMIO_ENRICH_CONCURRENCY = 2`; the first batch failure stops scheduling further batches and aborts in-flight siblings. Server `/api/stremio/resolve` and `/api/stremio/proxy` audited; existing rate limits, caches, concurrency 4, 9 s per-item timeout kept. Home catalogs already have 60 s SWR + 128-entry LRU + no-store fetch; Cinemeta catalog smoke confirms zero home/list traffic with active catalogs.
- **CSS/art (`public/css/app.css`, `server/art.js`)** — removed continuous billboard Ken Burns animation, single-gradient hero scrims, removed detail `saturate()`, card hover effects gated to `@media (hover: hover) and (pointer: fine)` via overlay instead of `filter`, generated art uses a repeating dot `<pattern id="grain">` instead of `feTurbulence`.
- **Server (`server/waf.js`, `streamcheck.js`, `proxy.js`, `config.js`, `.env.example`)** — embed probe annotation bounded to concurrency 4; ffprobe capped with `-probesize 2000000 -analyzeduration 3000000`; proxy response-body idle watchdog `PROXY_STREAM_IDLE_TIMEOUT_MS` (default 60000, range 1000–600000) with `fetchUpstream()` abort and client-backpressure exemption.
- **Tests** — `tests/proxy.test.mjs` idle-abort + upstream abort; `tests/waf.test.mjs` bounded embed probe concurrency (<=4); `tests/api.test.mjs` static grain pattern/no `feTurbulence`; `tests/stremio.test.mjs` enrich concurrency 2 and first-failure sibling abort/scheduling stop.
- **Docs** — README, architecture, AGENTS, known-issues and `.env.example` updated for the new env var, proxy idle timeout, ffprobe caps, probe concurrency, HLS/tab battery behavior, lazy TMDB fallback, bounded link prep, and caveats (one-shot saver detection, HLS manifest still fetched, uncached ffprobe, probe fanout, backpressure idle exemption, lazy fallback wait on failing catalogs).

### Verification

- `npm test`: 138/138 pass across 13 suites (~26 s).
- `node --check` on all modified client/server/test JS and `git diff --check` clean.
- Playwright smokes: `/tmp/opencode/smoke-ui.mjs` (`SMOKE OK`, page errors `[]`); `/tmp/opencode/stremio-home-smoke.mjs` (4/4: 4 catalog requests / 0 home+list with hidden empty default; fallback lazy-loads once; toggling Stremio off lazily fetches once; no active Stremio still prefetches).

### Decisions / open follow-ups

- Deferred: live Battery/connection-change listeners, TMDB stale-while-revalidate server refresh, Docker healthcheck interval, opt-in tail-prefetch flag.
- Existing tradeoffs kept: 30 s progress cadence, default MP4 tail prefetch, `no-cache` asset revalidation, hidden-tab embeds (iframes keep running).
- Commit on `main`; no push/deploy unless requested.

## 2026-12-29 — Watch Sources help popover + minimal footer

### What changed

- **`public/js/views.js`** — extracted shared `createAnchoredPopover()` for source preference notices and the new Sources help popover; replaced the inline `.form-hint` under Sources with an `i` icon button beside the Sources heading. The icon opens `.source-info-note` with the provider/captcha/favorites text (click-outside, Escape, resize/scroll close, `aria-expanded`/`aria-controls`, view teardown cleanup). `paintSourcesHint` became `paintSourcesInfo`, updating the popover text per source mix and hiding the icon when no sources exist.
- **`public/css/app.css`** — `.watch-sources-head` is now a centered row; shared trigger/popover base styles plus neutral `.source-info-trigger`/`.source-info-note` styling.
- **`public/js/app.js`** — footer brand renders only the site name (`Reelraid`); the tagline remains in the document title and `/api/config`.
- **`README.md`** — clarified `SITE_TAGLINE` purpose now that the footer shows only the site name.

### Verification

- `node --check public/js/views.js` and `node --check public/js/app.js`.
- Playwright checks: footer shows `Reelraid` with no tagline; info icon sits beside Sources and starts closed; popover text matches; Escape, outside click, and trigger toggle close it; pref notice popover still opens and mutually closes with the info popover. Screenshot `/tmp/opencode/watch-sources-info.png`.
- `smoke-ui.mjs`: `SMOKE OK`; `npm test`: 138/138 pass.

### Decisions / open follow-ups

- Commit on `main`; no push unless requested.

## 2026-12-29 — Open Admin links in a new tab

### What changed

- **`public/js/app.js`** — both header/nav Admin and footer Admin links now use `target="_blank" rel="noopener"` (and updated title/aria-label/title text noting the new tab), bypassing SPA navigation so opening admin from a watch page keeps the mounted player and selected source intact. Direct `/admin` URLs and internal admin links behave as before.
- **`README.md` / `architecture.md` / `AGENTS.md`** — documented the new-tab admin links and why.

### Verification

- `node --check public/js/app.js`.
- Playwright check: header and footer admin links have `_blank`/`noopener`/`/admin`; clicking header Admin opens `/admin` in a popup while the original watch tab keeps its URL, mounted player shell marker and selected source; footer Admin also opens a popup. `ADMIN NEW TAB CHECK OK`.
- `git diff --check`; `npm test`: 138/138 pass.

### Decisions / open follow-ups

- Commit on `main`; no push unless requested.

## 2026-12-29 — Format cleanup, codec capability gate, lazy DASH (branch `feat/dash-codec-formats`)

### What changed

- **`server/dash.js` (new)** — bounded MPD tokenizer/validator/rewriter (no XML dependency): raw-offset splicing of SegmentTemplate media/initialization, SegmentURL, Initialization/RepresentationIndex sourceURL and `<BaseURL>` text; static/VOD, single-Period, unencrypted only (typed `DashError` codes); DOCTYPE/entities rejected; `<BaseURL>` host-policy verdict poisons its subtree (BaseURL is a parent-subtree setter in DASH, not an ancestor — frame mutation, not stack push); template sentinels (`__rrpN__`) + safe-value matching (`isSafeTemplateValue`, `matchTemplatePath`).
- **`server/proxy.js`** — DASH detection (`.mpd` / `application/dash+xml`, 8 MiB declared-cap / 4 MiB read-cap, `not_dash`/`dash_unsupported`/`manifest_too_large`); `signDashRef` (plain refs → `?t=` tokens, template/BaseURL refs → `/api/proxy/p/<token>/<path-with-$…$>`, HLS nested-host policy shared); `resolvePathProxyTarget` (sentinel match or directory-bounded suffix; template/base confusion and cross-host replay rejected); cache keys include the resolved target; `.mpd` content-type guess.
- **`server/routes/api.js`** — `GET|HEAD /proxy/p/:token` + `/proxy/p/:token/*splat` → `proxyHandler`.
- **`server/streamcheck.js`** — kinds preserved (`mp4`/`webm`/`mkv`/`mov`/`hls`/`dash`, `.m4v`→`mp4`); `.mkv` accepted; ffprobe queries codec tags + `attached_pic` (ignored); browser-possible sets widened (HEVC, AC-3/E-AC-3, ALAC, PCM); multi-track acceptance (≥1 possible video, ≥1 possible audio when audio present); `codecs` metadata returned/cached; `checkDashManifest` bounded gate.
- **`server/db.js`** — `stream_checks.codecs TEXT` (CREATE + PRAGMA migration).
- **`server/providers.js`** — kind no longer collapsed; labels HLS/DASH/WebM/MP4/MOV/MKV; `codecs` attached when probed.
- **`public/js/player.js`** — `loadDashLibrary` (lazy `/vendor/dashjs.min.js`, cached promise, null on error); `sourceCodecsSupported` pure gate (metadata-less sources pass; decodable-track test via full `container; codecs="ratio"` MIME strings checked with `canPlayType`/`MediaSource.isTypeSupported`, injectable env, detached probe `<video>` in-browser); gate runs before consent/network; codec failures skip direct→proxy retry; dash lifecycle mirrors HLS (deferred `initialize(..., false)`; dash.js has no start/stop — `setDashScheduling` flips `streaming.scheduling.scheduleWhilePaused` on visibility/play/replay; settings under `streaming.buffer.*`/`streaming.scheduling.*` per the 5.3 typings; ERROR payload `{ error, event }` routed manifest/download→fail-fast else counted; hidden-tab guard for errors/stall), teardown/destroy wired.
- **`server/app.js`** — `/vendor/dashjs.min.js` served from `node_modules/dashjs/dist/modern/umd/dash.all.min.js` (gzip/ETag like hls.js).
- **Formats** — `server/stremio-media.js` + `public/js/stremio.js` classify `.mpd`→`dash`, `.mov`→`mov` (+ `video/quicktime`, `application/dash+xml` content types); `ui.js` downloads include `mov`; `views.js` pending-result copy updated.
- **Dependency** — `dashjs@5.3.0` added (827 KB UMD bundle served lazily; `npm audit` reports 1 high severity — not addressed here).
- **Tests** — new `tests/streamcheck.test.mjs` (fake ffprobe + local mock server: kinds, multi-track, HEVC+E-AC-3, cover-art, bad audio/video, DASH live/DRM/fake, codec cache); `tests/proxy.test.mjs` (+6 DASH tests incl. full segment path-request round trip); `tests/player.test.mjs` (codec gate, dash loader, mov download); updated `stremio`/`stremio-media` classification expectations from `.mpd`-rejected to `dash`.
- **Docs** — `README.md`, `architecture.md`, `known-issues.md`, this log; `AGENTS.md` invariants updated separately.

### Verification

- `npm test`: 151/151 pass.
- Targeted suites (`player`, `streamcheck`, `proxy`, `stremio`, `stremio-media`) pass individually.

### Decisions / open follow-ups

- DASH scope stays VOD/single-Period/unencrypted; live/multi-period/DRM need a separate design (see `known-issues.md`).
- `npm audit` high-severity finding in the dashjs dependency tree left for a dedicated bump.

## 2026-12-29 — Review fixes for format/codec/DASH (`feat/dash-codec-formats`)

### What changed

- **Codec gate (`ba9b785`)** — normalized real ffprobe FourCC tags to RFC 6381 codec strings (bare `mp4a` → `mp4a.40.2`, `avc1`/`av01`/`flac`/PCM WAV/MP4 candidates), removed the H.264 VP8/Vorbis fallback; tests cover real ffprobe tags and the negative VP8 fallback.
- **DASH XML (`43f30a9`)** — signed refs/BaseURLs XML-escaped in attributes and text nodes.
- **DASH template queries/BaseURL (`aa3e994`)** — sentinel matching across full pathname+search, request query preservation, query-bearing BaseURL inheritance/merging, and path re-validation.
- **DASH errors (`0f18401`)** — `classifyDashError` maps dash.js 5.3 `DashJSError` codes to fail-fast reasons; fatal errors reported while hidden are stored in `pendingDashError` and applied on visibility return.
- **Template traversal (`90b6204`)** — `isSafeTemplateValue` rejects `%`, `.` and `..`; resolved template pathname is re-checked under the fixed template directory; direct and HTTP traversal tests added.
- **Absolute template refs (`1170ac6`)** — absolute/protocol-relative template refs resolve through `signRef`, proxying same-host/proxy-allowed hosts; cross-host handling finalized in `4a77858`.
- **DASH scheduling (`f82e4c4`)** — removed manual `startDashLoad`/`stopDashLoad`/`setDashScheduling` gate; permanent `streaming.scheduling.scheduleWhilePaused: false` lets dash.js stop scheduling on native pause and restart on `PLAYBACK_STARTED` (video play), covering manual pause, hidden-tab pause and the saver big-play gate; regression source-invariant test.
- **Cleanup (`771a8e6`, `01e1794`, `4a77858`)** — streamcheck stale comment, no-op webm ternary, known-content-type-only mapping (unknown `video/*` rejected), summary reports first browser-possible tracks; no-source fallback copy includes DASH/MOV; removed dead `dashPlayerElement`; DASH manifests with non-proxyable refs/BaseURLs fail the whole manifest (`dash_unsupported` / HTTP 502) instead of leaving upstream URLs live.
- **Docs** — README, architecture, known-issues, AGENTS and this log updated for the shipped behavior.

### Verification

- `npm test`: 163/163 pass across 14 suites (~26 s).
- Targeted suites: `tests/player.test.mjs` 20/20, `tests/proxy.test.mjs` 32/32, `tests/streamcheck.test.mjs` 6/6.
- `node --check` on modified client/server JS; `git diff --check` clean.

### Decisions / open follow-ups

- DASH cross-host refs from provider tokens (no `crossHost`) now fail over instead of being fetched directly by dash.js; Stremio tokens (`x: 1`) and `PROXY_ALLOW_HOSTS` still rewrite them through the proxy.
- No push/deploy.

## 2026-12-29 — Full review fixes (Stremio, providers, URL sinks, battery)

### What changed

- **`1d8e9bd`** — `views.js` `startStremioFor` passes `timeoutMs: 0` to manifest/stream/catalog fetches so the configured `stremioTimeoutSec` (up to 180 s) is the single per-addon deadline instead of being capped at 15 s; static assertion in `tests/stremio.test.mjs`.
- **`98cfb48`** — `saveProvider` rejects derived-id create collisions (no explicit `input.id`) with HTTP 409 `conflict` instead of overwriting an existing provider row; explicit-id update/upsert semantics preserved; test in `tests/admin.test.mjs`, README updated.
- **`4aaae06`** — `/api/stremio/proxy` rate-limited 120/min (`stremio-proxy`); `/api/titles/:slug/sources?embedProbe=1` conditionally limited 30/min (`embed-probe`) while normal source requests stay probe-free/unlimited; isolated rate-limit test in `tests/api.test.mjs`, README updated.
- **`7e233c6`** — `buildBillboard` tracks `hovered`/`focused` separately and only rotates the slide while neither holds; new `tests/views.test.mjs`, README test list updated.
- **`b214f42`** — `reloadEmbed` guards via `isSafeMediaUrl` and fails the source with `unsafe source URL`; `h()` filters `href`/`src`/`poster` through `isSafeMediaUrl` (drops empty/unsafe values); tests in `tests/views.test.mjs` (`h()` unit) and `tests/player.test.mjs` (static `reloadEmbed` assertion), README updated.
- **`e700ca5`** — `enrichStremioSources` caps each POST batch at 20 items **and** `STREMIO_ENRICH_BODY_LIMIT = 96 KiB` serialized `{items}` bytes (below the 128 KB JSON cap) while preserving order/identity/drop behavior; byte-split test in `tests/stremio.test.mjs`; README, architecture, known-issues, AGENTS.md updated.
- **Docs** — `bugs.md` re-audited 2026-12-29 (170/170) with L28 residual narrowed to `h()` `html:` raw `innerHTML`; this log.

### Verification

- `npm test`: 170/170 pass across 15 suites (~26.5 s).
- `node --check` on modified JS/test files; `git diff --check` clean.

### Decisions / open follow-ups

- Remaining accepted residuals in `bugs.md`: M1 (negative cache/eviction), L5, L6, L8, L28 (`h()` `html:` static caller only), L32, L40.
- Commits on `main`; no push/deploy.

## 2026-12-29 — Manifest-only proxy + direct→manifest→full transport chain

### What changed

- **Tokens (`server/auth.js`)** — `signProxyToken(..., { manifestOnly: true })` sets `m: 1`; `verifyProxyToken` returns `m: boolean`. `m` tokens are rejected with `403 bad_token` on `/api/proxy/p/:token/...` and `resolvePathProxyTarget` returns `null` for `payload.m === true`.
- **Manifest-only handler (`server/proxy.js`)** — `m` tokens always fetch GET (ignoring Range/`dl=1`), skip byte/tail caches and attachment disposition, forward provider headers, validate HLS/DASH (8 MiB declared / 4 MiB text cap), and return the manifest rewritten to absolute direct URLs: HLS (`rewriteManifest` `manifestOnly`) resolves relative/protocol-relative/query refs, leaves `data:`/`blob:`/`skd:` intact, rejects private/credentialed/non-http refs with `HlsError('hls_unsupported')`; DASH (`rewriteDash` `manifestOnly`) normalizes templates/media/BaseURL refs to absolute direct URLs, preserves `$…$` tokens and query-bearing BaseURLs, allows public cross-host refs, XML-escapes, rejects unsafe refs with `dash_unsupported`. Errors: `not_manifest`/`not_hls`/`not_dash`/`manifest_too_large`/`upstream_error`; responses use `Cache-Control: private, max-age=10`.
- **Emission (`server/providers.js`, `server/stremio-media.js`)** — direct HLS/DASH providers and Stremio HLS/DASH results emit a distinct `manifestProxyUrl` (`{ manifestOnly: true }`, Stremio also `{ crossHost: true }`) alongside the full-proxy `url`; omitted for progressive formats.
- **Client (`public/js/player.js`, `public/js/stremio.js`)** — strict `manifestPlaybackUrl` validation; `sourceTransport` / `fallbackTransportAfter` / extended `sourcePlaybackUrl` implement direct → manifest-only (HLS/DASH) → full proxy, with header-bearing HLS/DASH starting manifest-only unless consent is `'deny'`. Per-player `manifestFallback`/`proxyFallback` Sets reset on `selectSource`, auto-failover re-entry, `tryNextFailed`, `retryAll`; consent buttons **Play direct** / **Use full proxy** with chain explanation; `activeTransport` provenance; codec failures skip transport retries; dead `activeSourceUrl` removed. `enrichStremioSources` validates/copies `manifestProxyUrl` only for HLS/DASH as a strict signed URL distinct from `url`, deleting stale/invalid values.
- **Docs/admin (`public/js/admin.js`, `README.md`, `architecture.md`, `known-issues.md`, `AGENTS.md`)** — updated for the chain, token capability, Stremio validation, and test lists.

### Verification

- `npm test`: 183/183 pass across 15 suites (~26.4 s).
- `git diff --check` clean; all 17 touched files committed on `main`.

### Decisions / open follow-ups

- Header-bearing HLS/DASH manifest-only fetches the manifest with provider headers server-side, but browser segment requests carry no provider headers; providers requiring headers on segments fall back to full proxy at playback time.
- No push/deploy.

## 2026-12-29 — Larger Stremio addon response caps

- **Addon responses** — raised browser-side caps in `public/js/stremio.js` from 512 KiB manifest / 2 MiB catalog+stream to **1 MiB manifest / 8 MiB catalog+stream** so large aggregator addons do not fail with `too_large`; still bounded to protect browser memory. Link-preparation request batching (96 KiB under the server's 128 KB JSON cap) is unrelated and unchanged.
- **Tests/docs** — `tests/stremio.test.mjs` asserts the new default caps and parses a >2 MiB stream response; README/architecture updated.
- **Verification** — `npm test`: 184/184 pass.

## 2026-12-29 — DASH path-proxy/body-read and server validation hardening (`dd5d5ec`, `c6bb4f6`)

### What changed

- **DASH path proxy (`dd5d5ec`)** — `/api/proxy/p/:token/*splat` keeps the raw percent-encoded suffix, validates with one decode only, rejects double-encoded separators/controls/traversal, pins the target origin to the signed origin, and supports `%20` fixed template paths. Manifest body reads now use idle + overall timeouts, abort the upstream fetch on timeout, return `504 proxy_error` (`Upstream timed out.`), and release listeners.
- **Server validation and limits (`c6bb4f6`)** — per-IP rate limits (120/min) on `/api/genres`, `/api/titles`, and `/api/titles/:slug/season/:season`; strict `toInt` (safe integers/decimal integer strings only) and shared `MAX_SEASON = 500` / `MAX_EPISODE = 10000` across progress/report/season/sources routes; strict progress validation. Known-page-over-HLS-hint precedence everywhere (`pathHints: !page` server/client/probe): explicit media extension > S3 query metadata > known resolvable page > HLS path hint, explicit path extensions win over conflicting query metadata, and unknown dot-suffixed paths reject unless supported query metadata exists.
- **ffprobe SSRF guard (`c6bb4f6`)** — each probe runs behind a short-lived authenticated loopback HTTP proxy (`-http_proxy http://rr:<secret>@127.0.0.1:<port>`): Basic-auth 407 retry, HTTP through `fetchPublic`, CONNECT via `resolveProbeAddresses` + pinned `net.connect`, target URL last; local tests can opt into loopback with `REELRAID_ALLOW_PRIVATE_FETCH=1`.
- **Proxy/catalog hardening (`c6bb4f6`)** — proxy token cap 24576 (client accepts proxy URLs up to 32768), raw upstream/addon URL cap 8192, C0 controls stripped from headers; bounded negative caches (`NEGATIVE_CACHE_MAX = 512`) including definitive Stremio resolve 404 misses; partial collection sync failures set a per-type 5-minute `collections_retry_after:<type>` backoff without advancing the sync marker (success clears it, admin force bypasses); error handler destroys the connection when headers were already sent.
- **Tests/docs** — `tests/util.test.mjs` and existing server suites extended; README/architecture/known-issues/bugs updated.

### Verification

- Targeted server/proxy/admin suites and `git diff --check` clean after each commit.
- Full `npm test` after the final player batch: **217/217 pass** across 16 suites.

## 2026-12-29 — Stremio manifest, catalog and resolver compatibility (`37a7788`)

### What changed

- **Manifest/catalog handling** — catalogs capped at `STREMIO_MAX_CATALOGS_PER_ADDON = 12` and `STREMIO_MAX_CATALOG_ROWS = 24` in addon-major order; `selectStremioCatalogs` requires the `catalog` resource, honors resource-level `catalog.types`, and skips catalogs with required extras (`extra[].isRequired` or legacy `extraRequired`). Stored addons gain `catalog: { types, idPrefixes }` and `behaviorHints: { configurable, configurationRequired }`, repaired on read; Settings shows an external **Configure** link via `stremioConfigureUrl` without fetching it.
- **Stream planning/enrichment** — plan selects per-addon IDs (`streamBaseId`/`streamId` on each returned addon clone) while preserving top-level `baseId`/`id` as the preferred candidate (IMDb when any eligible addon supports it, else TMDB); proxy header allowlist expanded to 9 headers (Referer, User-Agent, Origin, Accept, Accept-Language, Sec-Fetch-Site/Mode/Dest/User; Cookie/Range/Cache-Control still disallowed); S3 query metadata and additional resolvable URL patterns handled; `extractPlayableSources` `maxScan` bounds all inspected entries including rejected/duplicates (documented); external `stream.subtitles` remain unimported and documented as a limitation.
- **Tests/docs** — `tests/stremio.test.mjs`, `tests/views.test.mjs`, and server resolver tests updated; README/architecture/known-issues updated.

### Verification

- Targeted Stremio suites pass; integrated into the final 217/217 full-suite run.

## 2026-12-29 — Frontend resilience, battery usage and request lifecycle (`a81e7df`)

### What changed

- **Preferences/storage** — failed preferences writes keep a per-storage in-memory fallback (`WeakMap` + unavailable-storage slot) for the visit and are cleared by a successful write; `readPrefs` prefers the fallback over stale storage. `scoreSource`/`sortSources` share normalized `scoreSourceNormalized`.
- **API lifecycle** — `withTimeoutSignal` chains caller abort + timeout, tracks `timedOut()`, and cleans up timers/listeners; `api.request` maps fetch/body failures to typed `ApiError` (`timeout`/`network`), rethrows caller `AbortError`, cleans up in `finally`; all `api.admin.*` accept an optional `signal`.
- **Views/battery** — billboard initializes visibility from `document.visibilityState`, defers hidden slide image loading, and loads the active slide on visibility return; home defers default-home work and aborts/restarts Stremio catalog fetches across visibility changes; boot home prefetch is skipped while hidden; `mapLimit` stops scheduling queued work on abort; list removals use per-item `removing` guards and `updateCachedListEntries`, and async completions skip disposed/aborted DOM/toast work; watch Stremio timeout changes reschedule in-flight batch timers (`armStremioBatchTimer`) and abort immediately if elapsed; reload source restore is consumed only by the first watch view when the document loaded on a watch route, survives lazy player mount, and honors a valid active source index; lazy player-import failure replaces the pending stage with `playerShell`; `paintPendingPanel` returns early when sources exist.
- **UI/admin/settings** — modal Escape closes only the topmost open modal; settings has `settingsOpening`/`settingsModalOpen` guards and aborts its providers fetch on close; admin owns an `AbortController` passed to all admin calls, ignores aborted/disposed completions (including 401 handling), and guards async DOM/toast updates; `fmtDate` parses strict `YYYY-MM-DD` as a validated local date; season 0 is preserved with `??` in resume targets/labels and series defaults prefer regular seasons.
- **Tests** — added `tests/client-api.test.mjs` and `tests/ui.test.mjs`; extended `tests/prefs.test.mjs`, `tests/views.test.mjs`.

### Verification

- Targeted changed frontend tests and `git diff --check` clean; integrated into the final 217/217 full-suite run.

## 2026-12-29 — Player lifecycle, saver caps and error handling (`0e76d0d`)

### What changed

- **Saver quality caps** — `saverCapLevel(levels, cap)` picks the highest level ≤ cap or the lowest available level above it; `applySaverCap` disables `capLevelToPlayerSize` (constructor `!saver.capHeight`) before setting `autoLevelCapping`.
- **HLS lifecycle** — loading starts only from the actual video `play` event, stops on pause/ended/hidden, and autoplay-blocked attempts stop it; fatal HLS errors seen while hidden are stored in `pendingHlsError` and recovered or failed on visibility return; network/media retry budgets refill on `FRAG_LOADED`/`playing`.
- **Lazy loaders** — `loadHlsLibrary`/`loadDashLibrary` share a per-window `WeakMap` in-flight cache, time out after 15 s, clean up script/listeners/timers, clear cache on all settle paths, and require `dashjs.MediaPlayer` for DASH.
- **DASH/codecs/errors** — `classifyDashError` gives structured `DashJSError` codes precedence and strips URLs before keyword heuristics; HEVC bare `hvc1`/`hev1` tags expand to full codec candidates; `mediaErrorMessage(3)` = `format not supported` while other codes map to `source unreachable`; `isCodecFailureReason` covers codec/format/HLS-DASH unsupported messages so transport retries are skipped.
- **Playback/overlay guards** — `replay()` uses shared guarded `attemptPlayback()` (ignores destroyed/stale attempts, handles autoplay/codec rejections); ended up-next countdown clears timer/hides next overlay and restores replay overlay when `next` becomes null; direct-consent hide resets state/classes/video visibility, restores focus only when open and target connected, uses `hideDirectConsent()` for timeout, avoids focusing overlay descendants, and `togglePlay` ignores idle/consent/unloaded states.
- **Tests/docs** — `tests/player.test.mjs` extended to 35 tests (safe URL IPv6/NAT64 cases, error mapping/codec reasons, saver level picker, DASH precedence, HEVC tags, loader cleanup/timeout/retry/MediaPlayer validation, static lifecycle/visibility/replay/countdown/consent invariants).

### Verification

- `node --check public/js/player.js` and `git diff --check` clean; targeted `tests/player.test.mjs` 35/35 pass; full `npm test` **217/217 pass**.

## 2026-12-29 — Documentation sync for server/frontend/player batches

- Updated `README.md`, `architecture.md`, `known-issues.md`, and this log to match commits `dd5d5ec`, `c6bb4f6`, `37a7788`, `a81e7df`, and `0e76d0d`: player HLS/DASH visibility and retry behavior, saver caps, lazy loader timeouts/cleanup, error mapping, consent/replay/countdown guards, frontend abort/visibility/battery/prefs requests, admin signals, and current test coverage (**217/217** across 16 suites). Removed `bugs.md` at the user's request; no code changes.

### Decisions / open follow-ups

- Remaining accepted residuals tracked from the audit: M1 (unauthenticated TMDB quota/DB growth), L5 (weak env admin token), L6 (no season/episode existence check), L8 (legacy unsigned cookie upgrade), L28 (`h()` static `html:` caller), L32 (32-bit FNV ids), L40 (legacy `res.text()` fallback). Other player/frontend findings from this session are fixed.
- No push/deploy.

## 2026-12-29 — Full-codebase review: Stremio dual-prefix, enrichment, hidden-tab battery, server hardening

### What changed (uncommitted on this session's branch; 221/221 tests)

- **Stremio dual-prefix fallback (`public/js/stremio.js`, `views.js`)** — `planStremioStreams` now keeps per-addon `streamAltIds` (other supported id prefixes, episode-suffixed); `fetchStreamsFromAddon` tries them only while earlier ids succeed with zero playable sources, sharing the caller's signal/deadline/dedupe set. Verified live against Unified Streams: series `tt0903740:1:1` → 0 streams before, 39 sources via `tmdb:1396:1:1` after. Cinemeta (catalog-only, `tt`) correctly excluded from stream planning; its required-extra catalogs (`year`, `last-videos`, `calendar-videos`) skipped, 4 home rows render.
- **Enrichment partial success** — one failed `POST /api/stremio/proxy` batch no longer drops the whole addon's links; prepared batches survive with `partialError` surfaced on the addon card. Caller timeout/abort still cancels all siblings.
- **Stored-addon repair + manifest validation** — `cleanStoredAddons` falls back to manifest-level `idPrefixes` (legacy IMDb-only addons no longer become wildcard addons); empty resource `types: []` falls back to manifest types; `catalogNeedsExtra` accepts string `extraRequired`; `normalizeManifest` rejects manifests with no usable `stream`/`catalog` resource or no types.
- **Hidden-tab watch deferral (battery)** — `watchView` now mirrors home: opening a watch link in a background tab defers player creation (no embed autoplay/src assignment), Stremio addon searches, adjacent-season lookups and the lazy embed-probe refetch until the tab becomes visible. Player auto-consent timer parks while hidden (no unseen proxy playback) and re-arms on return; row-arrow smooth scroll respects `prefers-reduced-motion` live.
- **Saver re-evaluation** — `baseSaver()` recomputes at most every 30 s and the Battery API re-evaluates on `levelchange`/`chargingchange`, so Data Saver changes and low-battery upgrades/relaxations apply mid-session instead of being cached forever.
- **Admin backoff covers every route** — failure recording moved into `requireAdmin` (shared per-IP state in `auth.js`); wrong guesses against any bearer endpoint now throttle, hard block after 10 failures/10 min; a correct token still clears sub-block counts. Previously unlimited guessing via e.g. `GET /api/admin/overview`.
- **DASH BaseURL fixes** — sibling `<BaseURL>`s resolve against the parent's declared base (no `cdn1/cdn2/` chaining); templated BaseURLs fail closed (`dash_unsupported`) instead of being left live; relative templates under a templated base reject instead of silently returning.
- **TMDB negative cache** — transient detail/season failures negative-cache 5 min instead of the 7-day TTL (definitive 404s keep the long TTL), so a brief TMDB outage no longer pins stale data for days.
- **Rate limits** — evict oldest/expired buckets instead of `clear()`-all on overflow; added limits to title detail (120/min), sources (120/min), list (120), watchlist write (120), progress write (300)/delete (120), reports (30).
- **Config/DB hardening** — strict decimal parsing (`32abc`/`0x10` no longer partially accepted), bounded TTL hours/minutes (no ~0 ms or infinite TTLs), relative `DB_FILE` resolves against `DATA_DIR`, first-boot `secret.key` re-stat before remove (no deleting a just-written secret), DB file `chmod 0600`, legacy providers rebuild wrapped in one transaction with leftover `providers_new` recovery.
- **Proxy/DNS** — pinned undici agents are destroyed on eviction (new `closePinnedAgents()`), DNS lookups coalesced per host with a 5 s timeout and addresses capped at 16, gzip negotiation honors `q=0`.
- **Provider resolution** — templates not using `{tmdb}` now resolve for titles without a TMDB id (only `{tmdb}` templates skip); `mapWithConcurrency` stops scheduling new items after the first rejection.
- **Payload trim (battery/data)** — `serializeCard` no longer carries an unused per-card `backdrop` URL; billboard/detail add their own `w1280` backdrop.
- **Stremio resolve conflict** — when both ids are supplied and disagree, the IMDb id wins over a stale TMDB id.

### Verification

- `npm test` **221/221 pass** (was 217; +admin backoff, enrich partial/abort, dual-prefix plan+fallback, DASH sibling/templated BaseURL tests).
- Live checks against the user's two addons (Cinemeta + Unified Streams): manifest normalization, home rows, movie/series stream plans, and the `tmdb:` series fallback (41 raw → 39 playable sources) confirmed through Reelraid's own client code.
- Player audit (self-done after the subagent pool refused): HLS recovery budgets capped per category and refilled only on fragment load, stall watchdog visibility-gated, DASH error classification structured-code-first, transport chain advances one step at a time, `destroy()` clears all timers/listeners — no additional player bug found beyond the consent-timer hidden-tab case fixed above.

### Decisions / open follow-ups

- Remaining known limitations (documented in `known-issues.md`): no manifest refresh/replace UI, external Stremio subtitles not imported, catalog genre/search/skip pagination not implemented, `mal:`/`kitsu:`/`tvdb:` catalog ids cannot be opened, in-flight segment/streamcheck coalescing and `TRUST_PROXY` handling not changed.
- No push/deploy.

## 2026-12-29 — Stremio remaining features: manifest Refresh/Replace, WebVTT sidecars, catalog extras + pagination, generic ids (branch `feat/stremio-refresh-subs-catalogs`)

### What changed

- **Settings Refresh/Replace (`public/js/settings.js`, `stremio.js`)** — per-addon **Refresh** re-fetches the stored manifest URL (AbortController-owned pending op, row shows Working…), preserves `enabled`, and migrates the Favorite provider id when the base/config changed (`refreshStoredAddon` + `migrateStremioFavorite`). **Replace URL…** fills the add-form input with the current URL and switches the button to Replace; the new URL is duplicate-checked, fetched, and applied the same way. Failures leave the stored addon untouched; modal close/reset abort/clear pending ops.
- **External subtitles (`stremio.js`, `server/stremio-media.js`, `server/auth.js`, `server/proxy.js`, `player.js`)** — `sourceFromStream` sanitizes `stream.subtitles[]` (≤8, HTTPS/loopback, `.vtt`/`.m3u8` only); enrichment posts them with the item and keeps only strictly signed copies (`validatedEnrichedSubtitles` fails closed — caught by a new test where the server returned none). Server signs subtitle-only tokens (`s: 1`); the proxy rejects them on the DASH path route, skips caches/tail prefetch/Range, and serves sanitized WebVTT only (2 MiB cap, tags stripped; SRT converted cue-by-cue server-side for any token minted with an `.srt` target). Player merges externals after manifest/native tracks (`mergedSubtitleTracks`, deduped by lang+label), attaches the preferred one as a same-origin `<track>` (`showExternalSubtitle`, incl. under hls.js by clearing its subtitle state), removes them on Off/teardown/source switch, and exposes `externalSubtitleTracks(source)` as a pure helper.
- **Catalog extras + pagination (`stremio.js`, `views.js`, CSS)** — catalog extras normalized at manifest/storage time (`normalizeCatalogExtras`: genre options bounded to 60, search/skip, `unsupportedRequired` for non-suppliable required extras like `lastVideosIds`, `requiresGenre` for genre-only requirements). `catalogUrlWithExtras` builds `/catalog/<type>/<id>/genre=<v>&search=<v>&skip=<n>.json`; `fetchCatalogPage` accepts extras, refuses bare fetches for genre-required/unsupported catalogs, and returns `hasMore`/`nextSkip`. Home rows for Cinemeta now include `year` (first declared genre preselected) alongside `top`/`imdbRating`; rows declaring genre/search extras get inline controls, and **Load more** appends deduped pages under the same visibility/abort guards. Cache keys include genre+search.
- **Generic ids (`stremio.js`, `views.js`, `server/catalog.js`, `server/tmdb.js`, `routes/api.js`)** — `catalogMeta` keeps `genericId` for `mal:`/`kitsu:`/`tvdb:` ids; clicking such a card first tries the source addon's `/meta/<type>/<id>` (`fetchAddonMeta`/`metaUrl`) for IMDb/TMDB candidates, then posts `genericId` to `/api/stremio/resolve`. Server validates the namespace (400 `unsupported_id` for mal/kitsu/unknown), resolves `tvdb:` via TMDB `/find` `external_source=tvdb_id` (series only, `stremio_tvdb:*` meta cache + miss keys), and keeps IMDb-wins conflict behavior.

### Verification

- `npm test` **232/232 pass** (new: refresh/favorite migration, extras URL/pagination/unsupported, meta extraction, subtitle sanitize+signing fail-closed, subtitle-only proxy serve/convert/reject, player external-track helpers, tvdb resolve validation).
- Live (Cinemeta + Unified Streams through Reelraid client code): `year` rows render with genre 2026, page 2 via skip has zero overlap, search `shawshank` returns 3, Unified movie sources carry `.vtt` sidecars.
- Browser smokes (Playwright/Chromium, mocked addon routes): home shows genre selects + Load more (3→6 cards), Settings Refresh replaces the stored manifest (name change visible), watch page posts the subtitle for signing and attaches a showing `<track>` for the selected Stremio source (loopback harness flags only; production SSRF/CSP unchanged).

### Decisions / open follow-ups

- `.srt` sidecars are dropped client-side (server conversion retained for direct-minted tokens); `.m3u8` sidecars are not attached (manifest subtitles cover them). `addon_catalog` discovery rows still not rendered. No push/deploy.

## 2026-12-29 — Bugfix batch: undici proxy, Stremio Unified Streams, settings/menus, watch cards, Continue Watching

### What changed

- **Undici security + proxy compatibility (`package-lock.json`, `server/proxy.js`)** — `npm audit fix` bumps undici 6.21.3 → 6.29.2 (0 vulnerabilities). `fetchWithDispatcher()` pairs a pinned npm-undici dispatcher with npm-undici's own `fetch` when global fetch is native (Node 26's bundled undici 8 rejects npm undici 6's Agent with `invalid onError method`), while preserving test stubs; both `fetchPublic` and `fetchUpstream` use it; loopback regression test added.
- **Unified Streams filtering + resolution (`public/js/stremio.js`, `server/stremio-media.js`)** — blocklist for clearly unsupported extensions/content types (`.flv`, `.avi`, `.zip`, archives, docs/images…) checked by path and S3 response metadata (recognized media path wins over conflicting metadata); unknown-extension and extensionless links are kept as `resolver: 'probe'` page candidates and resolved server-side through the bounded HTML/redirect probe chain; server re-checks unsupported types before fetching and requires `resolve !== false` for known/probe pages. Raw addon check: 47 raw → 45 supported candidates, 44 prepared OK through proxy (1 dead pixeldrain 404).
- **Settings addon controls (`public/js/settings.js`)** — Stremio addons section moved directly below the preference grid, above auto-switch and Favorite providers; per-addon **Refresh** and **Edit URL…** (edit mode submit becomes **Save URL**) preserving enabled/favorite migration.
- **Multiline source menus (`public/js/ui.js`, `views.js`, CSS)** — structured option parts (`primary`/`description`/`meta`), wrapping rich source/addon menus up to 460px right-aligned with 420px/68vh scroll; season pickers remain compact.
- **Watch episode cards (`views.js`, CSS)** — thumbnail cards with 16:9 stills, Now playing/Watched badges, progress bar, hover/focus play overlay.
- **Continue Watching correctness (`server/catalog.js`, `views.js`)** — group progress by title; latest unfinished row returned; finished series advance to the next episode (preserving newer unfinished later progress, skipping finished next rows, synthesizing 0% next-up), finales/movies drop; `episodeName` included. Client tracks pending progress writes (await up to 3 s before home/list/detail/watch fetches), clears `homeDataCache` on every save, awaits in-page/destroy saves and uses keepalive beacon for real `pagehide` unloads.
- **Docs (`README.md`, `architecture.md`, `known-issues.md`)** — synced all above.

### Verification

- `npm test` **238/238 pass** (new proxy/fetchWithDispatcher, Stremio blocklist+probe, settings order/Edit URL, source option parts, episode cards, progress sync, Continue Watching next-up/finale tests).
- `npm audit` 0 vulnerabilities.
- `npm run build` wrote 13 files to `dist/public/` (59.4 KB inlined CSS); verified built `views.js`, `settings.js`, `stremio.js`, `index.html` contain the new code/styles.

### Decisions / open follow-ups

- No browser capability test for every addon link; blocklist + bounded server probes only, per user clarification.
- No push/deploy.

## 2026-12-29 — Follow-up: cache-bust lazy modules (Refresh/Edit buttons still stale)

- **Cause** — Older deployments served `/js/*` with `Cache-Control: public, max-age=604800` (removed in `8fecfc3`). A browser that had cached `settings.js` from before Refresh/Edit existed could keep using that lazy module for up to 7 days: a hard reload refreshed eager modules (`views.js`, so thumbnail episode cards appeared) but never requested `settings.js` until Settings was opened, and the stale `max-age` entry skipped revalidation.
- **Fix** — `public/index.html` now loads `/js/app.js?v=20261229-2`, and every relative `import`/dynamic `import()` across `public/js/*.js` carries the same `?v=20261229-2` query, so a normal reload fetches fresh URLs for the entire module graph (including lazy Settings/Admin/Player modules) and bypasses old cached copies. Server still serves files ignoring the query; future module releases should bump the shared query (documented in README/architecture/known-issues).
- **Regression test** — `tests/build-assets.test.mjs` asserts the versioned entry script, that every relative import is versioned, and that lazy `settings.js`/`admin.js`/`player.js` imports are present.
- **Verification** — `npm test` 239/239 pass, `npm run build` rebuilt `dist/public/` with versioned imports, Playwright against the built server confirmed the Settings addon row renders working Refresh + Edit URL… buttons.

## 2026-12-29 — Per-addon reload on the watch page + release query 20261229-3

### What changed

- **Watch Stremio cards (`public/js/views.js`, `public/css/app.css`)** — each enabled source addon's card under `/watch` now renders a reload icon button (`.source-addon-reload`, refresh icon, spinning `.is-busy` while pending) beside its favorite star in `.source-addon-actions`.
  - Clicking reload aborts that addon's in-flight batch (`'stremio-reload'`), creates a new pending status entry, and calls `startStremioAddon(plan, addon, { reload: true })` with the shared seen-URL set minus that provider's own previous links so returning streams are not deduped away.
  - `applyStremioReloadSources()` reconciles a successful reload: existing links (same id/url/resolvedFrom key) are updated in place, stale links are removed from `sources`, `stremioSeenUrls` and the player (`removeSources`), new links append (`addSources`), and an empty success removes the addon's old links, destroys the player when nothing remains and shows the empty stage. A failed/timed-out/cancelled reload leaves the previous links intact and only changes the card status.
  - Stale completions are dropped by status-entry identity (`stremioStatus.get(key) !== entry`). Clicks while the tab is hidden queue in `deferredStremioReloads` and run when visible. `syncStremioPlan()` prunes queued reloads for removed/disabled addons, and cleanup clears them.
- **Release query bump** — entry script and every relative import/dynamic import now use `?v=20261229-3` across `public/index.html` and `public/js/*.js`; README/architecture/known-issues references updated from `20261229-2`.
- **Tests/docs** — `tests/views.test.mjs` adds static invariants for the reload button, abort/refetch, entry identity check, source/seen-set/player reconciliation, empty-stage teardown and hidden-tab queue; `tests/stremio.test.mjs` deadline test targets `startStremioAddon`. README, architecture and known-issues document the reload behavior and semantics.

### Verification

- `npm test` **240/240 pass** (was 239; new reload static test).
- `npm run build` wrote 13 files to `dist/public/` (inlined CSS 59.7 KB); built shell/JS carry `?v=20261229-3`.
- Playwright smoke against the built server (`/tmp/opencode/check-reload.mjs`, mocked addon/proxy): initial A+B → reload pending (`is-pending`, `aria-busy="true"`, `.is-busy`) → B+C (A removed, B/C re-prepared) → empty (both imdb/tmdb prefix attempts empty; card `is-empty`/`No playable links`, player torn down, `No playable sources found` stage) → retry D (player rebuilt, `1 playable link`) → HTTP 500 reload (card `is-error`, previous D link/menu kept). Zero page errors.

## 2026-12-30 — Watch page fixes: grouped subtitle badges, gesture autoplay, mobile menu clamp, collapsible underbar, full-proxy prompt

### What changed

- **Subtitle badges/meta (`public/js/prefs.js`, `views.js`, `settings.js`)** — `subtitleLanguageGroups` / `formatSubtitleLanguageGroups` / `subtitleLanguageSummary` group repeated subtitle codes in first-seen order with counts (`English(5)`, count only when > 1). Source-menu meta and the watch badge row show one grouped entry (`Subs English(5), Spanish`) instead of repeating `Subs English` per track; Settings provider meta uses the same summary.
- **Gesture autoplay (`public/js/player.js`, `views.js`)** — manual source picks (`pickSourceById`, quality source switch, WAF next, consent/proxy confirmations) and **Try again**/**Try next source** pass `{ gesture: true }`. `loadSource` sets `gestureAutoplay`; `startGestureAutoplay()` starts playback once media `src` is attached (DASH waits for `STREAM_ACTIVATED` → `tryAutoplay()`), bypassing saver `skipAutoplay` while preserving hidden-tab guards. Auto-failover, restore and preference loads remain non-gesture. Fixes requiring a second Play click after picking a source.
- **Mobile source menu clamp (`public/js/ui.js`)** — `clampMenuLeft` computes a viewport-safe left edge with margin; `positionMenu()` clears inline left/right, measures the rendered menu, and clamps overflow by setting root-relative inline `left` and `right: auto`. Wide right-aligned source/addon menus no longer overflow off the left edge on mobile.
- **Collapsible watch underbar (`public/js/views.js`, `public/css/app.css`)** — `.watch-underbar` places download, embed tools and Report inside an initially hidden `.watch-underbar-body` behind an always-visible **More actions** toggle (`aria-expanded`, `aria-controls="watch-underbar-actions"`, rotating chevron). `syncUnderbar()` manages active/bar/body visibility, `is-open` and ARIA state, resetting collapsed when no source is active.
- **Full-proxy prompt instead of automatic retry (`public/js/player.js`, `admin.js`)** — removed `consentTimer`/`autoConsentTick` and hidden-tab timer parking. Direct → manifest-only stays automatic for HLS/DASH; when the next transport step is `'proxy'`, `failCurrent()` keeps the resume point, tears down media and shows `.proxy-prompt` naming the provider/failed transport/reason with **Use full proxy** and **Cancel**, without marking the source failed or adding `proxyFallback`. **Use full proxy** resolves the pending source, adds only its `proxyFallback` mark and reloads it with the gesture without changing stored consent; **Cancel**/Escape continues normal failover via `failoverFrom()`. Added focus restore, Tab trap, Escape handling, hidden-tab/playback-key guards and teardown/destroy cleanup; admin/consent/loading copy updated.
- **Release query + docs** — bumped `?v=20261229-3` to `?v=20261230-1` in `public/index.html` and all relative/dynamic imports in `public/js/*.js`; synced `AGENTS.md`, `README.md`, `architecture.md`, `known-issues.md` for all five behaviors and the new release query.

### Verification

- `npm test` **247/247 pass** (new coverage: subtitle grouping/counting, gesture autoplay invariants, full-proxy prompt/no-auto-proxy lifecycle, collapsible underbar, `clampMenuLeft`/menu positioning).
- `npm run build` (via build-assets test) regenerated 13 files in `dist/public/`; built shell/JS carry `?v=20261230-1`.

### Decisions / open follow-ups

- Consent and full-proxy prompts intentionally wait for viewer input (no timeout) per requirement; only direct → manifest-only auto-advances.
- No browser smoke test this session; no push/deploy.

## 2026-12-30 — Docs: AGENTS.md reduced to rules, architecture details relocated

- **`AGENTS.md`** — rewritten from 1,847 words / 14.5 KB to ~1,020 words / 8.0 KB (68 lines) of commands, constraints, UI/player/proxy/Stremio rules, workflow conventions and test guidance; removed stale demo-catalog/built-in-provider claims and corrected `npm run seed` to default embed providers only. Added pointers to `architecture.md`, `README.md`, `known-issues.md` and `memory.md`.
- **`architecture.md`** — received the relocated factual details: stack/entry points (`resolvePublicDir()`, direct vendor serving, `ApiError` shape/128 KB cap, import-time config/db side effects, optional ffprobe and exact kind mapping), manifest-only/subtitle-only token validation and error codes (including `s: 1` sidecars), Settings Refresh/Edit URL semantics, Stremio catalog extras/pagination and generic `tvdb:` resolve flow (IMDb wins on disagreement).
- Docs-only change; `git diff --check` clean; no code/test changes.

## 2026-12-30 — Settings addon icon controls, mobile modal safe area, auto-enable new addons

### What changed

- **Addon icon controls (`public/js/ui.js`, `settings.js`, `public/css/app.css`)** — added `edit` and `gear` SVG symbols. Stremio addon rows now use icon-only `.icon-btn` buttons for refresh (spinning `.is-busy` + `aria-busy` while pending) and edit (enters the Save URL flow), plus a gear `settings-addon-configure` link when the manifest advertises configuration; all carry `aria-label`/`title`, and the configure link keeps `target="_blank" rel="noopener"` with an `is-required` accent for `configurationRequired`.
- **Mobile Settings modal (`public/css/app.css`)** — `.modal-backdrop` uses `100vh`/`100dvh` and safe-area padding with `overscroll-behavior: contain`; `.modal` max-height is `100%`; header/footer are non-flexing and `.modal-body` scrolls internally (`flex: 1 1 auto; min-height: 0`). At `max-width: 600px` the modal bottom-aligns with tighter padding and `env(safe-area-inset-bottom)` so the footer stays above the Android/iOS navigation bar.
- **Auto-enable new addons (`public/js/settings.js`)** — adding a manifest with the draft master Stremio switch on stores `enabled: true` and reports `Added <name> — enabled automatically.`; with it off, addons still start disabled (`disabled by default`). Empty-state and master-switch hints update with the master state; `normalizeManifest` still defaults `enabled: false`.
- **Release query + docs/tests** — bumped `?v=20261230-1` to `?v=20261230-2` across `public/index.html` and `public/js/*.js`; updated `AGENTS.md`, `README.md`, `architecture.md`, `known-issues.md`; added static assertions in `tests/stremio.test.mjs` and `tests/ui.test.mjs`.

### Verification

- `npm test` **248/248 pass**; `git diff --check` clean.
- Playwright smoke (`/tmp/opencode/check-settings-mobile.mjs`) at 360×640, 390×844 and 412×915 verified modal/footer inside viewport with scrollable body, icon-only controls with labels, refresh busy/completed states, edit flow, auto-enable on/off and empty-hint updates; zero page errors. Screenshot: `/tmp/opencode/settings-mobile-360.png`.

### Decisions / open follow-ups

- Auto-enable is keyed only to the draft master switch (`stremioMasterInput.checked`); existing addon switches are unchanged until saved.
- No push/deploy.

## 2026-12-30 — Title page cast line, first-10 scrollable episodes, Cinemeta catalog smoke

### What changed

- **Cast storage/API (`server/db.js`, `tmdb.js`, `catalog.js`)** — added `titles.cast_members TEXT NOT NULL DEFAULT '[]'` (inline migration clears `detail_synced_at` for existing TMDB rows so detail visits backfill); TMDB details append `credits` for movies and `aggregate_credits,credits` for TV; `castNames` keeps up to 10 unique names sorted by billing order (TV prefers `aggregate_credits.cast`, falls back to `credits.cast`); `upsertTitle` preserves existing cast when a list payload has `[]`; `serializeTitle` exposes `cast` (never on card payloads).
- **Title UI (`public/js/views.js`, `public/css/app.css`)** — renders `.detail-cast` (`Cast` label + comma-separated names) after the overview when non-empty. Long seasons (`> EPISODE_PREVIEW_COUNT = 10`) render all `.ep-card` rows in a single flex column, measure the 10th card (`offsetTop + offsetHeight`) with rAF, set inline `maxHeight` and `.is-scrollable` (`overflow-y: auto`, `scrollbar-gutter: stable`), and expose a labeled focusable region (`tabindex="0"`, `role="region"`). `ResizeObserver` remeasures; season switches/teardown clear limits and disconnect the observer.
- **Release query + docs/tests** — bumped `?v=20261230-2` to `?v=20261230-3` across `public/index.html` and `public/js/*.js`; updated `README.md`, `architecture.md`, `known-issues.md`; added cast/detail appends/top-10/preserve/card-exclusion coverage in `tests/lazy-catalog.test.mjs`, fixture cast assertions in `tests/api.test.mjs`, and static title-page invariants in `tests/views.test.mjs`.

### Verification

- `npm test` **250/250 pass**; `git diff --check` clean.
- Playwright title smoke (`/tmp/opencode/check-title-detail.mjs`): 80-episode season scrolls all rows with exact 10-row height (1491px desktop, 933px mobile after resize), 10th/11th boundaries, full scroll to row 80, short season clears limit/ARIA, switching seasons restores preview at top, movie/series cast lines render, zero page errors.
- Playwright Cinemeta catalog smoke (`/tmp/opencode/check-stremio-cinemeta.mjs`) using live `https://v3-cinemeta.strem.io/manifest.json` (v3.0.14, 8 catalogs): added in Settings with master on (auto-enabled), saved home takeover rendered 6 rows (`Popular`/`New`/`Featured` × Movies/Series), skipped unsupported `lastVideosIds`/`calendarVideosIds`, kept genre-required `New` rows working, exposed genre/search controls, and made no `/api/home`/`/api/list` requests while Stremio rows rendered/returned. Clicking seeded catalog series/movie cards resolved to local titles showing cast lines, and the 15-episode series used the 10-row scroll preview; zero page errors.

### Decisions / open follow-ups

- Cinemeta browser smoke used the live network and seeded local titles matching the live catalog ids (not part of the offline test suite); committed tests remain offline/deterministic with a Cinemeta-like catalog fixture.
- No push/deploy.

## 2026-12-30 — Stremio home row custom genre menus, All default, expandable multiline rows

### What changed

- **Custom row menus + All default (`public/js/stremio.js`, `public/js/views.js`)** — exported `CATALOG_ALL_GENRE = 'All'` and `catalogGenreChoices(catalog)`: every genre row menu lists **All** first; optional genre extras use `''` (bare unfiltered request), while required extras use a declared `All` or optimistically `genre=All` with `fallbackGenre` = first declared genre. Required optimistic-All rows retry with fallback on an empty/failed non-aborted response, record the row in module-level `stremioAllUnsupported` for the SPA session, remove **All** from that row's menu, and default to fallback on later visits (empty cached optimistic-All pages are also skipped/retried). Replaced the row's native `<select>` with shared `createMenuSelect` (`.menu-select` styling), closing open menus before home repaints.
- **Expandable multiline rows (`public/js/views.js`, `public/js/ui.js`, `public/css/app.css`)** — `rowSection` accepts `titleAction` and wraps the title in `.row-title-wrap`; each Stremio row adds a `>` `.row-expand-btn` (rotates to down when expanded, `aria-expanded`/label updated). Collapsed rows hide `.row-stremio-more`; clicking the arrow toggles `.row.is-expanded`, wrapping `.row-track` cards multiline and hiding horizontal arrows; **Load more** appears below the cards. Load more appends deduped cards directly to the existing `.row-track` (no `paintStremioOutput` rebuild), preserving DOM nodes, expansion and page/row scroll, updates cache/state, and syncs button visibility.
- **Cache-hit state fix** — `buildStremioOutput` now hydrates row state (`items`/`hasMore`/`nextSkip`) from cached first pages so expand/Load more work on fresh cache hits; a `paged` flag stops stale first-page refreshes from truncating rows already loaded with **Load more**.
- **Release query + docs/tests** — bumped `?v=20261230-3` to `?v=20261230-4` across `public/index.html` and `public/js/*.js`; updated `AGENTS.md`, `README.md`, `architecture.md`, `known-issues.md`; added `catalogGenreChoices` unit coverage in `tests/stremio.test.mjs` and home-row menu/expand/multiline/cache-hydration assertions in `tests/views.test.mjs`.

### Verification

- `npm test` **251/251 pass**; `git diff --check` clean.
- Live Playwright AIO Metadata smoke (`/tmp/opencode/check-stremio-aio.mjs`, v4.3.2, live manifest): 6 movie/series rows render with no `/api/home`/`/api/list` traffic; every row uses `.menu-select` (no native select) defaulting to **All**; required `tvdb.trending` optimistically requests `/genre=All.json` and renders cards while optional `tmdb.top`/`tmdb.top_rated` request bare URLs; opening the menu shows All first/selected, picking Action filters with `/genre=Action.json`, picking All returns to the bare page; collapsed rows hide all 6 Load more buttons; expanding wraps 20 cards into 5 card lines, hides arrows, shows **Load more**, keeps page scroll; Load more appends 20 more cards (20→40) with the original first card DOM node preserved, row stays expanded/scroll steady, requests `skip=20`; collapsing restores horizontal track and hides Load more; 390px mobile checks fit with no overflow; zero page errors. Screenshots: `/tmp/opencode/stremio-aio-desktop.png`, `/tmp/opencode/stremio-aio-mobile.png`.
- Live Playwright Cinemeta regression smoke (`/tmp/opencode/check-stremio-cinemeta.mjs`) passed; targeted fallback smoke (`/tmp/opencode/check-cinemeta-all-fallback.mjs`) confirmed required `New` rows try `genre=All` once, fall back to `genre=2026`, remove **All** from the menu and render cards, zero page errors.

### Decisions / open follow-ups

- Optional genre extras omit `genre` for All instead of sending synthetic `genre=All`; required extras prefer a declared `All` and otherwise probe optimistic `All` once per SPA session before removing it from the menu.
- No push/deploy.

## 2026-12-30 — Stremio anime catalog support (AIO Metadata MAL rows)

### What changed

- **Anime catalog types (`public/js/stremio.js`)** — accepted catalog types `movie`, `series`, `anime`, `anime.movie`, `anime.series` in manifest normalization and stored-addon repair (non-title types such as `person`/`collection`/`Trakt` stay dropped); `selectStremioCatalogs` labels `anime` rows `Anime` (`anime.movie`/`anime.series` labelled accordingly), and `fetchCatalogPage` derives a movie/series fallback from the catalog type while each item keeps its meta `type`. `catalogMeta` normalizes `anime.*` item types and reads AIO's `_tmdbId`/`_imdbId` fields alongside standard ids.
- **Generic-id meta fallback fix (`public/js/views.js`)** — `openStremioItem` now actually tries the source addon `/meta/<type>/<id>` endpoint when an item has a generic id (e.g. `mal:`/`kitsu:`/`tvdb:`) and no IMDb/TMDB ids, re-enters resolution with returned ids, and still falls back to posting `genericId` to the server (`tvdb:` series) when meta yields none. Unexpected meta errors are logged instead of swallowed.
- **Tests/docs/release** — added anime manifest/stored-addon/catalog-meta/catalog-fetch coverage in `tests/stremio.test.mjs` and generic-meta-fallback source assertions in `tests/views.test.mjs`; documented supported catalog types and the Settings Refresh requirement for existing stored addons in `README.md`, `architecture.md`, `known-issues.md`, `AGENTS.md`; bumped `?v=20261230-4` → `?v=20261230-5`.

### Verification

- `npm test` **254/254 pass**; `git diff --check` clean.
- Live Playwright AIO Metadata smoke (`/tmp/opencode/check-stremio-aio-anime.mjs`, v4.3.2): 8 rows render (six movie/series + `AIO · MAL Top Movies · Anime` / `AIO · MAL Top Series · Anime`), anime rows request `/catalog/anime/...`, cards keep `Movie`/`Series` meta labels, custom All-first menus/expand/pagination/mobile/no-home-traffic checks all pass; zero page errors.

### Decisions / open follow-ups

- AIO's search anime catalogs (`anime.movie`/`anime.series`) are normalized but still skipped on home because they require `search`; search/calendar/similar movie/series catalogs remain skipped as before. `showInHome` is not honored (TVDB Trending with `showInHome: false` continues to render).
- Existing stored AIO addons do not automatically gain the two anime catalogs (older normalization dropped them); click **Refresh** on the addon in Settings. No push/deploy.

## 2026-12-30 — Generic Stremio ids are fallback-only (AIO MAL card fixes)

### What changed

- **Client (`public/js/views.js`)** — `openStremioItem` builds `type`/`imdbId`/`tmdbId` first and sets `genericId` only when neither IMDb nor TMDB id is present, so AIO MAL cards (`id: "mal:5114"` with `imdb_id: tt1355642`, `_tmdbId: 31911`) no longer post the unsupported wrapper namespace alongside usable ids.
- **Server (`server/catalog.js`)** — `resolveStremioTitle` still validates the `genericId` shape but only enforces the namespace allowlist (`tvdb:` series only; `mal:`/`kitsu:` → `400 unsupported_id`) when no IMDb/TMDB id was supplied; valid IMDb/TMDB ids take precedence.
- **Tests/docs/release** — added combined-ID regression cases in `tests/api.test.mjs` and client generic-gating assertion in `tests/views.test.mjs`; documented fallback-only generic semantics in `README.md`, `architecture.md`, `known-issues.md`, `AGENTS.md`; bumped `?v=20261230-5` → `?v=20261230-6`.

### Verification

- `npm test` **254/254 pass**; `git diff --check` clean.
- Live Playwright AIO FMA repro (`/tmp/opencode/check-click-mal.mjs`): request is now `{"type":"series","imdbId":"tt1355642","tmdbId":31911}` with no `genericId`; against the TMDB-disabled test server the error is `503 tmdb_unavailable` instead of `400 unsupported_id` (with TMDB configured it resolves/imports normally).

### Decisions / open follow-ups

- Genuinely ID-less MAL/Kitsu items still try addon `/meta` then fail with `400 unsupported_id`; title+year TMDB search fallback is not implemented. Pushed as `b2693f9`.

## 2026-12-30 — Hide placeholder-only Stremio genre menus; save live smoke scripts

### What changed

- **Genre placeholder handling (`public/js/stremio.js`, `public/js/views.js`)** — `cleanCatalogGenreOptions` drops case-insensitive placeholder `None` options (shared by `normalizeCatalogExtras` and `catalogGenreOptions`), so AIO's MAL `genre: { options: ["None"] }` rows normalize to `genreOptions: []` and request their bare `/catalog/anime/...json` pages. `rowControls` now returns `null` (and omits the whole `.row-stremio-controls` wrapper) when no genre/search controls remain, and only renders a genre menu when filtered options leave more than All; MAL rows therefore show no All/None picker while real catalog rows keep their custom All-first menus.
- **Smoke scripts saved (`scripts/smoke/`)** — portable Playwright loader (`playwright.mjs`, `PLAYWRIGHT_MODULE`/`CHROMIUM_PATH`/`SMOKE_SCREENSHOT_DIR`) plus `stremio-aio.mjs` (updated to assert MAL rows hide menus and only 6 filterable rows render custom menus) and `stremio-mal-click.mjs` (asserts FMA posts `imdbId`/`tmdbId` without `genericId` and avoids `unsupported_id`) with `scripts/smoke/README.md`; documented them in `README.md`.
- **Tests/docs/release** — updated `tests/stremio.test.mjs` (placeholder None filtered, `genreOptions: []`, `catalogGenreOptions` mixed placeholder + real option) and `tests/views.test.mjs` (`showGenre`/no-controls guard); updated `AGENTS.md`, `README.md`, `architecture.md`, `known-issues.md`; bumped `?v=20261230-6` → `?v=20261230-7`.

### Verification

- `node --no-warnings --test tests/stremio.test.mjs tests/views.test.mjs` **61/61 pass**.
- Live smoke `PLAYWRIGHT_MODULE=... node scripts/smoke/stremio-aio.mjs`: 8 rows render, six filterable rows use custom All-first menus, both MAL rows have no menu/controls and no fake genre request, expand/Load more/mobile/no-home-traffic and zero page errors pass.
- Live smoke `PLAYWRIGHT_MODULE=... node scripts/smoke/stremio-mal-click.mjs`: FMA post is `{"type":"series","imdbId":"tt1355642","tmdbId":31911}`, response is `503 tmdb_unavailable` (TMDB disabled test server), no old mal: error.

### Decisions / open follow-ups

- Placeholder filtering is limited to `None`; catalogs declaring empty options or only `All` also hide the menu because fewer than two choices remain.
- Smoke scripts are manual/live-network only and stay out of `npm test`. Not pushed (commit only, per request).

## 2026-12-30 — Title page scroll chaining past episode list

### What changed

- **Episode list CSS (`public/css/app.css`)** — removed `overscroll-behavior: contain` from `.ep-list.is-scrollable` (left default auto with a comment). Wheel/touch scrolling inside the scrollable 10-row episode preview now chains to the title page once the list reaches its top/bottom edge instead of trapping the page.
- **Tests/docs** — added a `tests/views.test.mjs` assertion that the scrollable episode list does not use `overscroll-behavior: contain`; documented scroll chaining in `architecture.md` and `known-issues.md`.

### Verification

- Playwright scroll reproduction (seeded 20-episode series on local server): before the change, wheeling inside `.ep-list` scrolled the list to its end and then left `window.scrollY` frozen at 500; after the change, wheel input continues scrolling the title page once the list hits its edge.
- `node --no-warnings --test tests/views.test.mjs` passes.

### Decisions / open follow-ups

- Preserved the existing first-10-episodes inner scroll preview; only the scroll trap was removed. Not pushed.

## 2026-12-30 — Required Stremio genre defaults (no fake All for AIO TVDB)

### What changed

- **Manifest genre defaults (`public/js/stremio.js`, `public/js/views.js`)** — `normalizeCatalogExtras` now keeps a declared `genre` `default` only when it canonicalizes to a cleaned real option, persists it in normalized/stored extras and conditional `genreDefault`, and recognizes stored normalized `required: true` extras during repair. `catalogGenreChoices` keeps **All** first only for optional genre extras (bare URL) or required catalogs that explicitly declare an `All` option; required catalogs without declared `All` expose only real genres and default to the manifest default or first declared option. Only a degenerate required-genre catalog with zero declared options still falls back to `genre=All` (no menu). Removed the synthetic optimistic-All probe/fallback/session state (`stremioAllUnsupported`) from `views.js`; rows now request the chosen real genre directly (AIO TVDB Trending requests `/genre=Action` and labels the menu **Action**; Cinemeta `year` starts at its first year option).
- **Tests/docs/smoke/release** — added `tests/stremio.test.mjs` coverage for manifest default normalization/canonicalization/invalid fallback, stored default repair, and required genre choices (255 tests pass); updated `tests/views.test.mjs` static assertions; updated `scripts/smoke/stremio-aio.mjs` to assert TVDB Action requests/menu without fake All and adjusted Load more count check; updated `AGENTS.md`, `README.md`, `architecture.md`, `known-issues.md`, `scripts/smoke/README.md`; bumped `?v=20261230-7` → `?v=20261230-8`.

### Verification

- `npm test` **255/255 pass**; `git diff --check` clean.
- Live AIO smoke passed: TVDB Trending Series/Movies request `genre=Action` (no `genre=All`), menus default to Action with real genres only and no All, optional TMDB rows still use All/bare URLs, MAL rows hide menus, expand/Load more/mobile/no-home-traffic/zero page errors pass.

### Decisions / open follow-ups

- Live AIO `/genre=All` currently returns unfiltered data (50 series) while bare/`Action` returns Action-filtered data (19 series); Reelraid no longer depends on that undeclared behavior and follows manifest default `Action`.
- Stored addons whose saved extras predate default persistence fall back to their first declared genre until Settings **Refresh** fetches the manifest. Not pushed (commit only).
