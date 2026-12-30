# API and internals

Technical reference: endpoints, the signed proxy, player behavior, and the Stremio protocol. For setup see [configuration.md](configuration.md); for providers see [providers.md](providers.md); for design invariants see [architecture.md](architecture.md).

## Catalog (TMDB) and home fallback

- TMDB syncs per section — Movies (trending/popular/top-rated), Series, Anime. Home/browse refresh stale sections; freshness markers are `collections_synced_at:movie|series|anime` with TTL `COLLECTIONS_TTL_HOURS`. A failed sync leaves the marker unset and backs off 5 minutes (`collections_retry_after:<type>`). Admin → Catalog → Sync forces all sections.
- `/api/home` waits for the refresh and returns 6 movie/series rows + 3 anime rows. With no TMDB key configured it returns `{billboard: [], rows: [], tmdb: false}` plus guidance, unless Stremio addons are active.
- **Anime** (`/anime`) curates ordinary `movie`/`series` rows from 3 TMDB discover queries (`with_genres=16`, `with_original_language=ja`): `trending_anime`, `popular_anime_movies`, `top_anime`. Detail/playback/browse treat anime like its underlying type; `/api/titles?type=anime` and `/api/genres?type=anime` filter by membership. Search/import for anime is lazy (on demand).

## Viewer preferences and the player

Preferences live in `localStorage['rr_prefs_v1']`, defaulting to:

```json
{"streamLanguage":"any","subtitleLanguage":"any","preferredResolution":"auto","favoriteProviders":[],"autoSwitchOnFail":true,"pauseWhenHidden":true,"stremioEnabled":false,"stremioAddons":[],"stremioTimeoutSec":60}
```

Bad fields are normalized individually; if storage writes fail, preferences fall back to memory for that visit.

### Source ranking

- `sortSources` orders sources: favorites → stream language → exact resolution match → subtitle language → server order. It never drops a source; unmet preferences are flagged with `!` notes. The preferred source starts playback.
- Changing preferences re-sorts and only switches the active source at playback start.
- Dates must be strict `YYYY-MM-DD`; season 0 is valid. Badges show stream kind/quality/language and grouped subtitles (e.g. `Subs English(5), Spanish` via `subtitleLanguageSummary`). Extra actions (download, embed help, report) are collapsed behind **More actions** in the underbar.
- Captions choice overrides the subtitle-language preference for the session. Quality offers Auto, HLS levels, and direct-stream alternatives.

### How playback reaches you (transport)

In order, per source:

1. **Direct** — only after you tap **Play direct** (per-tab consent in `sessionStorage['rr_direct_consent_v1']`: `'allow'`/`'deny'`, memory fallback). Only offered for header-free links.
2. **Manifest-only** (HLS/DASH) — Reelraid relays just the manifest; media segments load directly from the provider. Direct or manifest failures advance here automatically.
3. **Full proxy** — media flows through Reelraid. This is never silent: a **Use full proxy / Cancel** prompt appears first (**Cancel**/Escape resumes failover). Choosing it applies only to that source, reloads immediately, and keeps your resume point.

Header-bearing HLS/DASH without a direct link try manifest-only first (unless consent is `'deny'`). Codec problems skip transport retries and move straight to the next source. Per-player fallback marks reset whenever you pick a source, on auto-failover, **Try next source**, and **Try again** (which reloads the current source, keeping your resume point). Manual picks/retries play immediately; automatic/restore starts don't.

### Controls, saving data, and hidden tabs

- Single-click never pauses; double-click is fullscreen. Space/K and on-screen controls play/pause. At ≤480px, skip and PiP buttons hide. Controls auto-hide after 4s while playing (never while menus are open).
- Hidden tabs: the stall watchdog and error counting pause, fatal errors are deferred until you return, and playback resumes if the browser paused it (unless you paused it yourself). With `pauseWhenHidden` on (default), playback pauses and HLS loading stops (PiP excepted).
- Data saver: Data Saver/small connections cap quality (480p/360p, no autoplay), 3G or a discharging battery at ≤20% caps at 720p. Buffers are shorter in saver mode.
- A stream that makes no progress for 20s fails over; 4 consecutive non-fatal HLS errors without progress also fail. Progress is saved every 30s and on pause/hide/unload.
- Reload restore: after a page reload the player reopens your last source, remembered in `sessionStorage['rr_watch_source_v1:<titleId>:<season>:<episode>']` (consumed once, reloads only — including late-arriving Stremio sources). A fresh navigation starts from the top-ranked source.

### Loading

- Player/admin/settings and the HLS/DASH libraries load on demand (15s shared loader with cleanup/retry). CSS is inlined into the page shell; assets use gzip/ETag/304.
- Boot prefetches home data only when Stremio home is inactive; home and Stremio catalogs use short-lived in-memory caches (stale content shows instantly, then refreshes).
- Cards use smaller images (`w780`), heroes larger (`w1280`); posters fall back to a generated SVG.

