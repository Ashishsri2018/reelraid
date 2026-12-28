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
