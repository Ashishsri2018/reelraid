# Reelraid

A self-hosted movie, series & anime streaming site: browse, search, title pages with seasons and episodes, a player that handles MP4, HLS and DASH, a per-browser watchlist, continue-watching progress, problem reports, and a token-protected admin panel.

> **Disclaimer:** Reelraid is a browser interface only. It stores no master copies of any media and owns none of the content it can play. Embeds, consented direct plays and HLS/DASH streams fetched through a manifest-only proxy load media browser→provider at playback time (only the manifest is relayed by the server in that mode); fully proxied plays relay bytes through the server transiently (with a short-lived in-memory cache) — Reelraid does not keep a library of its own. Metadata/artwork comes from TMDB or the providers you configure. All trademarks, artwork, and media belong to their respective owners. Reelraid is not affiliated with TMDB, Stremio, or any provider it can point to. Operators are responsible for only configuring providers and addons they are permitted to use, and for complying with applicable laws in their jurisdiction.

> **License:** Reelraid's own code is released under the [MIT License](LICENSE) unless a separate license file states otherwise. Third-party dependencies keep their own licenses (see `package.json` / `node_modules`); TMDB metadata and artwork remain TMDB's and are subject to TMDB's terms.

Every stream the site lists is meant to actually play in a browser. Add a TMDB key for the catalog, and configure your own direct or embed providers from the admin panel. Viewers can also connect their own Stremio addons from the Settings dialog; those catalogs and source links are fetched by the browser and are off by default.

## Requirements

- **Node.js 22.5+** (uses the built-in `node:sqlite` module; start scripts pass `--no-warnings`)
- **ffprobe** (from ffmpeg) — optional but recommended. Direct providers are codec-checked with ffprobe before a stream is listed. Without it, direct streams fall back to a container/content-type check.

## Quick start

```bash
npm install
npm start
```

Open `http://localhost:8080`. The first start creates `data/reelraid.db`, a signing key at `data/secret.key`, and an admin token at `data/admin-token.txt` (also printed in the console). The admin panel lives at `/admin`; the Admin links in the header and footer open it in a new tab so opening admin from a watch page leaves playback untouched.

Put `TMDB_API_KEY=...` (or `TMDB_READ_TOKEN=...`) in `.env` to turn on live metadata, TMDB collections for Movies, Series and Anime, search against TMDB, and admin import. Home triggers a TMDB collection refresh when stale (TTL + in-flight dedupe) and renders the cached rows; each section also refreshes its own scope on browse. With no TMDB key the catalog stays empty until titles are imported or a Stremio catalog addon is enabled in Settings.

Other scripts:

```bash
npm run seed    # seed the free embed providers into the DB without starting the server
npm run dev     # start with node --watch
npm test        # run the test suite (node:test, isolated temp DATA_DIR per suite)
```

## Features

- **Catalog**: Movies, Series and Anime sections. TMDB collections load on demand per section and refresh when stale on Home; Anime is a curated view over ordinary movie/series rows from TMDB's Animation + Japanese-language discover queries. Home page with a billboard and rows (Continue Watching plus TMDB collections when configured, or the TMDB fallback catalog when Stremio addons are disabled or produce no rows), browse with type/genre/sort filters, pagination, detail pages with seasons/episodes, similar titles, generated SVG poster/backdrop art for titles without images.
- **Player**: one `<video>` element for progressive MP4/WebM/MKV/MOV, HLS and DASH. HLS is played natively on Safari/iOS and through the locally served `hls.js` everywhere else; DASH (unencrypted VOD only) plays through the locally served `dash.js`, loaded lazily only when a DASH source is selected, with segment scheduling following the video's play/pause state (pausing or hiding the tab stops buffering; resuming restarts it). Before any fetch, sources with probed codec metadata are capability-gated (`sourceCodecsSupported`): a source this browser cannot decode (e.g. HEVC-only with no H.264 track, AC-3-only audio) fails over immediately without a proxy retry or wasted startup data. Source dropdown ordered by viewer preferences, favorite-provider star, quality/source/language badges, resume prompt, "Start over", next-episode for series, explicit error overlay when nothing plays, consent-gated direct playback for sources that need no upstream headers (**Play direct** / **Use full proxy** prompt, remembered per tab; failures retry the same source through a manifest-only proxy for HLS/DASH first and then the full proxy), automatic failover to the next untried direct source (toggleable), a 20 s no-progress stall watchdog and HLS repeated-segment-error cutoff, in-player **Captions** and **Quality** menus (HLS/native subtitle tracks; HLS levels or alternative source qualities), pause only through playback controls (a single click on the video never pauses), double-click fullscreen, tab-return auto-resume, current-source restore on browser reload, bounded browser-side fetch retry for Stremio addons, and OS media controls (MediaSession metadata, play/pause/seek/prev/next handlers, position state for direct sources).
- **Viewer settings**: header **Settings** dialog persisted in `localStorage` (`rr_prefs_v1`) — stream language, subtitle language, preferred resolution, favorite providers, auto-switch on failure, and Stremio addons. Sources are stable-ranked favorites first, then language, resolution and subtitle matches; unmatched preferences keep server order and show fallback notes on the watch page. Favorites load first and are saved with the rest of the preferences.
- **Stremio addons (per browser, off by default)**: add Stremio addons by manifest URL in Settings for extra home catalogs and playable source links. A master switch plus a per-addon switch control everything; both default off and new addons start disabled. Manifests, catalogs and stream payloads are fetched directly from the browser with plain CORS `GET` requests — the server never fetches an addon JSON URL. Every catalog from active addons renders as a home row (bounded fetch concurrency of 6); while Stremio rows render, the default TMDB home is not fetched or built, and `/api/home` + `/api/list` load lazily only when home falls back (addons disabled, no catalog rows, or all selected catalogs fail/empty). HTTPS HLS/DASH/MP4/WebM/MKV/MOV links are listed, and known file/redirect pages (PenguPlay, PixelDrain, HubCloud/HubDrive) are resolved server-side by `POST /api/stremio/proxy` into signed `/api/proxy` URLs with the stream's proxy headers (HLS/DASH results also include a signed manifest-only proxy URL, and responses whose sanitized headers are empty also include `directUrl`, which the browser validates and passes to the player's consent gate); torrents, external links and unsupported containers are ignored. Link fetches and preparation run with a configurable source timeout (5–180 s, default 60 s) that stays active through size-bounded preparation batches (up to 20 items and 96 KB JSON each; bounded concurrency 2; the first batch failure aborts siblings), feed the player incrementally, and each source addon appears as its own card with its own source menu and favorite star, separate from the local/embed dropdown but still ranked and failed over with every other source. The player fails a stalled source after 20 s without playback progress and cuts over on repeated non-fatal HLS segment errors.
- **Download button**: for single-file direct streams (`mp4`, `webm`, `mkv`, `mov`) a **Download** button appears under the player with a suggested `Title (Year).ext` / `Title S01E05.ext` filename; proxy links get `dl=1` so the server answers with an attachment header. It is hidden for HLS manifests, embeds and unknown kinds, and updates when the active source changes.
- **Embed tools**: embed sources get **New tab**, **Reload** and **Captcha?** controls outside the player in the under-player bar (never overlaying embedded controls), plus a help overlay that explains whether a provider allows framing and how to solve a verification check.
- **My List**: watchlist and progress are tied to an anonymous `HttpOnly` cookie (`rr_cid`), not accounts.
- **Reports**: visitors can flag a title/episode/source from the **Report** button in the under-player bar; admins see and resolve them.
- **Admin**: Overview (catalog counts, live memory used/available cards and System rows), Providers (add/edit/test/delete, enable/disable, priority, upstream headers, stream language and subtitle-language tags), Reports, Catalog (browse local titles, search TMDB, import a title).
- **Browser-playable gate**: direct providers are only listed when `checkStream()` says the stream is reachable with browser-decodable codecs (codec-checked when ffprobe is installed — a multi-track file needs at least one browser-possible video track and, if audio exists, at least one possible audio track; attached pictures are ignored — otherwise a container/content-type check only — it never tests CORS or browser-direct eligibility). Failed streams are dropped and reported in `skipped` with a reason. WAF blocks and captcha pages are named in that reason (`Upstream blocked by Cloudflare check (HTTP 403)`, etc.).
- **WAF / captcha support**: embeds get an advisory server-side probe (Cloudflare, DDoS-Guard, Sucuri, Imperva, DataDome, PerimeterX, AWS WAF, Akamai, captcha widgets, `X-Frame-Options` / CSP `frame-ancestors`, redirects, HTTP errors, timeouts). The watch page loads those hints lazily and never blocks playback on them: a captcha challenge shows a dismissible banner and a manual **Captcha?** help overlay with in-frame vs new-tab instructions; a page that blocks framing shows an overlay with **Open in new tab**, **Load frame anyway** and **Try next source**. Opening a provider in a new tab and returning to the watch page auto-reloads the embed once.
- **Signed proxy**: every upstream stream URL is wrapped in an HMAC-signed, expiring `/api/proxy?t=...` token. The proxy guards against SSRF, follows redirects manually with re-checks, passes Range/HEAD through for MP4, rewrites HLS manifests so every variant, key, init segment and segment is fetched through the proxy, rewrites DASH (MPD) manifests the same way (static/VOD, single-Period, unencrypted only — live/multi-period/DRM manifests are rejected with `dash_unsupported`) including `<BaseURL>` and `$Number$`-style segment templates via signed `/api/proxy/p/<token>/…` path URLs (template query strings and query-bearing BaseURLs are preserved; refs/BaseURLs rejected by host policy fail the manifest with `dash_unsupported` instead of leaving upstream URLs live), keeps a bounded in-memory byte cache for repeat segments plus prefetched MP4 tail windows (`PROXY_CACHE_MB`), and aborts a response body whose upstream goes silent for `PROXY_STREAM_IDLE_TIMEOUT_MS` (client backpressure from a paused or slow reader is exempt). HLS/DASH sources also carry a restricted manifest-only token (`m: 1`): it fetches only the manifest server-side (with provider headers) and rewrites its references to absolute direct URLs, so variants, keys, init segments and media segments load browser→provider and cost no Reelraid egress; it refuses Range/download flags and segment/path requests, cannot be used as a full proxy, and never touches the byte/tail caches. Sources that need no upstream headers also carry a `directUrl`; it is never loaded until the viewer approves direct playback, with manifest-only then full proxy as same-source fallbacks (header-bearing HLS/DASH start at manifest-only unless the viewer previously chose **Use full proxy**).