## Stremio addons

Addons run **entirely in the browser** — the server never fetches addon URLs. They are off by default (`stremioEnabled`, and each stored addon starts disabled). The server only maps Stremio ids to local titles (`POST /api/stremio/resolve`) and prepares stream links (`POST /api/stremio/proxy`). See [known-issues.md](known-issues.md) for addon caveats.

### Settings

- Add an addon by its manifest URL (HTTPS; `/manifest.json` suffix optional). New addons auto-enable when the master switch is on. Up to 20 addons, deduplicated by manifest URL.
- Refresh/edit preserve the enabled state, move your favorite star if the addon address changes, and leave the row untouched on failure. Configure opens the addon's own page in a new tab.
- Timeout (`stremioTimeoutSec`, 5–180s, default 60) covers fetching and link preparation.
- Catalog types supported: `movie`, `series`, `anime`, `anime.movie`, `anime.series` (anime items keep their underlying movie/series type for cards and playback). Addons stored before a type was supported need a **Refresh** in Settings.

### How links are prepared

- The browser asks each addon for streams in parallel (per its declared resources/id prefixes; IMDb id preferred, else `tmdb:<id>`; series append `:season:episode`), then sends candidates to `/api/stremio/proxy` in batches of ≤20 items / ≤96 KB, 2 batches at a time. A failed batch drops only its own links; your timeout/cancel drops everything.
- Only safe results survive: a signed proxy URL, plus — when valid — a header-free `directUrl`, an HLS/DASH `manifestProxyUrl`, and signed subtitle links. Stale or invalid values are deleted. Raw addon subtitle URLs never reach the player; subtitles are proxied as sanitized WebVTT.
- Playable links must be HTTPS (loopback HTTP allowed for tests), reasonable length, without credentials or private targets. Known page-style links (e.g. file-host pages) are resolved to real media by the server; torrents and non-media files are rejected. Quality is guessed from the URL/name (`2160p/4k…240p`), else `Auto`.

### Home, search, and genre menus

- When Stremio rows render, they come first and the TMDB home stays hidden (no home/list requests are made). The TMDB fallback loads only if no rows render or every selected catalog fails/is empty.
- Each row is labeled `<addon> · <catalog> · Movies|Series|Anime`, with an inline genre/search menu: a declared `All` comes first and is selected; otherwise the manifest default (or first real genre) is used — never an invented `All`. Rows with only placeholder genres (`None`) hide the menu. **Load more** appears only after expanding a row with `>`, and appends the next page in place.
- Clicking a card: IMDb/TMDB ids go straight to the server resolver. Generic ids (e.g. `mal:`, `kitsu:`, `tvdb:`) are fallback-only — tried against the addon's `/meta` first, then the server (which resolves `tvdb:` via TMDB). Wrapper ids are ignored when a valid IMDb/TMDB id exists.

### Watch page

- The watch page shows progress per addon ("Searching Stremio addons…", counts, timeouts). Prepared sources are appended to the player as they arrive without interrupting playback; local sources start immediately. Toggling an addon off/on, or its reload button, refreshes just that addon's sources.
- Endpoints: `POST /api/stremio/proxy` takes 1–20 items `{url, resolve?, headers?, subtitles?}` and returns ordered `{ok: true, url, kind, manifestProxyUrl?, directUrl?, subtitles?}` / `{ok: false, error}` results. `POST /api/stremio/resolve` takes `{type, imdbId?, tmdbId?, genericId?}` (at least one id) and returns `{slug, title}`, importing the title from TMDB when configured. Errors use `{error: {code, message}}` with `400`/`404`/`502`/`503` as appropriate.

## Signed proxy (`server/proxy.js`)

All proxied media goes through temporary signed URLs: `GET|HEAD /api/proxy?t=<token>`, where the token is a base64url payload plus an HMAC signature using `SECRET`. Payload: `{u, h, exp, x?, m?, s?}` (target URL, sanitized headers, expiry, cross-host flag, manifest-only flag, subtitle-only flag). `/api/proxy/p/:token/*splat` serves DASH segment paths.

- **Safety**: the token is validated before any network access; tampered/expired tokens get `403`. Only `http(s)` without credentials; private/loopback/reserved target addresses are rejected after DNS checks, and every redirect (max 5) is re-checked.
- **Streaming**: `Range` and `HEAD` pass through; downloads (`?dl=1`) skip caches. Small complete responses and MP4 tail ranges are cached in memory up to `PROXY_CACHE_MB`.
- **HLS**: manifests are rewritten so segment/variant/key links point back through signed proxy URLs (same-site, or hosts in `PROXY_ALLOW_HOSTS`; cross-host Stremio tokens also allow public off-site links).
- **Manifest-only (`m: 1`)**: only the manifest is relayed — links inside are rewritten to absolute direct provider URLs. No media, caching, or downloads; the path proxy rejects these tokens. Unsafe/private references are rejected rather than exposed.
- **Subtitle-only (`s: 1`)**: only sanitized WebVTT (≤2 MiB) is served — SRT is converted, markup stripped. Never media, never cached as media. Tokens are signed, not encrypted — never put secrets in provider templates.

