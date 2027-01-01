# API and player reference

Endpoints and external behavior. Setup/env: [configuration.md](configuration.md). Providers/checks: [providers.md](providers.md). Internal contracts: [architecture.md](architecture.md). Caveats: [known-issues.md](known-issues.md).

## Catalog (TMDB)

- Sections Movies/Series/Anime sync from TMDB (trending/popular/top-rated); home/browse refresh stale sections. `/api/home` waits for refresh: 6 movie/series rows + 3 anime rows. No TMDB key → `{billboard: [], rows: [], tmdb: false}` plus guidance (unless Stremio is active).
- **Anime** (`/anime`, `type=anime`) is a curated view over ordinary movie/series rows (TMDB discover: genre 16 + Japanese); search/import is lazy. Sync markers/backoff: [architecture.md](architecture.md).

## Preferences (`rr_prefs_v1`)

```json
{"streamLanguage":"any","subtitleLanguage":"any","preferredResolution":"auto","favoriteProviders":[],"autoSwitchOnFail":true,"pauseWhenHidden":true,"stremioEnabled":false,"stremioAddons":[],"stremioTimeoutSec":60}
```

Bad fields normalize individually; failed writes fall back to memory for the visit.

- **Ranking**: favorites → stream language → exact resolution → subtitle language → server order. Nothing is dropped; unmet prefs show `!` notes. Pref changes re-sort but only switch source at playback start.
- **Badges/menus**: kind/quality/language + grouped subtitles (`Subs English(5), Spanish`); extra actions sit behind **More actions**. Captions choice overrides the subtitle pref for the session.

## Playback transport

Per source, in order:

1. **Direct** — header-free links only, after **Play direct** consent (per-tab `rr_direct_consent_v1`).
2. **Manifest-only** (HLS/DASH) — server relays the manifest, segments go direct. Direct/manifest failures advance here automatically.
3. **Full proxy** — all media via the server, only after the **Use full proxy** prompt (**Cancel**/Escape resumes failover).

Header-bearing HLS/DASH without a direct link start at manifest-only (unless consent is `deny`). Codec failures skip transport retries. **Try again** reloads the current source keeping resume. Watchdog/hidden-tab/saver/reload-restore contracts: [architecture.md](architecture.md); limits: [known-issues.md](known-issues.md).

## Stremio addons

Browser-only (server never fetches addon URLs), off by default. Server endpoints: `POST /api/stremio/resolve`, `POST /api/stremio/proxy`. Protocol limits, genre-menu and takeover rules: [architecture.md](architecture.md); caveats: [known-issues.md](known-issues.md).

- **Settings**: add by HTTPS manifest URL (≤20, deduped); new addons auto-enable if the master switch is on. Refresh/edit preserve Enabled (favorite migrates on address change; failures leave the row). Configure opens a new tab. `stremioTimeoutSec` 5–180 (default 60) covers fetch + link prep. Supported catalog types and the Refresh requirement: [README.md](README.md).
- **Link prep**: browser sends candidates to `/api/stremio/proxy`; only validated results survive (signed URL, optional `directUrl`/`manifestProxyUrl`/signed subtitles). Page-style links (PenguPlay, PixelDrain, HubCloud/HubDrive, FshareTV, Cno, `*.workers.dev/d/*`) are resolved server-side; torrents/non-media rejected. Quality guessed from URL/name, else `Auto`.
- **Endpoints**: `/api/stremio/proxy` takes 1–20 `{url, resolve?, headers?, subtitles?}` → ordered `{ok:true,url,kind,manifestProxyUrl?,directUrl?,subtitles?}` / `{ok:false,error}`. `/api/stremio/resolve` takes `{type, imdbId?, tmdbId?, genericId?}` (≥1 id) → `{slug, title}`, importing from TMDB when configured.

## Signed proxy (`server/proxy.js`)

`GET|HEAD /api/proxy?t=<token>` (HMAC-signed, expiring; payload `{u,h,exp,x?,m?,s?}`); `/api/proxy/p/:token/*splat` serves DASH paths.