## Configuration

Copy `.env.example` to `.env` and edit. Real environment variables take precedence; an empty variable (`TMDB_API_KEY=`) explicitly disables that setting.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `SITE_NAME` | `Reelraid` | Site name in the UI, `/api/config`, admin |
| `SITE_TAGLINE` | `Movies and series. Press play.` | Site tagline in the document title and `/api/config` (the footer shows only the site name) |
| `DATA_DIR` | `data` | Directory for DB, `secret.key`, `admin-token.txt` (relative to project root) |
| `DB_FILE` | `$DATA_DIR/reelraid.db` | SQLite database path |
| `ADMIN_TOKEN` | generated → `data/admin-token.txt` | Bearer token for `/api/admin/*` and the admin login |
| `SECRET` | generated → `data/secret.key` | HMAC key for proxy URLs |
| `TMDB_API_KEY` | — | TMDB v3 API key |
| `TMDB_READ_TOKEN` | — | TMDB v4 read access token (alternative to the key) |
| `TMDB_TIMEOUT_MS` | `15000` | TMDB request timeout |
| `TMDB_API_BASE` | `https://api.themoviedb.org/3` | TMDB API base URL (override for testing or a proxy) |
| `TMDB_IMAGE_BASE` | `https://image.tmdb.org/t/p` | TMDB image base URL |
| `COLLECTIONS_TTL_HOURS` | `6` | Cache lifetime for TMDB collections (refreshed when stale on Home or on a section's browse) |
| `DETAIL_TTL_HOURS` | `168` | Refresh interval for TMDB title details |
| `SEASON_TTL_HOURS` | `168` | Refresh interval for TMDB season data |
| `SEED_EMBED_PROVIDERS` | `true` | Seed the 17 free embed providers (three batches, once per database; `false` to skip) |
| `PROXY_TOKEN_TTL_HOURS` | `24` | Lifetime of signed proxy URLs |
| `PROXY_CONNECT_TIMEOUT_MS` | `20000` | Upstream connect timeout in the proxy |
| `PROXY_STREAM_IDLE_TIMEOUT_MS` | `60000` | Abort a proxied response body when the upstream sends no bytes for this long (client backpressure is exempt) |
| `PROXY_CACHE_MB` | `32` | In-memory proxy byte cache budget in MiB for segments/small files plus MP4 tail prefetch (`0` disables both) |
| `PROXY_ALLOW_HOSTS` | — | Comma-separated extra hostnames allowed for cross-site nested HLS resources |
| `STREAM_CHECK_TTL_HOURS` | `6` | Cache lifetime for direct stream checks |
| `EMBED_PROBE_TIMEOUT_MS` | `15000` | Timeout for the advisory WAF/framing probe of embed pages |
| `EMBED_CHECK_TTL_MINUTES` | `30` | Cache lifetime for embed WAF/framing probe results |
| `FFPROBE_PATH` | `ffprobe` | Path to the `ffprobe` binary |

If `SECRET` is left unset, changing `data/secret.key` invalidates outstanding proxy URLs (the player simply re-requests sources). Losing `data/` loses the watchlist/progress database and the generated admin token.

## Catalog: TMDB and Home fallback

**TMDB** (when a key or read token is present): collections are synced on demand, per section — opening Movies syncs only the movie collections (trending/popular/top-rated), Series only the series collections, Anime only the anime collections — and Home refreshes any stale sections (all three in parallel on a cold start). Each section is cached in SQLite under its own marker (`collections_synced_at:movie`, `:series`, `:anime`) for `COLLECTIONS_TTL_HOURS`, with in-flight syncs deduped; Admin → Catalog → Sync forces all three. `/api/home` awaits that refresh and returns the six movie/series rows plus the three anime rows once synced; with no TMDB key it returns an empty TMDB fallback (`{ billboard: [], rows: [], tmdb: false }`) and the home page shows an empty-state guidance card unless Stremio rows are active. No demo catalog is seeded.

**Anime**: `/anime` is a curated view over normal `movie` and `series` rows, filled by three TMDB discover queries filtered to `with_genres=16` (Animation) and `with_original_language=ja`: `trending_anime` (TV, popularity), `popular_anime_movies` (movie, popularity) and `top_anime` (TV, rating). Membership is tracked through those collection rows, so no separate media type is stored — detail pages, seasons/episodes, providers and playback work exactly as they do from Movies and Series. Because anime titles remain ordinary movie/series rows, they also appear in the Movies/Series browse lists; `/api/titles?type=anime` and `/api/genres?type=anime` filter to the anime collections, and Home shows the three anime rows with see-all links to `/anime` once synced.

Titles are also added lazily as you search or explicitly through Admin → Catalog (search TMDB, import). Imported titles have metadata and artwork but no stream until a provider template matches them.

## Providers

Providers are stored as ordinary editable rows (kind `direct` or `embed`); admins add, edit, test, disable, or delete them on `/admin` → Providers. There is no built-in provider.

**Seeded free embed providers** (`SEED_EMBED_PROVIDERS=true`, default): free, no-key third-party embed players are inserted as ordinary editable `embed` rows in three seed batches. The original 12 (v1) were opened in headless Chrome from a localhost iframe against TMDB movie 550 / series 1399 S1E1, and the top five were re-checked on movie 693134. The 3 captcha-gated providers (v2) were checked on 2026-12-28 against TMDB 550 / 1399 S2E5 in a desktop Chrome session. The 2 v3 providers were checked in headless Chrome on 2026-12-28 against TMDB movies 550 and 693134, series 94605 (S1E1, S2E3), 66732 (S1E1) and 1399 (S2E5). Priority follows test order (lower first):

| id | name | priority | movie URL | series URL | notes |
|---|---|---|---|---|---|
| `vidfast` | VidFast | 10 | `https://vidfast.vc/movie/{tmdb}` | `https://vidfast.vc/tv/{tmdb}/{season}/{episode}` | HLS, plays |
| `vidnest` | VidNest | 20 | `https://vidnest.fun/movie/{tmdb}` | `https://vidnest.fun/tv/{tmdb}/{season}/{episode}` | HLS, plays |
| `vidrift` | VidRift | 30 | `https://embed.vidrift.net/embed/movie/{tmdb}` | `https://embed.vidrift.net/embed/tv/{tmdb}/{season}/{episode}` | MP4/HLS, plays |
| `vidcine` | VidCine | 40 | `https://player.vidcine.net/embed/movie/{tmdb}` | `https://player.vidcine.net/embed/tv/{tmdb}/{season}/{episode}` | HLS, plays |
| `cinezo` | Cinezo | 50 | `https://player.cinezo.live/embed/movie/{tmdb}` | `https://player.cinezo.live/embed/tv/{tmdb}/{season}/{episode}` | HLS, plays |
| `vidcore` | VidCore | 60 | `https://vidcore.org/embed/movie/{tmdb}` | `https://vidcore.org/embed/tv/{tmdb}/{season}/{episode}` | loads streams |
| `vidy` | Vidy | 70 | `https://vidy.st/movie/{tmdb}` | `https://vidy.st/tv/{tmdb}/{season}/{episode}` | loads 1080p HLS |
| `videm` | Videm | 80 | `https://videm.cc/embed/movie/{tmdb}` | `https://videm.cc/embed/tv/{tmdb}/{season}/{episode}` | autoplays HLS |
| `vidbolt` | VidBolt | 90 | `https://vidbolt.xyz/movie/{tmdb}` | `https://vidbolt.xyz/tv/{tmdb}/{season}/{episode}` | plays after click |
| `vidsrc` | VidSrc | 100 | `https://vidsrc.sh/embed/movie/{tmdb}` | `https://vidsrc.sh/embed/tv/{tmdb}/{season}/{episode}` | player loads; shows ads |
| `vidlink` | VidLink | 110 | `https://vidlink.pro/movie/{tmdb}` | `https://vidlink.pro/tv/{tmdb}/{season}/{episode}` | player loads; some sources H.265/HEVC |
| `2embed` | 2Embed | 120 | `https://www.2embed.cc/embed/{tmdb}` | `https://www.2embed.cc/embedtv/{tmdb}&s={season}&e={episode}` | player loads; expect play/ad click |
| `autoembed` | AutoEmbed | 130 | `https://autoembed.me/movie/tmdb/{tmdb}` | `https://autoembed.me/tv/tmdb/{tmdb}-{season}-{episode}` | free embed API; in-frame interactive "rotate the circle to match the background" slider captcha before play |
| `vixsrc` | VixSrc | 140 | `https://vixsrc.to/movie/{tmdb}` | `https://vixsrc.to/tv/{tmdb}/{season}/{episode}` | Cloudflare Turnstile "Verify you are human" checkbox; framing allowed, solve in-frame or in a new tab |
| `multiembed` | MultiEmbed | 150 | `https://multiembed.mov/?video_id={tmdb}&tmdb=1` | `https://multiembed.mov/?video_id={tmdb}&tmdb=1&s={season}&e={episode}` | Cloudflare Turnstile check plus `X-Frame-Options: SAMEORIGIN` — solve in a new tab |
| `vidprime` | VidPrime | 160 | `https://vidprime.top/movie/{tmdb}` | `https://vidprime.top/tv/{tmdb}/{season}/{episode}` | free embed player (vidsrc.pm redirects here); HLS plays in Chrome with no captcha and framing allowed; some titles return an upstream 502 while other providers load |
| `anyembed` | AnyEmbed | 170 | `https://anyembed.xyz/embed/tmdb-movie-{tmdb}` | `https://anyembed.xyz/embed/tmdb-tv-{tmdb}-{season}-{episode}` | free embed player (player.smashystream.com redirects here); HLS plays in Chrome with no captcha and framing allowed; shows an in-frame "Tap to continue" ad overlay / source list |

Seeding is once per database per batch: meta markers `default_embed_providers_v1` (the original 12), `default_embed_providers_v2` (the 3 captcha-gated providers) and `default_embed_providers_v3` (VidPrime and AnyEmbed) record that each ran. Existing databases pick up the v2/v3 rows on next boot without re-inserting earlier rows an admin deleted, and disabling, editing, or deleting any seeded provider in Admin → Providers sticks across restarts. Seeded rows only resolve on titles with a TMDB id; titles without one are skipped with `needs a TMDB id`. Set `SEED_EMBED_PROVIDERS=false` to skip seeding on a fresh database.

| | `direct` | `embed` |
|---|---|---|
| What it is | A URL to an MP4/WebM/HLS file | A third-party player page URL |
| Listed when | `checkStream()` passes (HTTP reachable, not HTML, browser-decodable codecs) | Template fills successfully |
| In the player | Signed `/api/proxy?t=...` URL always present; HLS/DASH sources also carry a manifest-only proxy URL. Header-free sources also carry `directUrl`, and the player asks **Play direct** / **Use full proxy** before loading anything. Direct failures retry the same source via manifest-only (HLS/DASH) and then full proxy; header-bearing HLS/DASH try manifest-only first unless full proxy was chosen | Loaded in an `<iframe>` (`frame-src https:`) |
| Verifiable server-side | Yes — `checkStream()` | Advisory only — WAF/framing probe on the embed page HTML; playback itself only happens in the visitor's browser |

A provider has a `movieUrl` template and/or a `seriesUrl` template. Placeholders: `{tmdb}`, `{imdb}`, `{id}`, `{season}`, `{episode}`, `{type}`, `{title}`.

- Every template must be `http://` or `https://` and must identify the title with `{tmdb}`, `{imdb}`, or `{id}`.
- A series template must also contain `{season}` and `{episode}`.
- `{title}` is the URL slug; values are URL-encoded when filled.
- Providers only resolve for titles that have the values the template needs. Titles without a TMDB/IMDb id are skipped with `needs a TMDB id`.
- `headers` is an optional JSON object. Only `Referer`, `User-Agent`, `Origin`, and `Accept-Language` are kept; CR/LF are stripped. These headers are sent upstream by the proxy (and when the manifest-only proxy fetches an HLS/DASH manifest) and saved inside the signed tokens. A direct provider with non-empty `headers` has no `directUrl`; HLS/DASH sources still get a manifest-only proxy URL for the manifest fetch, while variants/segments load directly without those headers and fall back to the full proxy if the provider requires them. A header-free direct source also carries `directUrl` and prompts the viewer before direct playback.
- `priority`: 0–1000, lower runs first. Disabled providers contribute nothing.
- `language`: optional stream language code (`en`, `pt-br`, …) shown in admin and used to rank sources against viewer preferences.
- `subtitleLanguages`: optional comma-separated or JSON-array list of subtitle language codes (max 32, deduplicated, lowercased) offered by the provider. Seeded embed providers ship untagged (`language: ''`, `subtitleLanguages: []`) until an admin fills them in.
- Both language fields are optional and preserved on partial updates; malformed codes are rejected with `400`. `GET /api/providers` exposes only enabled providers with `{id,name,kind,priority,language,subtitleLanguages}` — never templates, headers, or notes.

Examples:

```
movieUrl:  https://cdn.example.com/movies/{tmdb}.mp4
seriesUrl: https://cdn.example.com/series/{tmdb}/s{season}e{episode}.m3u8
embed:     https://player.example.com/embed/movie/{tmdb}
embed:     https://player.example.com/embed/series/{tmdb}/{season}/{episode}
```

### The browser-playable gate (`server/streamcheck.js`)

Before a direct provider stream is returned by `/api/titles/:slug/sources`:

1. The URL must be `http(s)`. `.m3u8` paths are treated as HLS manifests; `.mpd` paths and `application/dash+xml` responses are treated as DASH manifests.
2. A ranged GET (`bytes=0-65535`, 15 s timeout) checks reachability. Non-2xx/206 responses fail (`Upstream responded N`).
3. HTML/JSON responses fail with `URL returned a web page, not a video stream`.
4. Progressive files must use a known container type (`video/mp4`/`video/x-m4v`, `video/webm`, `video/quicktime`, `video/x-matroska`/`video/matroska`), or `application/octet-stream`/missing type with an `.mp4`, `.m4v`, `.mov`, `.webm`, or `.mkv` extension. Unknown explicit `video/*` containers (FLV, MPEG-TS, AVI, …) are rejected instead of assumed to be MP4.
5. HLS manifests must start with `#EXTM3U`. DASH manifests must validate as static, single-Period and unencrypted (`server/dash.js`).
6. When `ffprobe` is installed, the stream is probed (analysis capped at 2 MB / 3 s via `-probesize` and `-analyzeduration`) and rejected unless at least one video track is browser-possible (`h264`, `hevc`, `vp8`, `vp9`, `av1`) and, when audio exists, at least one audio track is browser-possible (`aac`, `mp3`, `opus`, `vorbis`, `flac`, `ac3`, `eac3`, `alac`, `pcm_s16le`, `pcm_s24le`). The probed `{ video: [{ name, tag }], audio: [...] }` metadata is cached in `stream_checks.codecs` and exposed on the source as `codecs` for the browser capability gate; kinds are preserved (`mp4`/`webm`/`mkv`/`mov`/`hls`/`dash`), not collapsed.
7. Results are cached in SQLite for `STREAM_CHECK_TTL_HOURS`. The admin "Test template" button bypasses the cache.

Streams that fail are omitted from `sources` and listed in `skipped` with the reason. The player shows an error overlay if nothing playable comes back.

### WAF and framing support (`server/waf.js`)

Embed pages often sit behind a WAF or captcha, or send framing headers. Reelraid probes each embed URL server-side with a desktop browser user-agent (64 KB body limit, `EMBED_PROBE_TIMEOUT_MS`, results cached for `EMBED_CHECK_TTL_MINUTES` in the `embed_checks` table, in-flight probes deduped, at most 4 embed probes running concurrently per request) and classifies the response:

| `embedProbe.status` | Meaning |
|---|---|
| `ok` | Expected page; no WAF challenge or framing block detected |
| `challenge` | Captcha / verification page (Cloudflare Turnstile, reCAPTCHA, hCaptcha, Friendly Captcha, generic challenge markup) |
| `blocked` | Explicit WAF block (403/429 block page, e.g. Cloudflare, Sucuri, Imperva, AWS WAF) |
| `frame_blocked` | `X-Frame-Options` or CSP `frame-ancestors` stops Reelraid framing the page (this can co-exist with a WAF, e.g. `vidrift`) |
| `http_error` | Upstream returned a non-2xx error page (e.g. 403/404) |
| `unreachable` | Timeout or network failure during the probe |

The payload is `{ status, httpStatus, finalUrl, frameBlocked, frameReason, waf, detail, checkedAt }` (or `null` for non-embeds). Probes are **advisory only**:

- `GET /api/titles/:slug/sources` stays fast and unchanged; it returns no probes by default. The watch page fetches the same endpoint with `?embedProbe=1` after the initial sources/player start so playback never waits on third-party sites.
- A probe result never hides a source. The browser can succeed where the server probe was blocked (different IP, cookies, JS challenge), and a `failed`/`blocked` probe just adds a warning badge and help copy.
- Cross-origin iframe content cannot be read by the parent page, so Reelraid cannot detect a captcha *inside* an already-loaded frame. The help is procedural: if the provider allows framing, viewers can solve the captcha directly in the player frame; if it sends `X-Frame-Options` / `frame-ancestors` (or the frame stays blank), they must open the provider in a new tab, solve the check there, then come back.
- Watch-page behavior: a `challenge` probe shows a dismissible `.waf-banner` above the player (with **Open in new tab** / **Reload**); a `frame_blocked` page or the manual **Captcha?** button opens a help overlay (`.waf-overlay`) explaining the cause and offering **Open in new tab**, **Reload frame** or **Load frame anyway**, and **Try next source**. Clicking **New tab** records the return; when the viewer comes back (`visibilitychange` / `focus` after 900 ms) the embed reloads once and a toast confirms it. Escape, the close button or dismissing a banner suppresses that source's hint until the source is reselected.
- The manual **Captcha?** button is available on every embed so the new-tab + reload flow always works even when the probe came back `ok` or `http_error`.
- On narrow screens the help overlay becomes a fixed full-viewport dialog so the card and all buttons remain reachable; the banner wraps inside the player without horizontal page overflow.

`server/streamcheck.js` uses the same classifier for direct streams: an upstream WAF block or captcha page produces a named skip reason (`Upstream blocked by Cloudflare check (HTTP 403)`, `Manifest returned a Cloudflare check page, not an HLS manifest`, etc.) instead of the generic "web page, not a video" message.

## Viewer settings and failover

Preferences are per-browser and stored under `localStorage['rr_prefs_v1']` by `public/js/prefs.js`. Defaults:

```json
{
  "streamLanguage": "any",
  "subtitleLanguage": "any",
  "preferredResolution": "auto",
  "favoriteProviders": [],
  "autoSwitchOnFail": true,
  "pauseWhenHidden": true,
  "stremioEnabled": false,
  "stremioAddons": [],
  "stremioTimeoutSec": 60
}
```

- **Ranking** (`sortSources`): stable sort by favorite provider, stream-language match, exact resolution match, subtitle-language match, then the server's original order. Sources are never dropped; when nothing matches a preference, the server order stands and `preferenceNotes` explains the fallback on the watch page, hidden behind an inline `!` icon in the source badges that opens a popover until dismissed. A preferred source loads on page open (`startIndex`), and changing preferences while a watch page is open re-sorts every source menu (and switches the active source only while playback is still at the start).
- **Watch page**: local and embed providers share the main `.source-select` menu with its star button; each active Stremio source addon gets its own card with a separate `.source-addon-select` menu and favorite star underneath its status. All season and source pickers (title-page seasons, watch episode-strip seasons, source menus) are custom site-styled listboxes replacing native `<select>` popups, with keyboard navigation, outside-click/Escape dismissal and viewport-aware flipping. Toggling a star saves that provider id into `favoriteProviders`; starred providers sort first inside their menus and load first overall on the next visit. Menus stay synchronized with the active source, including failover. Badges show direct/embed, quality, stream language and subtitle languages. Release/air dates live in the description meta (`Released …` for films, `Aired …`/`Released …` for episodes/series), and the **Report** button sits with the embed helper controls in the under-player bar.
- **Subtitles and quality**: Settings `subtitleLanguage` seeds the default track (`any` keeps the source default, `off` disables selectable tracks, a language code selects the first matching HLS track at `MANIFEST_PARSED` or native text track). The player's **Captions** button opens a menu with Off plus the current stream's HLS or native subtitle tracks; a manual pick overrides the preference for that player session (including across source changes) without rewriting `rr_prefs_v1`. The **Quality** button opens a menu with Auto plus HLS levels when the current HLS stream exposes variants, otherwise the alternative direct-source qualities, switching the variant or source in place. Embedded players use their own subtitle/quality UI.
- **Failover**: direct MP4/WebM/MKV/MOV/HLS/DASH sources track failures per source. With `autoSwitchOnFail` on (default), the player automatically tries the next untried source and shows a toast. With it off, the fail overlay appears with **Try next source** while untried sources remain and **Try again** once exhausted. **Try again** clears the failed set and reloads the current source (preserving its resume position), falling back to the preferred starting source only if the current index is invalid; it also clears every transport-fallback mark (manifest-only and full proxy) so the direct URL is tried again. Embeds load in cross-origin iframes and cannot be monitored for playback failure, so failover applies only to direct sources.
- **Direct playback consent**: a source carrying a usable `directUrl` (only emitted when the provider or Stremio result needs no upstream proxy headers) never starts a media request right away. The player shows a `.direct-consent` dialog with **Play direct** and **Use full proxy**; nothing is fetched until the viewer chooses. The choice is stored per tab in `sessionStorage['rr_direct_consent_v1']` (`'allow'` or `'deny'`) and applies to **all** direct-capable sources in that tab (the dialog names the destination host); a duplicated/restored tab may inherit it, and when storage is blocked the choice lasts only for that player instance. `'allow'` loads `directUrl`; if that fails (detected via error/stall, which can take seconds), the same source retries through its manifest-only proxy URL when it is HLS/DASH and then through the full signed proxy before being counted as failed. A manifest-only proxy failure retries once through the full proxy. Codec-incompatible sources skip these transport retries and fail over immediately. `selectSource`, auto-failover re-entry, **Try next source** (`tryNextFailed`) and **Try again** (`retryAll`) reset the fallback marks so a later attempt can try direct again. `'deny'` always uses the full signed proxy. Header-bearing HLS/DASH sources (no `directUrl`) try manifest-only first unless the tab previously chose `'deny'`; other sources without `directUrl` (including header-bearing progressive files) load immediately through the full proxy with no prompt. When auto-failover opens the consent prompt on a direct-capable source, a 15 s timeout continues through the full proxy without persisting a choice. **Consent gates the media request, not URL disclosure**: `directUrl` is already present in the sources JSON before any click, and signed proxy tokens are HMAC-signed, not encrypted (the upstream URL is base64-readable) — template URLs must never contain secrets.
- **Player controls**: controls stay visible while paused (and idle after 4 seconds only during active playback, never while a Captions/Quality menu is open); moving the pointer or pressing a key brings them back, and leaving the player hides them only while playing. A single click/tap on the video never pauses or plays; use the play/pause button, Space/K, or OS media controls. Double click toggles fullscreen; on screens ≤480 px the skip and PiP buttons are hidden.
- **Tab switching**: while the page is hidden, the stall watchdog and HLS non-fatal network-error counting are suspended, and the up-next countdown stops until the tab is visible again (remaining seconds are kept). On return the watchdog clock and error count reset, and a video that was playing when the tab was hidden is resumed if the browser paused it — unless the viewer explicitly paused it (button, Space/K or MediaSession pause/stop), which stays paused. **Battery saver**: with `pauseWhenHidden` on (default; Settings → "Pause playback when this tab is hidden"), hiding the tab also pauses the video and stops HLS segment loading, then resumes on return (Picture-in-Picture is exempt). A player opened in a background tab waits to start playback and HLS loading until visible, and hls.js starts with `autoStartLoad: false` so segments are only fetched when playback is actually allowed (visible tab, saver gate passed or explicit play). Turn the preference off to keep audio playing in a background tab. The player also reacts to browser signals: `saveData` / 2G caps HLS quality (480p/360p) and waits for a tap instead of autoplaying, 3G caps at 720p, and a discharging battery at ≤20% caps at 720p; saver mode also buffers less far ahead (15 s forward / 10 s back vs 30 s / 20 s default). The stall watchdog interval only runs while playback/loading is active (paused, ended, embed, failed, hidden and big-play-idle states stop it), and the pointer-move controls wakeup is throttled. Progress saves go out every 30 s (flushed immediately on pause/hide/tab-close, with duplicate final flushes at the same position collapsed), and the seek bar updates once per second instead of on every `timeupdate`.
- **Lazy loading**: `player.js` (92 KB), `admin.js` (39 KB), `settings.js` (18 KB) and `hls.js` (625 KB) download only when first needed — the watch page, the `/admin` route, the Settings dialog, and the first HLS source that needs hls.js respectively. The full `css/app.css` stylesheet is inlined once into `index.html` (no separate render-blocking CSS request or duplicate critical+deferred sheets); the shell and `/js`, `/css`, `/vendor` assets are served with in-memory gzip and strong per-encoding ETags, and unhashed assets use `Cache-Control: no-cache` so browsers revalidate with `If-None-Match` and get `304` when unchanged (the HTML shell stays `no-cache` as well). Card backdrops use TMDB `w780` (billboard/detail heroes keep `w1280`), hidden billboard slides download only when rotated to, the billboard image is static (the continuous Ken Burns zoom was removed) and rotation pauses while offscreen or hidden. Generated fallback art uses a lightweight repeating dot pattern instead of a full-canvas `feTurbulence` filter, and hero scrims are one gradient layer. Card hover lift/darkening only applies on `(hover: hover) and (pointer: fine)` devices and uses an overlay instead of an image `filter`, so touch devices avoid sticky hover work. All `backdrop-filter` blur was removed (GPU-heavy over scrolling/video); rows no longer use scroll-snap or `content-visibility` (which made horizontal scrolling stutter), and global `scroll-behavior: smooth` is gone so route changes and scrolling stay immediate. Row scroll arrows coalesce into one `requestAnimationFrame`; open modals and custom menus are closed on route changes; the admin route cancels/cleans up if navigation happens while `admin.js` is still loading. On mobile the search control expands from its icon when focused instead of collapsing its submit button.
- **Boot and watch loading**: home boot prefetches `/api/home` and `/api/list` in parallel with `/api/config` (aborted on config failure or unmount) only when no active Stremio catalog replaces home; with active Stremio catalogs the router skips that prefetch and the home view renders Stremio rows first, so TMDB home/list traffic stays off the initial path. Returning home from `/title` paints the last `/api/home` + `/api/list` response synchronously from an in-memory stale-while-revalidate cache (`public/js/swr-cache.js`; fresh for 15 s, stale data revalidates in the background without a loading skeleton, and the default home only swaps DOM when the response signature changes). If home falls back to TMDB, `loadDefaultHome()` reuses any boot prefetch (or fetches `/api/home` + `/api/list` once) and shows the cached default home or loading skeleton; errors render inside `.home-default`. Stremio home catalogs use a separate 60 s per-addon/catalog SWR cache (128-entry LRU cap, keyed by addon base + type + catalog id): returning from a title paints cached rows immediately with no catalog request, and only stale/missing rows revalidate in the background (bounded fetch concurrency `STREMIO_CATALOG_FETCH_CONCURRENCY = 6`). On the watch page, adjacent-season episode lookups run after the player and page DOM mount; Prev/Next navigation and the player's episode media-session/ended overlay update when they resolve. Direct-provider stream checks are probed with bounded concurrency (`STREAM_CHECK_CONCURRENCY = 6`) while preserving provider priority in the returned `sources` and `skipped` arrays.
- **Browser reload**: the watch page records the active source per title/episode in `sessionStorage` (`rr_watch_source_v1:<titleId>:<season>:<episode>`; movies use `:movie`) as `{ id, resolvedFrom? }`. On a reload navigation it restores that source instead of the default first source; a late-arriving Stremio source is switched to once its addon settles (the temporary local fallback is not stored over the pending target). A fresh navigation (link, typed URL, new tab) ignores the stored entry and starts normally. Manual source changes clear a pending restore, and an unmatched restore is dropped once all active Stremio addons settle.

## Stremio addons

The viewer-facing Stremio support lives in `public/js/stremio.js`, `public/js/settings.js` and `public/js/views.js`. Addon manifests, catalogs and stream payloads are fetched only by the viewer's browser. Server code never fetches an addon JSON URL: `POST /api/stremio/resolve` maps a catalog item id to a local title slug (importing from TMDB when configured), and `POST /api/stremio/proxy` signs direct media URLs and resolves known file/redirect pages into signed `/api/proxy` URLs.

### Settings and persistence

- **`stremioEnabled`** — master switch, default `false`. When off, no addon URL is fetched and no Stremio rows or sources are shown, even for stored addons marked enabled. The home page falls back to the TMDB catalog and, when addons are configured, shows `Stremio addons are off. Showing the TMDB catalog — turn addons on in Settings to use their catalogs.`
- **`stremioAddons`** — array of normalized addon records (max 20, deduped by manifest URL), each with `url`, `base`, `id`, `name`, `version`, `description`, `logo`, `types`, `resources`, `stream: { types, idPrefixes }`, normalized `catalogs`, and `enabled` (default `false`). Adding a manifest validates it in the browser with `fetchManifest()` and always stores `enabled: false` with the status `Added <name> — disabled by default.` Older stored addons with no `enabled` field are treated as disabled. The add form accepts an `https://` manifest URL (with or without `/manifest.json`); HTTP and non-URLs are rejected before any request.
- **`stremioTimeoutSec`** — per-view source deadline, integer `5`–`180`, default `60`; out-of-range input is clamped on save and during normalization. The per-addon timer stays armed through link preparation (`POST /api/stremio/proxy`), so a slow resolver still times the addon out.
- **Per-addon controls** — every configured row has a favorite star, an Enabled/Disabled flag, a switch and a remove button. Each source addon behaves as its own provider with id `stremio-<fnv8>`: starring it in Settings or on its watch-page card saves that id in `favoriteProviders`, keeping both stars in sync and sorting its sources first like any other favorite provider.

### Protocol and browser fetches

- Manifest URL base: the URL with any trailing `/manifest.json` removed, preserving config path segments (e.g. `https://addon.example/cfg/manifest.json` → `https://addon.example/cfg`).
- Stream URL: `GET {base}/stream/{movie|series}/{id}.json`. Movie ids try IMDb `tt…` first, then `tmdb:<id>`; series ids use `{baseId}:{season}:{episode}`. An addon is eligible when its manifest declares the `stream` resource for the type and its `idPrefixes` (if present) match the id prefix.
- Catalog URL: `GET {base}/catalog/{type}/{catalogId}.json`. Every catalog across active addons renders on home except catalogs with an `extra` entry marked `isRequired` (no per-addon or total row cap; 20 items per row, 15 s catalog timeout, fetch concurrency 6).
- Requests use plain CORS `GET` with `credentials: 'omit'`, `cache: 'no-store'`, no custom headers and a shared deadline `AbortController`. A network/CORS-style fetch failure is retried up to 3 total attempts (180 ms and 420 ms waits, cache-busting `_rr_retry=<attempt>-<timestamp>` query); HTTP errors, invalid/oversized JSON, timeouts and aborts are not retried. Bodies are capped (512 KiB manifest, 2 MiB catalog/stream); excessive or malformed JSON fails the addon fetch. Stream fetches run in parallel, appending sources as each addon answers. Caps: 100 streams scanned per addon, 300 total, URLs deduped.
- **Playable filter** (`classifyMediaUrl`): only HTTPS links are listed (plain `http://` is accepted only for `localhost`/`127.0.0.1` test fixtures). `.m3u8` and manifest-like extensionless paths (`/proxy/manifest`, `/manifest`, `/master`, `/playlist`, or URLs containing manifest hints) are treated as `hls`; `.mpd` is `dash`; `.mp4`, `.m4v`, `.webm`, `.mov`, `.mkv` are `mp4`/`webm`/`mov`/`mkv` (browsers decode what they can; the player capability gate rejects codec-incompatible sources before fetching). Other extensions, `infoHash`-only torrents, `externalUrl`-only links, `ytId`-only links, non-HTTPS — dropped. `behaviorHints.notWebReady` is ignored. `behaviorHints.proxyHeaders.request` is sanitized to `Referer`, `User-Agent`, `Origin`, `Accept-Language` and sent in the `/api/stremio/proxy` request; CR/LF are stripped by `sanitizeStreamHeaders`. Quality is inferred from the URL/name text (`2160p`/`4k`/`uhd`, `1440p`, `1080p`, `720p`, `576p`, `480p`, `360p`, `240p`), falling back to `Auto`.
- **Resolvable pages** (`classifyResolvableUrl`): `pengu.uk` `/play/…`, PixelDrain `pixeldrain.dev|com/api/file/<id>`, HubCloud `hubcloud.<tld>` `/drive|file/…` (not `/drive/admin`) and HubDrive `hubdrive.<tld>` `/file/…` become `kind: 'page'` sources with `needsResolve: true` and a `resolver` name. Everything else unknown is dropped by the playable filter.
- **Source shape**: `{ id: 'stremio:<addonhash8>:<urlhash8>', providerId: 'stremio-<fnv8>', providerName: <addon name>, mode: 'direct', kind: 'hls'|'dash'|'mp4'|'webm'|'mkv'|'mov'|'page', label, quality, language: '', subtitleLanguages: [], url, manifestProxyUrl?, directUrl?, origin: 'stremio', needsResolve, resolver?, headers }`. `headers` is always present (empty object when no safe headers were sent). After `enrichStremioSources`, each accepted source keeps its original `id`/`providerId`/order, carries the signed same-origin `/api/proxy?t=<payload>.<sig>` in `url`, has `kind` refreshed (`hls|dash|mp4|webm|mkv|mov`), `needsResolve: false`, and `resolvedFrom` set to the original URL. For HLS/DASH results, `enrichStremioSources` similarly keeps `manifestProxyUrl` only when it is a strict same-origin signed `/api/proxy?t=…` URL distinct from `url`; missing, mismatched or invalid values are removed. When the server's proxy result includes a `directUrl`, `enrichStremioSources` validates it through `parseAllowedUrl` (public HTTPS, loopback HTTP for local tests, no credentials, ≤8192 chars) and keeps it only if valid; invalid or stale `directUrl` values are removed. Stremio sources play through the existing `<video>`/hls.js/dash.js player (direct after consent, manifest-only fallback for HLS/DASH, or through the signed proxy), and count toward failover, Media Session, favorite ordering and quality/language ranking.
- **Link preparation** (`enrichStremioSources`): posts sources in batches of up to 20 items whose serialized `{ items }` body stays at or below 96 KB (`STREMIO_ENRICH_BODY_LIMIT`, under the server's 128 KB JSON cap) to `POST /api/stremio/proxy` with bounded concurrency (`STREMIO_ENRICH_CONCURRENCY = 2`). The response must contain one result per item; accepted results use a strict same-origin `/api/proxy?t=<b64url>.<b64url>` URL and a known media kind, and anything else is dropped. For accepted HLS/DASH results, `manifestProxyUrl` is copied only when it is another strict same-origin `/api/proxy?t=…` URL distinct from `url`; otherwise stale/invalid values are removed. A batch-level timeout/HTTP/network/JSON failure fails preparation, stops scheduling further batches and aborts in-flight sibling requests; per-item failures from the server are dropped individually. The addon timeout stays active until preparation finishes, and sources are deduped/pruned by `resolvedFrom || url` so a removed addon cannot leave stale resolved links behind.

### Home rows and title resolution

- Home renders every Stremio catalog row from active addons (`activeStremioAddons` — the master switch must be on and each addon enabled). Rows are titled `<addon name> · <catalog name> · Movies|Series`.
- Stremio catalog routes are requested first and replace the default home while at least one row section renders; during initial loading the default host stays empty and no `/api/home` or `/api/list` request is made. When addons are disabled, no active catalog addon exists, every catalog fails, or every catalog returns no items, the default TMDB home is fetched lazily (reusing any boot prefetch), shows cached data or a loading skeleton, and the status note explains why; the empty default home shows a guidance state when there are no billboard, rows, or continue-watching items. Toggling addons or the master switch updates the two immediately.
- Catalog pages are cached in SPA memory per addon base + catalog type/id after a successful fetch (`ok: true`, including empty catalogs), fresh for 60 s with a 128-entry LRU cap, and failed pages are never cached. A return to home paints cached rows immediately and only stale/missing rows fetch; failed stale refreshes keep the cached sections and log a warning, while aborted requests keep their cache untouched. A tab reload clears the cache.
- Clicking a catalog card posts its ids to `POST /api/stremio/resolve`: local lookup by `tmdb:<type>:<id>` or `titles.imdb_id`, then the cached `stremio_imdb:<type>:<imdbId>` / `stremio_tmdb:<type>:<id>` meta rows, then a TMDB `find` + import when TMDB is configured. The response is `{ slug, title: <card> }`; the SPA caches slugs in memory and navigates to `/title/<slug>`. Missing ids show a note and stay on home.
- Home re-renders when preferences change: toggling the master switch or an addon updates rows and notes live. The notes are `Stremio addons are off…` (master off), `No Stremio addons are enabled…` (master on, none enabled), `Enabled Stremio addons have no home catalogs.` and failure/empty messages ending in `Showing the TMDB catalog instead.`

### Watch page behavior

- Active addons are planned per watch page. With no local sources, a `Searching Stremio addons…` panel names the addon count and timeout while each addon reports `Searching…`, `N playable links`, `No playable links`, `Timed out`, `Failed` or `Cancelled` in the Stremio status list. A link that failed resolution or signing is dropped before counting; only enriched sources are applied. Sources append incrementally into the player as they arrive; when all addons fail or time out without playable links, the normal no-source panel returns with a Stremio-specific message.
- Local and embed sources keep the main `.source-select` custom menu. Each active Stremio addon gets its own status card, and once it returns playable links it renders its own `.source-addon-select` custom menu beneath its header, with a per-addon favorite star (`.source-addon-fav`) bound to `stremio-<fnv8>` in `favoriteProviders`. All menus stay synchronized with the active source across selection and failover; the player still runs failover and ranking over the full merged `sources` array.
- If local sources already exist, the player starts normally and Stremio links append afterward without interrupting playback (the player calls `addSources()`). The active source is untouched unless the viewer had nothing loaded.
- Toggling or removing an addon while a watch page is open takes effect immediately: pending requests (addon fetch and link prep) for inactive addons are aborted, their status cards and addon menus are removed, their sources are pruned from `sources` and from the player via `player.removeSources()`, and `stremioSeenUrls` is cleared using `resolvedFrom || url`. If the active source was a removed Stremio link, playback moves to an untried remaining source; if no sources remain, the player is destroyed and the no-source panel returns. Re-enabling an addon starts a fresh fetch and recreates the player and its card/menu.
- **Player failover:** while loading metadata/playing/buffering, a direct source that makes no progress for 20 s fails with `stream stalled` and auto-switch moves to the next source (paused, ended, embed and autoplay-blocked states are excluded; the check ticks every 2 s). Before a source is counted as failed it advances through its transport fallbacks (direct → manifest-only for HLS/DASH → full proxy); codec failures skip them. For hls.js, non-fatal network errors that never reach `FRAG_LOADED` accumulate and fail the source after 4 in a row without progress; fatal media/network retries are unchanged.

### Link preparation (`POST /api/stremio/proxy`)

`POST /api/stremio/proxy` accepts `{ "items": [{ "url": "<https link>", "resolve"?: boolean, "headers"?: { "Referer"?: …, "User-Agent"?: …, "Origin"?: …, "Accept-Language"?: … } }] }` with 1–20 items and returns `{ "results": [...] }` in input order. `items` outside 1–20 or not an array is `400 bad_request`. Each item resolves to `{ ok: true, url: '/api/proxy?t=…', kind: 'hls'|'dash'|'mp4'|'webm'|'mkv'|'mov', manifestProxyUrl?, directUrl? }` or `{ ok: false, error: '<message>' }`; `manifestProxyUrl` is a second signed proxy URL carrying the manifest-only capability and is present only for HLS/DASH; `directUrl` is the raw target URL and is present only when the sanitized headers for that item are empty. An individual failure never fails the batch, and a client disconnect aborts in-flight resolution.

- **Input checks**: only `https://` links (plus loopback `http://` for local tests), max 8192 chars, no credentials. Headers are sanitized by the same allowlist as the proxy; anything else is dropped. Direct media links are signed without any upstream fetch (`resolve` is not consulted). Known pages require `resolve !== false`.
- **Resolution** (`server/stremio-media.js`): direct candidates (HLS/DASH/MP4/WebM/MKV/MOV by extension or path hint, or `Content-Type` from a probe/redirect) are preferred. Pengu `play` URLs follow up to 5 redirects via the proxy's `fetchUpstream`, validating every hop through the SSRF guard; candidates are probed with a GET (body cancelled after headers) to read `Content-Type`/`Content-Disposition`. PixelDrain `/api/file/<id>` is accepted when its response is media. HubCloud/HubDrive pages are fetched as HTML (bounded 384 KiB), direct media candidates are tried first, then up to 2 intermediate hub links (`hubcloud`/`hubdrive` hosts and `/hubcloud.php`-style links); at most 4 direct candidates are probed per page. Failures report `No playable media found at that link.` / `Timed out resolving the stream link.` / `Cancelled.` or the proxy error.
- **Bounds**: resolution timeout 9000 ms per item, concurrency 4, 60 s result cache (max 256 entries, keyed by resolver + URL + sanitized headers), never caching tokens (fresh signed URL per call). Unsigned/unsupported URLs return `Invalid stream link.` / `Unsupported stream link.`.
- **Tokens, `manifestProxyUrl` and `directUrl`**: every accepted result is a same-origin `/api/proxy?t=<payload>.<sig>` URL signed with the proxy `SECRET`, a 24 h default TTL and the `x: 1` cross-host capability so HLS/DASH manifests fetched through the proxy can rewrite public off-site segment/key URIs. HLS/DASH results also carry `manifestProxyUrl`: a second token with both `x: 1` and the manifest-only `m: 1` capability, carrying the same target/headers, so the browser can fetch only the manifest through Reelraid and load variants/segments directly. Manifest-only tokens never proxy media bytes and are rejected on the path-proxy route; full-proxy `url` tokens never carry `m`. When the sanitized headers are empty, the result also carries `directUrl` (the final target URL) for consent-gated direct playback; the signed proxy URL remains the fallback. The proxy still resolves DNS and applies its SSRF/redirect guards on every request.
- Without `x` (local/embed provider tokens), HLS nested URIs stay restricted to the same site or `PROXY_ALLOW_HOSTS` as before.

### Server resolve endpoint

`POST /api/stremio/resolve` accepts `{ "type": "movie"|"series", "imdbId"?: "tt…", "tmdbId"?: <positive int> }` (at least one id). Validation: `400 bad_request` for bad type/id; `503 tmdb_unavailable` when no local/cache hit exists and TMDB is not configured; `404 not_found` when TMDB has no matching entry; `502 tmdb_error` for TMDB failures. Resolved IMDb/TMDB ids are remembered in the `meta` table as `stremio_imdb:<type>:<imdbId>` / `stremio_tmdb:<type>:<id>` → slug so repeat clicks skip the lookup. The server never fetches an addon URL.

### CSP changes

To let the browser fetch addon manifests/catalogs/streams and play their links directly, `server/app.js` now sends `img-src 'self' data: https:` (addon/catalog artwork), `media-src 'self' blob: https:` (direct Stremio HLS/MP4/WebM), and `connect-src 'self' https:` (addon fetches). Scripts remain self-only with no `unsafe-eval`, frames remain `https:`, and `frame-ancestors 'self'` is unchanged.

## Signed proxy (`server/proxy.js`)

`GET|HEAD /api/proxy?t=<token>` — tokens are `base64url(payload).base64url(HMAC-SHA256)` signed with `SECRET`. Payload: upstream URL `u`, sanitized provider headers `h`, expiry `exp`, optional cross-host capability `x` (`1` only for `/api/stremio/proxy` results; absent for ordinary provider tokens), and optional manifest-only capability `m` (`1` only for `manifestProxyUrl` tokens on direct/Stremio HLS/DASH sources).

- **Token checks** happen before any network access: missing/malformed/tampered/expired → `403 bad_token`. Manifest-only (`m`) tokens are rejected with `403 bad_token` on the `/api/proxy/p/:token/...` DASH path route before any fetch.
- **SSRF guard**: only `http(s)`, no credentials in the URL. Hostnames are resolved and every address is checked against loopback, private, link-local, CGNAT, multicast, reserved, documentation, and IPv4-mapped IPv6 ranges. Local-only names (`.local`, `.localhost`, `.internal`, single-label hosts) are rejected. Literal IPs skip DNS.
- **Redirects** are followed manually, up to 5 hops, each target re-validated by the SSRF guard. Redirect to a private address → `403`; too many hops or a missing `Location` → `502`.
- **Progressive video**: `Range` and `HEAD` pass through; `Content-Type`, `Content-Length`, `Content-Range`, `Accept-Ranges` are relayed. Upstream `video/*` types (including `video/x-matroska`) are relayed as-is; generic `octet-stream` for known video paths is relabelled to `video/mp4`, `video/webm` or `video/x-matroska` (`.mkv`). Upstream errors map to `502 upstream_error`.
- **Downloads**: `?dl=1` adds `Content-Disposition: attachment` with a sanitized filename from the optional `fn` query value (the watch page sends `Title (Year).ext` or `Title S01E05.ext`), falling back to the upstream URL path name or `download.<ext>` from the relayed content type; names keep the media extension, carry a UTF-8 `filename*` fallback, and strip control/header-injection characters. Attachment responses skip the byte cache, tail prefetch and cache store so the full body always carries the header; inline playback is unchanged.
- **Byte cache**: bounded in-memory cache governed by `PROXY_CACHE_MB` (default 32 MiB; `0` disables both caches). Complete `200` bodies with a `Content-Length` up to 2 MiB (HLS segments, init parts, keys, small files) are cached while being relayed when the request has no `Range`; repeat `GET`/`HEAD` requests are served from memory (up to 2048 entries, 10 min TTL, LRU eviction under the byte budget). For a progressive video response larger than 512 KiB, the proxy prefetches the last 512 KiB window in the background (`Range: bytes=<total-512KiB>-`); open-ended tail range requests (`Range: bytes=N-`) that land inside the window are answered from memory with `206` and the correct `Content-Range`. Up to 16 tail windows are kept; a prefetch that gets a non-206 response, a mismatched `Content-Range` or an error backs off for 5 minutes. Range requests outside the window bypass the cache and go upstream. Manifests are never cached (rewritten on each request).
- **HLS**: manifests are fetched (rejected above 8 MiB `Content-Length` and past 4 MiB of text), checked for `#EXTM3U` and against mislabelled video content types, then rewritten: URI attributes (`#EXT-X-MEDIA`, `#EXT-X-KEY`, `#EXT-X-MAP`, `#EXT-X-I-FRAME-STREAM-INF`, …) and segment/variant lines become fresh signed `/api/proxy?t=...` URLs resolved against the manifest URL and carrying the same provider headers. Nested hosts must be same-site (same registrable domain, e.g. `cdn.example.com` for `example.com`) or in `PROXY_ALLOW_HOSTS`; otherwise the URI is left untouched (so the browser fetches it directly and the SSRF guard is never bypassed). `data:`/`skd:` URIs are left as-is. Tokens with the `x` capability (from Stremio link preparation) sign any public off-site nested URI and propagate `x` to the nested tokens; literal private/local hosts and non-http schemes stay untouched, and DNS checks still run when each token is fetched.
- **Manifest-only proxy** (`m: 1` tokens): never proxies media segments or files and skips the byte/tail caches. The proxy always fetches the manifest upstream with GET (ignoring client `Range` and `dl=1`), forwards configured provider headers, checks the response is an HLS or DASH manifest (8 MiB declared / 4 MiB text cap), and answers with the manifest rewritten to absolute direct upstream URLs — no `/api/proxy` URLs remain, and variant/key/init/segment requests go browser→provider. HLS references resolve relative/protocol-relative/query URLs to direct URLs; `data:`/`blob:`/`skd:` refs stay untouched; credentialed, non-http(s) or literal private/local refs fail the manifest with `hls_unsupported`. DASH refs and BaseURLs are normalized to absolute direct URLs while preserving `$…$` templates, query strings and query-bearing BaseURLs, XML-escaped, allowing public cross-host targets; private/credentialed/non-http targets fail with `dash_unsupported`. Payload validation errors use `not_manifest` / `not_hls` / `not_dash` / `manifest_too_large` / `upstream_error`; responses carry `Cache-Control: private, max-age=10` and no attachment header.
- Responses stream with backpressure; client aborts cancel the upstream fetch.

## Admin panel

Open `/admin` and enter the token. The API requires `Authorization: Bearer <ADMIN_TOKEN>`; the login form calls `POST /api/admin/auth` to check it and keeps it in `sessionStorage`.

- **Overview**: catalog counts, provider counts, open reports, watchlist/progress row counts, ffprobe availability, TMDB status, last collection sync, and live memory cards: **Memory used**, **Memory available** and **Node process RSS** (`server/memory.js`). Effective memory follows a finite cgroup v2/v1 container limit when one exists below host RAM, otherwise host RAM from `/proc/meminfo` (`MemAvailable` preferred). The System panel lists system memory, container memory (or "No cgroup cap — host RAM applies"), Node process memory, and the sample timestamp.
- **Providers**: list, add, edit, enable/disable, delete, and **Test** each. Creating a provider whose name-derived id collides with an existing row is rejected with `409 conflict` instead of overwriting it; send the existing `id` to edit in place. The form includes **Stream language** and **Subtitle languages** fields (displayed as badges on each provider row); built-in provider fields are locked and only priority/enabled are sent. The form has a **Test template** button that validates the draft and probes sample URLs (movie TMDB 550, series TMDB 1399 S1E1). Direct drafts run `checkStream()`; embed drafts fetch the sample embed page (cache bypassed) and report `OK` only when HTTP status is 2xx, framing headers allow Reelraid, and no WAF/captcha was detected. A challenge, WAF block, framing block, HTTP error or timeout is reported as `FAILED` with the specific reason (status, WAF label, frame header) and whether viewers can solve it in-frame or in a new tab.
- **Reports**: open/resolved filters, resolve button, link to the title.
- **Catalog**: local title list with search, plus TMDB search and one-click import when TMDB is configured; manual collection sync (all three scopes: movie, series, anime).

## API summary

Public (`/api`):

| Method & path | Description |
|---|---|
| `GET /health`, `GET /config` | Status, site name, TMDB flag |
| `GET /providers` | Enabled providers with `{id,name,kind,priority,language,subtitleLanguages}` (no templates/headers/notes) |
| `GET /art/:kind/:file` | Generated poster/backdrop SVG (`poster`/`backdrop`) |
| `GET|HEAD /proxy?t=&dl=1` | Signed stream proxy (`dl=1` adds attachment disposition and bypasses the cache) |
| `GET /home` | Billboards + rows; refreshes stale TMDB collections when configured, rate-limited 120/min per IP |
| `GET /genres?type=` | Genre list with counts; `type` is `movie`, `series` or `anime` and syncs that section's TMDB collections when stale |
| `GET /titles?type=&genre=&sort=&q=&page=&perPage=` | Browse (`popular`, `rating`, `newest`, `release`, `title`); `type` is `movie`, `series` or `anime`; a typed request syncs that section's TMDB collections when stale. `anime` filters to the anime collection rows |
| `GET /search?q=` | Local search + TMDB (when configured), deduped |
| `GET /titles/:slug` | Detail (seasons/episodes for series, progress, watchlist flag, similar) |
| `GET /titles/:slug/season/:season` | Lazy-load a season's episodes |
| `GET /titles/:slug/sources?season=&episode=&embedProbe=1` | Playable sources + skipped providers; `embedProbe=1` lazily annotates each embed with its cached WAF/framing probe (`embedProbe`, never aborts listing on probe failure) and is rate-limited 30/min per IP |
| `POST /watchlist/:id` | Toggle watchlist |
| `GET /list` | Watchlist + continue watching for this cookie |
| `POST /progress`, `DELETE /progress/:id` | Save/remove progress |
| `POST /reports` | Report a title/episode/provider |
| `POST /stremio/resolve` | Map a Stremio catalog item's IMDb/TMDB id to a local title slug (`{ type, imdbId?, tmdbId? }` → `{ slug, title }`), importing from TMDB when configured; rate-limited 60/min per IP |
| `POST /stremio/proxy` | Prepare 1–20 browser-fetched Stremio links (`{ items: [{ url, resolve?, headers? }] }` → `{ results }`): sign direct media or resolve known pages into `/api/proxy?t=…` URLs; per-item `{ ok, url, kind, manifestProxyUrl?, directUrl? }` / `{ ok: false, error }` (HLS/DASH get a manifest-only proxy URL); rate-limited 120/min per IP |

Admin (`/api/admin`, bearer token): `POST /auth`, `GET /overview`, `GET|POST /providers`, `DELETE /providers/:id`, `POST /providers/test`, `POST /providers/:id/test`, `GET /reports?resolved=0|1`, `POST /reports/:id/resolve`, `POST /sync`, `GET /tmdb/search?q=`, `POST /import`.

Errors are JSON: `{ "error": { "code": "...", "message": "..." } }`. Request bodies are JSON, limited to 128 KB (`413 too_large`); malformed JSON → `400 bad_json`.

## Front-end routes

`/` home · `/movies` · `/series` · `/anime` · `/search?q=` · `/title/:slug` · `/watch/:slug?season=&episode=` · `/list` · `/admin`

The front end is a vanilla JS SPA (`public/js/{app,api,ui,views,player,admin,prefs,settings,stremio,swr-cache}.js`); development needs no build step — the server serves readable `public/` and generates the shell's full inline CSS from `css/app.css` (the single CSS source; see `scripts/shell-css.mjs`). For deployment, `npm run build` writes minified assets to `dist/public/` (esbuild, file-for-file, no bundling) with the minified full CSS pre-stamped into `index.html`; the server prefers `dist/public/` when present (`PUBLIC_DIR` forces a choice). The Docker image builds assets in a first stage and ships only `dist/`. `hls.js` is served from `/vendor/hls.min.js` out of `node_modules`. CSP is strict for scripts and frames: scripts only from self (no `unsafe-eval`), frames from `https:`, `frame-ancestors 'self'`; media allows self/blob/https, images self/data/https, and connect-src self/https so browser-side Stremio fetches and direct streams work. Because `script-src` has no `unsafe-eval`, tests interacting with the site must not rely on string-eval waits.

## Tests

```bash
npm test
```

Node's built-in test runner (`node:test`):

- `tests/lazy-catalog.test.mjs` — spawns the real server against a local mock TMDB (`TMDB_API_BASE`): cold Home syncs all nine movie/series/anime endpoints and renders rows/billboard, repeat Home and typed browse/genres/anime requests inside the TTL hit the cache, and anime membership filters `/api/titles?type=anime` and `/api/genres?type=anime`.
- `tests/build-assets.test.mjs` — build-time asset contract: `index.html` has the inline CSS placeholder and no external/deferred stylesheet link, `npm run build` minifies JS/CSS and stamps the full CSS once into `dist/public/index.html`, dir resolution prefers `dist/` unless `PUBLIC_DIR` overrides.
- `tests/proxy.test.mjs` — SSRF address classification, URL rejection, token sign/verify/tamper/expiry with `crossHost` and `manifestOnly` capabilities, HLS manifest rewriting (same-site and cross-host) plus manifest-only direct-URL rewriting/rejection, DASH rewriting plus manifest-only templates/cross-host/query/XML-escaping/rejection, manifest-only path-proxy `403 bad_token`, manifest-only HLS/DASH handler behavior (always GET, ignores Range/`dl=1`, no cache, header forwarding, validation/error codes, refetch), MP4/MKV Range/HEAD passthrough and content types, redirect handling, HLS master→variant→key/init/segment chain, bad manifests, stream-body idle timeout abort, segment cache GET/HEAD hits and Range bypass, byte-budget eviction, 2 MiB entry cap, zero-budget disable, MP4 tail prefetch/hit/backoff. Uses a public IP literal and a stubbed `fetch`; no external network.
- `tests/api.test.mjs` — spawns the real server with a temp `DATA_DIR` and TMDB disabled, seeds the TMDB fixture directly: headers/CSP/SPA fallback/assets (inline full CSS once, gzip + strong ETag/304 on the shell and revalidated assets, explicit `/index.html` shell), art, empty TMDB home fallback, browse, search, detail/seasons, sources (17 seeded embeds, signed tokens, `directUrl` on header-free direct providers, source language metadata), `/api/providers`, watchlist isolation, progress, reports, validation, `POST /api/stremio/resolve` (local IMDb/TMDB hit, meta cache, validation, 503/404 paths), `POST /api/stremio/proxy` (item-count validation, direct signing with `x`/`m` and sanitized headers, HLS/DASH manifest-only tokens, unsupported schemes, per-item errors), and per-IP rate limits for `/api/stremio/proxy` and `embedProbe=1`.
- `tests/stremio-media.test.mjs` — resolver unit suite with stubbed `fetch`/DNS: direct media signing (`manifestProxyUrl` only for HLS/DASH with `m: 1`, `directUrl` only when sanitized headers are empty), Pengu redirect/cache, PixelDrain, HubCloud chain and direct-first preference, HubDrive dead ends, four-candidate/two-hop bounds, SSRF private redirect refusal, redirect-loop bound, cancellation, batch order/isolation and concurrency cap.
- `tests/admin.test.mjs` — admin auth on every route, overview counters and memory snapshot, provider validation, draft template testing (embed + direct against a local HTML server), provider CRUD with language metadata and validation, seeded provider list/order, disabling and re-enabling a seeded provider, reports, TMDB-not-configured errors.
- `tests/providers.test.mjs` — seeded embed resolution: priority order, movie URLs, series season/episode substitution (including 2Embed's `embedtv/&s=&e=` form, AutoEmbed's `/tv/tmdb/{tmdb}-{s}-{e}`, MultiEmbed's query form, VidPrime's `/tv/{tmdb}/{season}/{episode}` and AnyEmbed's `/embed/tmdb-tv-{tmdb}-{season}-{episode}` forms), bounded concurrent direct-provider probing (`STREAM_CHECK_CONCURRENCY = 6`) with stable success/skip priority order, `mapWithConcurrency` ordering/limit, delete/disable stickiness across re-seeding, per-batch v2 and v3 seeding (deleted earlier rows stay gone, colliding admin ids win), custom provider ordering, language/subtitle metadata persistence and public provider projection, TMDB-less titles skipped with `needs a TMDB id`, direct providers exposing `directUrl` only when header-free, and HLS/DASH direct providers exposing signed manifest-only proxy URLs with/without required headers.
- `tests/player.test.mjs` — pure player helpers: `directPlaybackUrl` safety filtering, `needsDirectConsent` gate, `manifestPlaybackUrl` validation, `sourceTransport`/`fallbackTransportAfter` direct→manifest-only→full-proxy chain, `sourcePlaybackUrl` transport selection, `shouldFallbackToProxy` one-shot semantics, and `DIRECT_CONSENT_KEY`.
- `tests/views.test.mjs` — static view invariants (billboard rotation pauses independently for hover and focus) and `h()` URL-attribute scheme filtering.
- `tests/prefs.test.mjs` — preference defaults/normalization (including `stremioEnabled`, per-addon `enabled`, `stremioTimeoutSec`), localStorage read/write/corrupt-data recovery, favorite toggling, scoring/stable sorting, fallback notes, language labels, `savePrefs` persistence and `rr:prefs-changed` event.
- `tests/stremio.test.mjs` — manifest URL/base normalization, manifest parsing and catalog filtering, stored-addon cleanup (including 60-catalog addons), `activeStremioAddons`, provider id hashing, stream eligibility/planning/URLs, playable-link and resolvable-page classification, header sanitizing, quality detection, source conversion/deduping/caps, `anySignal`, capped JSON reads, `fetchManifest`/`fetchStreamsFromAddon`/`fetchCatalogPage` error modes and timeout behavior plus network-only retry/cache-bust/abort behavior, `enrichStremioSources` validation, 20-item and byte-bounded batch concurrency (2 in flight), order, first-failure sibling abort, timeout/cancel plus `directUrl` and HLS/DASH `manifestProxyUrl` pass-through/removal rules, and all-catalog selection across multiple addons without caps.
- `tests/swr-cache.test.mjs` — pure SWR cache semantics: null/peek hits, fresh/stale TTL boundaries, zero/negative/invalid TTL clamping, clear, and keyed-cache isolation, per-entry timestamps and LRU eviction limits.
- `tests/memory.test.mjs` — `/proc/meminfo` and cgroup memory parser edge cases plus a live `getMemoryStats()` consistency check.
- `tests/waf.test.mjs` — `X-Frame-Options` / CSP `frame-ancestors` classification, WAF/captcha page detection (Cloudflare challenge/block, Sucuri, Turnstile, reCAPTCHA), `probeEmbed()` browser headers, provider header forwarding, 64 KB body cap, timeout, cache hit/expiry, `annotateEmbedSources()` embeds-only behavior and bounded probe concurrency, and direct-stream/manifest WAF skip messages.

## Docker

```bash
docker compose up -d --build
```

The image is `node:22-bookworm-slim` with `ffmpeg`/`ffprobe`, runs as the non-root `node` user, stores everything under `/data` (named volume `reelraid-data`), and exposes port 8080. Compose reads `.env` if present (Compose v2.24+); otherwise defaults apply. Find the generated admin token with:

```bash
docker compose exec reelraid cat /data/admin-token.txt
```

Or set `ADMIN_TOKEN` in `.env`. `.env` and `data/` are excluded from the image by `.dockerignore`.

## Project layout

```
server/
  index.js        entry point, graceful shutdown, no request timeout for long video
  app.js          Express app, CSP/security headers, static files, SPA fallback, error handler
  config.js       .env loading + config
  db.js           node:sqlite schema (titles, episodes, providers, stream_checks, embed_checks, watchlist, progress, reports, collections, meta)
  catalog.js      per-section TMDB collection sync (movie/series/anime), Home fallback, browse, search, detail, progress, watchlist, reports, import
  tmdb.js         TMDB client + mappers
  providers.js    provider validation/CRUD, template testing, resolveSources
  streamcheck.js  browser-playable gate (HTTP + ffprobe codec allowlist, SQLite cache)
  waf.js          advisory embed WAF/framing probe + classifier + cache (classify/build-page helpers)
  proxy.js        signed proxy, SSRF guard, Range passthrough, HLS rewriting, bounded byte cache + tail prefetch
  stremio-media.js server-side Stremio link preparation: direct signing + known-page resolution
  memory.js       process/system/cgroup memory snapshot for admin overview
  auth.js         admin bearer check, client cookie, header sanitizing, token sign/verify
  art.js          generated SVG posters/backdrops
  routes/api.js   public API
  routes/admin.js admin API
public/           index.html, favicon.svg, css/, js/ (incl. prefs.js, settings.js), vendor/hls.min.js (generated from node_modules)
scripts/seed.js   seed free embed providers
tests/            helpers.mjs + *.test.mjs
```

## Notes

- Streams are verified at the moment they are listed, not at the moment the browser plays them; upstream URLs can still die or be geo-blocked later. If a source fails in the player, report it and an admin can disable or replace the provider.
- Watchlist and progress are per-browser-cookie. Clearing cookies resets them; there are no user accounts.
- Viewer preferences (`rr_prefs_v1`) live in `localStorage`, per browser and origin; clearing site data resets them and they do not sync across devices.
- Favorite providers, language and resolution preferences only reorder sources; they never add a stream the server did not return. Provider language/subtitle metadata is declared by the admin, not probed from the stream.
- Auto-switch on failure applies to direct MP4/HLS sources in the `<video>` element. Third-party embeds run cross-origin inside an iframe, so the player cannot detect their playback errors — pick another provider from the watch-page source dropdown.
- Embed providers (the seeded free players and any admin-added ones) execute third-party scripts inside an iframe. The server can only probe the embed URL's HTML for WAF challenges and framing headers — it cannot prove the player will stream, and cross-origin rules stop the watch page from seeing a captcha inside the frame. When a provider asks for verification, either solve it in the frame (if framing is allowed) or use **Open in new tab**, solve it there, and return — the embed reloads automatically. Some seeded players show ads; disable any that misbehave in Admin → Providers (the seed marker keeps them disabled). Free embed domains move and die often — update the template in Admin or disable the row when one breaks.
- OS media controls (MediaSession) are wired for direct `<video>` sources only; embed iframes are cross-origin and keep their own controls. Movies report title + year; series report `S2 E5: Episode Name` / show title and register previous/next track handlers only when an adjacent episode exists. Artwork uses TMDB backdrop/poster and is skipped for generated SVG art.
- The proxy byte cache and MP4 tail prefetch live in process memory only: they are cleared on restart, are not shared between instances, and are bounded by `PROXY_CACHE_MB` (segments) plus at most 16 × 512 KiB of tail windows. See `known-issues.md` for the eviction and backoff rules.
- Direct-stream scraping (extracting raw HLS/MP4 URLs from provider pages) is not shipped. Tested extractor libraries and the VixSrc API returned no usable streams from this environment on 2026-12-28; third-party providers remain iframe embeds. Details are in `known-issues.md`.