## Admin panel

`/admin` (opens in a new tab so playback isn't interrupted) uses the admin token: `Authorization: Bearer <ADMIN_TOKEN>`, or the login form (`POST /api/admin/auth`, stored in `sessionStorage`). Repeated failures trigger a per-IP backoff (`429`).

- **Overview**: content counts, open reports, watchlist/progress totals, ffprobe/TMDB status, last catalog sync, memory use.
- **Providers**: list/add/edit/enable/disable/delete/**Test**. Name-derived id collisions return `409` (send the existing id to edit); built-in fields are locked (only priority/enabled change). **Test template** validates a draft against sample titles (movie 550, series 1399 S1E1): direct links run the stream check; embeds must return 2xx, allow framing, and show no captcha — otherwise `FAILED` with guidance.
- **Reports/Catalog**: filter and resolve reports, jump to the title; search/import titles from TMDB; force a full catalog sync.

## HTTP API

Public `/api` (per-IP rate limits; errors are `{error: {code, message}}`; JSON bodies ≤128 KB):

| Method & path | Description |
|---|---|
| `GET /health`, `/config` | Health status; site name and whether TMDB is configured |
| `GET /providers` | Enabled providers `{id, name, kind, priority, language, subtitleLanguages}` |
| `GET /art/:kind/:file` | Generated poster/backdrop SVG |
| `GET\|HEAD /proxy?t=&dl=1`, `/proxy/p/:token/*splat` | Signed stream proxy / DASH path proxy (`dl=1` = download) |
| `GET /home` | Home billboard and rows (refreshes stale TMDB sections) |
| `GET /genres?type=movie\|series\|anime` | Genre counts for a section |
| `GET /titles?type=&genre=&sort=&q=&page=&perPage=` | Browse titles (`popular\|rating\|newest\|release\|title`) |
| `GET /search?q=` | Search local catalog + TMDB, deduplicated |
| `GET /titles/:slug` | Title detail: cast, seasons/episodes, your progress/watchlist, similar titles |
| `GET /titles/:slug/season/:season` | Episodes for a season (0–500), loaded on demand |
| `GET /titles/:slug/sources?season=&episode=&embedProbe=1` | Playable sources + skipped ones; `embedProbe=1` adds embed checks |
| `POST /watchlist/:id`, `GET /list`, `POST /progress`, `DELETE /progress/:id` | Your watchlist and continue-watching progress (per-browser cookie) |
| `POST /reports` | Report a broken title/episode/provider |
| `POST /stremio/resolve` | Map a Stremio id to a local title (imports from TMDB if needed) |
| `POST /stremio/proxy` | Prepare 1–20 Stremio links (sign direct media, resolve pages) |

Admin (`/api/admin`, bearer token): `POST /auth`, `GET /overview`, `GET|POST /providers`, `DELETE /providers/:id`, `POST /providers[/:id]/test`, `GET /reports?resolved=0|1`, `POST /reports/:id/resolve`, `POST /sync`, `GET /tmdb/search?q=`, `POST /import`.

## Front-end routes and security headers

Routes: `/` home · `/movies` · `/series` · `/anime` · `/search?q=` · `/title/:slug` · `/watch/:slug?season=&episode=` · `/list` · `/admin`

The site is a vanilla JavaScript single-page app (`public/js/`, no bundler; `npm run build` minifies into `dist/public/`). Security headers include a strict CSP (scripts from `'self'` only, no inline scripts or `unsafe-eval`; frames `https:`; media `blob:`/`https:`), `nosniff`, and same-site framing (`X-Frame-Options: SAMEORIGIN`, `frame-ancestors 'self'`). Details: [architecture.md](architecture.md).

## Tests and project layout

`npm test` runs the Node test suite (`tests/*.test.mjs`). Tests start a real server on a free port with a temporary data directory, TMDB disabled, and a fixed admin token; proxy/WAF tests stub the network, so everything runs offline. There are also manual Playwright smokes in `scripts/smoke/` (not part of `npm test`).

```
server/   index.js app.js config.js db.js catalog.js tmdb.js providers.js
          streamcheck.js waf.js proxy.js stremio-media.js dash.js memory.js
          auth.js art.js util.js routes/{api,admin}.js
public/   index.html favicon.svg css/app.css
          js/{app,api,ui,views,player,admin,prefs,settings,stremio,swr-cache}.js
          vendor/{hls,dashjs}.min.js
scripts/  seed.js build-assets.mjs shell-css.mjs smoke/
tests/    helpers.mjs *.test.mjs
```