- Token validated before fetching (`403` if bad/expired); `http(s)` only, private/loopback targets and redirect hops rejected after DNS checks.
- `Range`/`HEAD` pass through; `?dl=1` downloads skip caches. HLS manifests rewrite segment/key links to signed URLs (same-site or `PROXY_ALLOW_HOSTS`).
- `m: 1` manifest-only and `s: 1` subtitle-only rules, token flags, and path confinement: [architecture.md](architecture.md). Tokens are signed, not encrypted — no secrets in provider templates.

## Admin panel

`/admin` (new tab), bearer token or login form (`POST /api/admin/auth`, `sessionStorage`); repeated failures back off per IP (`429`).

- **Overview**: counts, open reports, watchlist/progress totals, ffprobe/TMDB status, last sync, memory.
- **Providers**: CRUD + **Test** (drafts validated against TMDB 550 / 1399 S1E1; direct = stream check, embed = 2xx + framing allowed + no captcha, else `FAILED` + guidance). Id collisions `409`; built-in fields locked.
- **Reports/Catalog**: filter/resolve reports; TMDB search/import; force full sync.

## HTTP API

Public `/api` (per-IP limits; errors `{error:{code,message}}`; JSON ≤128 KB):

| Method & path | Description |
|---|---|
| `GET /health`, `/config` | Status; site name + TMDB flag |
| `GET /providers` | Enabled `{id,name,kind,priority,language,subtitleLanguages}` |
| `GET /art/:kind/:file` | Generated poster/backdrop SVG |
| `GET\|HEAD /proxy?t=&dl=1`, `/proxy/p/:token/*splat` | Signed proxy / DASH path proxy |
| `GET /home` | Billboard/rows (refreshes stale TMDB) |
| `GET /genres?type=movie\|series\|anime` | Genre counts |
| `GET /titles?type=&genre=&sort=&q=&page=&perPage=` | Browse (`popular\|rating\|newest\|release\|title`) |
| `GET /search?q=` | Local + TMDB search, deduped |
| `GET /titles/:slug`, `/titles/:slug/season/:season` | Detail (cast + `castMembers` id/character/`w45` face, seasons/progress/similar); season episodes 0–500 |
| `GET /person/:id` | TMDB person (bio, `w185` profile) + imported filmography (`movies`/`series` with character); 400 bad id, 404 unknown, 503 TMDB-off without a cached person |
| `GET /titles/:slug/sources?season=&episode=&embedProbe=1` | Sources + skipped; `embedProbe=1` adds embed checks |
| `POST /watchlist/:id`, `GET /list`, `POST /progress`, `DELETE /progress/:id` | Per-browser watchlist/progress |
| `POST /reports` | Report title/episode/provider |
| `POST /stremio/resolve` | Stremio id → local title (TMDB import) |
| `POST /stremio/proxy` | Prepare 1–20 Stremio links |

Admin (`/api/admin`, bearer): `POST /auth`, `GET /overview`, `GET|POST /providers`, `DELETE /providers/:id`, `POST /providers[/:id]/test`, `GET /reports?resolved=0|1`, `POST /reports/:id/resolve`, `POST /sync`, `GET /tmdb/search?q=`, `POST /import`.

## Routes, tests, layout

Routes: `/` · `/movies` · `/series` · `/anime` · `/search?q=` · `/title/:slug` · `/person/:id` · `/watch/:slug?season=&episode=` · `/list` · `/admin`. Vanilla JS SPA, no bundler (`npm run build` → `dist/public/`); CSP/headers: [architecture.md](architecture.md). Person pages cache their JSON payload (image URLs only, never image bytes) in browser `localStorage` (`rr_person_v1:<id>`, 24 h) for instant paints and revalidate against the server.

`npm test` (`tests/*.test.mjs`): real server on a free port, temp `DATA_DIR`, TMDB off, network stubbed — fully offline. Manual Playwright smokes in `scripts/smoke/` (not in `npm test`).

```
server/   index app config db catalog tmdb providers streamcheck waf proxy
          stremio-media dash memory auth art util routes/{api,admin}.js
public/   index.html favicon.svg css/app.css js/*.js vendor/{hls,dashjs}.min.js
scripts/  seed.js build-assets.mjs shell-css.mjs smoke/
tests/    helpers.mjs *.test.mjs
```
