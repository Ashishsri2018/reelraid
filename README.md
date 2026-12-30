# Reelraid

Self-hosted movie/series/anime streaming: browse/search, title/season/episode pages, MP4/HLS/DASH player, per-browser watchlist/continue, reports, token admin.

> **Disclaimer:** Browser UI only, no media stored. Embeds, consented direct and manifest-only HLS/DASH load browser→provider (only manifests relayed); full proxy relays bytes via cache. Metadata/art belong to TMDB/providers; unaffiliated with them; use permitted services and obey laws. **[MIT](LICENSE)** unless another license says otherwise; dependencies/TMDB keep their terms.

Configure TMDB/Admin; Stremio addons are browser-only, off by default.

## Requirements and quick start

- **Node.js 22.5+** (`node:sqlite`; scripts use `--no-warnings`); **ffprobe** (ffmpeg) optional/recommended (fallback: container/content-type).

```bash
npm install
npm start          # node --no-warnings server/index.js; http://localhost:8080
npm run dev        # --watch
npm run seed       # seed free embeds only
npm run build      # minify JS/CSS -> dist/public
npm test           # node:test; isolated temp DATA_DIR per suite
```

First start creates `data/reelraid.db`, `data/secret.key`, `data/admin-token.txt` (printed); `/admin` opens a new tab so playback stays mounted. `TMDB_API_KEY` or `TMDB_READ_TOKEN` enables collections/search/import; Home/browse refresh stale scopes (TTL+dedupe). No demo catalog.

## Configuration

Copy `.env.example` to `.env`; real env wins; empty var (`TMDB_API_KEY=`) disables it.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` / `HOST` | `8080` / `0.0.0.0` | HTTP port/bind |
| `SITE_NAME` / `SITE_TAGLINE` | `Reelraid` / `Movies and series. Press play.` | Name; title + `/api/config` tagline (footer name only) |
| `DATA_DIR` | `data` | DB/`secret.key`/`admin-token.txt` dir (project-relative) |
| `DB_FILE` | `$DATA_DIR/reelraid.db` | SQLite path (relative under `DATA_DIR`) |
| `ADMIN_TOKEN` | generated → `data/admin-token.txt` | Bearer `/api/admin/*` + login |
| `SECRET` | generated → `data/secret.key` | HMAC key for proxy URLs |
| `TMDB_API_KEY` / `TMDB_READ_TOKEN` | — | v3 key / v4 read token |
| `TMDB_TIMEOUT_MS` | `15000` | TMDB timeout |
| `TMDB_API_BASE` / `TMDB_IMAGE_BASE` | `https://api.themoviedb.org/3` / `https://image.tmdb.org/t/p` | API/image bases |
| `COLLECTIONS_TTL_HOURS` | `6` | Collections cache TTL |
| `DETAIL_TTL_HOURS` / `SEASON_TTL_HOURS` | `168` / `168` | Detail/season refresh |
| `SEED_EMBED_PROVIDERS` | `true` | Seed 17 free embeds, 3 once-per-DB batches (`false` skips) |
| `PROXY_TOKEN_TTL_HOURS` | `24` | Proxy URL lifetime |
| `PROXY_CONNECT_TIMEOUT_MS` | `20000` | Upstream connect timeout |
| `PROXY_STREAM_IDLE_TIMEOUT_MS` | `60000` | Abort after upstream silence (backpressure exempt) |
| `PROXY_CACHE_MB` | `32` | Segment/small-file + MP4 tail cache (`0` disables both) |
| `PROXY_ALLOW_HOSTS` | — | Extra hosts for cross-site nested HLS |
| `STREAM_CHECK_TTL_HOURS` | `6` | Direct check cache TTL |
| `EMBED_PROBE_TIMEOUT_MS` / `EMBED_CHECK_TTL_MINUTES` | `15000` / `30` | Probe timeout/cache TTL |
| `FFPROBE_PATH` | `ffprobe` | ffprobe binary |

Changing/losing `SECRET`/`secret.key` invalidates proxy URLs; losing `data/` loses DB/token. `PUBLIC_DIR` overrides assets; `REELRAID_ALLOW_PRIVATE_FETCH=1` is test-only.

## Features

- **Catalog/Player**: Movies/Series/Anime; Home billboard/Continue/rows; detail cast/seasons/similar; `<video>` for MP4/WebM/MKV/MOV/HLS/DASH (native Safari/iOS HLS, hls.js/dash.js), ranked menu, resume, next ep, Captions/Quality, failover, watchdog, reload restore, MediaSession.
- **Viewer**: `rr_prefs_v1`; Stremio off by default; anonymous `HttpOnly` `rr_cid` watchlist/continue; downloads (`dl=1`); embed help; reports/admin.

## Catalog: TMDB and Home fallback

TMDB syncs per section: Movies (trending/popular/top-rated), Series, Anime; Home refreshes stale sections. Markers `collections_synced_at:movie|series|anime` cache `COLLECTIONS_TTL_HOURS`; failures leave marker + 5-min backoff (`collections_retry_after:<type>`); Admin → Catalog → Sync forces all. `/api/home` awaits refresh: 6 movie/series rows + 3 anime; no TMDB → `{billboard:[],rows:[],tmdb:false}` + guidance unless Stremio active.

**Anime**: `/anime` curates ordinary `movie`/`series` rows from 3 TMDB discover queries (`with_genres=16`, `with_original_language=ja`): `trending_anime`, `popular_anime_movies`, `top_anime`; detail/playback/browse match, `/api/titles?type=anime` + `/api/genres?type=anime` filter, Home links `/anime`; lazy search/Admin import.

## Providers

Editable `direct`/`embed` rows in Admin; none built in.

**Seeded free embeds** (`SEED_EMBED_PROVIDERS=true`): 23 no-key embeds, 4 batches, priority = test order (v1 12 headless-Chrome tested; v2 3 captcha-gated; v3 2 headless 2026-12-28; v4 6 headless 2026-12-30, non-captcha first):

| id | name | prio | movie URL | series URL | notes |
|---|---|---:|---|---|---|
| `vidfast` | VidFast | 10 | `https://vidfast.vc/movie/{tmdb}` | `https://vidfast.vc/tv/{tmdb}/{season}/{episode}` | HLS, plays |
| `vidnest` | VidNest | 20 | `https://vidnest.fun/movie/{tmdb}` | `https://vidnest.fun/tv/{tmdb}/{season}/{episode}` | HLS, plays |
| `vidrift` | VidRift | 30 | `https://embed.vidrift.net/embed/movie/{tmdb}` | `https://embed.vidrift.net/embed/tv/{tmdb}/{season}/{episode}` | MP4/HLS, plays |
| `vidcine` | VidCine | 40 | `https://player.vidcine.net/embed/movie/{tmdb}` | `https://player.vidcine.net/embed/tv/{tmdb}/{season}/{episode}` | HLS, plays |
| `cinezo` | Cinezo | 50 | `https://player.cinezo.live/embed/movie/{tmdb}` | `https://player.cinezo.live/embed/tv/{tmdb}/{season}/{episode}` | HLS, plays |
| `vidcore` | VidCore | 60 | `https://vidcore.org/embed/movie/{tmdb}` | `https://vidcore.org/embed/tv/{tmdb}/{season}/{episode}` | loads streams |
| `vidy` | Vidy | 70 | `https://vidy.st/movie/{tmdb}` | `https://vidy.st/tv/{tmdb}/{season}/{episode}` | loads 1080p HLS |
| `videm` | Videm | 80 | `https://videm.cc/embed/movie/{tmdb}` | `https://videm.cc/embed/tv/{tmdb}/{season}/{episode}` | autoplays HLS |
| `vidbolt` | VidBolt | 90 | `https://vidbolt.xyz/movie/{tmdb}` | `https://vidbolt.xyz/tv/{tmdb}/{season}/{episode}` | plays after click |
| `vidsrc` | VidSrc | 100 | `https://vidsrc.sh/embed/movie/{tmdb}` | `https://vidsrc.sh/embed/tv/{tmdb}/{season}/{episode}` | loads; ads |
| `vidlink` | VidLink | 110 | `https://vidlink.pro/movie/{tmdb}` | `https://vidlink.pro/tv/{tmdb}/{season}/{episode}` | loads; some H.265/HEVC |
| `2embed` | 2Embed | 120 | `https://www.2embed.cc/embed/{tmdb}` | `https://www.2embed.cc/embedtv/{tmdb}&s={season}&e={episode}` | loads; expect play/ad click |
| `autoembed` | AutoEmbed | 130 | `https://autoembed.me/movie/tmdb/{tmdb}` | `https://autoembed.me/tv/tmdb/{tmdb}-{season}-{episode}` | in-frame rotate-circle captcha |
| `vixsrc` | VixSrc | 140 | `https://vixsrc.to/movie/{tmdb}` | `https://vixsrc.to/tv/{tmdb}/{season}/{episode}` | Turnstile; framing allowed |
| `multiembed` | MultiEmbed | 150 | `https://multiembed.mov/?video_id={tmdb}&tmdb=1` | `https://multiembed.mov/?video_id={tmdb}&tmdb=1&s={season}&e={episode}` | Turnstile + `X-Frame-Options: SAMEORIGIN`; new tab |
| `vidprime` | VidPrime | 160 | `https://vidprime.top/movie/{tmdb}` | `https://vidprime.top/tv/{tmdb}/{season}/{episode}` | vidsrc.pm redirect; HLS no captcha; some titles 502 |
| `anyembed` | AnyEmbed | 170 | `https://anyembed.xyz/embed/tmdb-movie-{tmdb}` | `https://anyembed.xyz/embed/tmdb-tv-{tmdb}-{season}-{episode}` | smashystream redirect; HLS no captcha; "Tap to continue" ad/source list |
| `cinesrc` | CineSRC | 180 | `https://cinesrc.st/embed/movie/{tmdb}` | `https://cinesrc.st/embed/tv/{tmdb}-{season}-{episode}` | 1080p HLS, no captcha; dashed series path |
| `mappletv` | MappleTV | 190 | `https://mapple.rip/watch/movie/{tmdb}?autoPlay=true&theme=%239900ff` | `https://mapple.rip/watch/tv/{tmdb}-{season}-{episode}?nextButton=true&autoPlay=true&theme=%239900ff` | HLS, no captcha; redirects to mapple.fun |
| `anthra` | Anthra | 200 | `https://player.anthra.to/movie/{tmdb}` | `https://player.anthra.to/tv/{tmdb}/{season}/{episode}` | HLS, no captcha; `frame-ancestors *` |
| `atlantic` | Atlantic | 210 | `https://embed.atlantic.st/embed/movie/{tmdb}` | `https://embed.atlantic.st/embed/tv/{tmdb}/{season}/{episode}` | HLS, no captcha; click to start |
| `vidgold` | VidGold | 220 | `https://player.vidgold.net/embed/movie/{tmdb}` | `https://player.vidgold.net/embed/tv/{tmdb}/{season}/{episode}` | in-frame Turnstile |
| `1embed` | 1Embed | 230 | `https://1embed.lol/movie/{tmdb}` | `https://1embed.lol/tv/{tmdb}/{season}/{episode}` | Turnstile; `frame-ancestors *` |

Markers `default_embed_providers_v1/v2/v3/v4` (12/3/2/6) run once per DB/batch; later batches never revive deleted rows; edits/disables/deletes persist. Seeded rows need TMDB id; `SEED_EMBED_PROVIDERS=false` skips fresh DB.

- `direct`: MP4/WebM/MKV/MOV/HLS/DASH URL after `checkStream()`; signed `/api/proxy?t=…`, manifest-only for HLS/DASH, `directUrl` if header-free (consent); failures retry manifest-only then prompt for full proxy; header-bearing HLS/DASH try manifest-only first unless full proxy chosen.
- `embed`: `<iframe>` (`frame-src https:`) when template fills; WAF/framing probe only.

Fields: `movieUrl`/`seriesUrl` templates support `{tmdb}`,`{imdb}`,`{id}`,`{season}`,`{episode}`,`{type}`,`{title}` (slug); `http(s)`; require `{tmdb}`/`{imdb}`/`{id}`, series also `{season}`+`{episode}`; values URL-encoded; unknown/missing skip. `headers` JSON allowlist `Referer`,`User-Agent`,`Origin`,`Accept`,`Accept-Language`,`Sec-Fetch-{Site,Mode,Dest,User}`; C0 incl CR/LF→spaces, ≤600 chars, sent/signed. Header-bearing direct lacks `directUrl`; header-free adds it. `priority` 0–1000 lowest first; `language` optional code (`en`,`pt-br`); `subtitleLanguages` comma/JSON list ≤32 deduped lowercase; seeded embeds untagged; optional, preserved on partial update, malformed→`400`. `GET /api/providers`: enabled only `{id,name,kind,priority,language,subtitleLanguages}`.

### Browser-playable gate (`server/streamcheck.js`)

Before `/api/titles/:slug/sources` returns a direct stream: `http(s)`; `.m3u8`→HLS, `.mpd`/`application/dash+xml`→DASH; ranged GET `bytes=0-65535` (15 s) 2xx/206 (`Upstream responded N`); HTML/JSON rejected (`URL returned a web page, not a video stream`). Progressive needs known container (`video/mp4`/`x-m4v`, `video/webm`, `video/quicktime`, `video/x-matroska`/`matroska`) or `octet-stream`/missing + `.mp4/.m4v/.mov/.webm/.mkv`; unknown `video/*` (FLV/MPEG-TS/AVI…) rejected. HLS starts `#EXTM3U`; DASH static single-Period unencrypted (`server/dash.js`). ffprobe via short-lived authenticated loopback proxy (SSRF-guarded, 2 MB/3 s cap) requires ≥1 browser video (`h264`,`hevc`,`vp8`,`vp9`,`av1`) and, if audio, ≥1 browser audio (`aac`,`mp3`,`opus`,`vorbis`,`flac`,`ac3`,`eac3`,`alac`,`pcm_s16le`,`pcm_s24le`); attached pictures ignored; multi-track/metadata-less fallback; `{video:[{name,tag}],audio:[…]}` in `stream_checks.codecs`/`codecs`; kinds preserved. Cached `STREAM_CHECK_TTL_HOURS`; Admin **Test template** bypasses. Failures omit from `sources`, list in `skipped`; error overlay if none play. `STREAM_CHECK_CONCURRENCY = 6`, priority preserved.

### WAF/framing (`server/waf.js`)

Embeds probed server-side: desktop UA, 64 KB cap, `EMBED_PROBE_TIMEOUT_MS`, cached `EMBED_CHECK_TTL_MINUTES` in `embed_checks`, dedupe, max 4 concurrent/request. Statuses `ok`; `challenge` (Turnstile/reCAPTCHA/hCaptcha/Friendly Captcha/generic); `blocked`; `frame_blocked` (`X-Frame-Options`/CSP `frame-ancestors`, can coexist with WAF); `http_error`; `unreachable`. Payload `{status,httpStatus,finalUrl,frameBlocked,frameReason,waf,detail,checkedAt}` (`null` non-embeds). Advisory: `GET …/sources` probe-free; watch lazily requests `?embedProbe=1`; never hides sources; cross-origin frames unreadable; solve in-frame if allowed else new tab→solve→return. UI: `challenge`→dismissible `.waf-banner` (Open new tab/Reload); `frame_blocked`/manual **Captcha?**→`.waf-overlay` (Open new tab/Reload frame/Load frame anyway/Try next source). Return reloads once after 900 ms + toast; Escape/close/dismiss suppresses hint until reselect. `streamcheck.js` shares named-skip classifier (`Upstream blocked by Cloudflare check (HTTP 403)`…).
## Viewer settings and failover

`localStorage['rr_prefs_v1']` defaults `{"streamLanguage":"any","subtitleLanguage":"any","preferredResolution":"auto","favoriteProviders":[],"autoSwitchOnFail":true,"pauseWhenHidden":true,"stremioEnabled":false,"stremioAddons":[],"stremioTimeoutSec":60}`; failed writes use memory for the visit; bad fields normalize individually.

- **Ranking/UI**: `sortSources` stable favorite→stream language→exact resolution→subtitle language→server order (never drops); `preferenceNotes` (`!`) flags unmet; preferred starts at `startIndex`; pref changes re-sort/switch only at start. Strict local `YYYY-MM-DD`; season 0 valid, regular preferred. Star listboxes use `clampMenuLeft`; badges show kind/quality/language/grouped `subtitleLanguageSummary` (`Subs English(5), Spanish`); underbar under **More actions**. Captions overrides subtitle language for session; Quality picks Auto/HLS levels/direct alternatives.
- **Transport/failover**: direct only; `autoSwitchOnFail` next untried (toast), off offers **Try next source**/**Try again**; **Try again** clears failed+manifest/full-proxy marks, keeps resume, reloads current. Picks/retries `{gesture:true}` play immediately; auto/restore non-gesture; embeds unmonitorable. Header-free `directUrl` requires `.direct-consent` (**Play direct**/**Use full proxy**); per-tab `sessionStorage['rr_direct_consent_v1']` `'allow'|'deny'` (memory fallback). `'allow'` failures auto-fall only to manifest-only HLS/DASH; full proxy stops at `.proxy-prompt` (**Use full proxy**/**Cancel**), no timer/silent retry; it marks only that source, reloads with gesture, keeps choice; Cancel/Escape fails over. Codec failures skip transports. Header-bearing HLS/DASH try manifest-only first unless `'deny'`; other non-`directUrl` use full proxy. Reset marks on `selectSource`, auto-failover re-entry, `tryNextFailed`, `retryAll`. Tokens signed not encrypted—no secrets in templates.
- **Controls/saver**: single click never pauses/plays; double-click fullscreen; Space/K/OS controls; ≤480 px hides skip/PiP; idle 4 s only while playing/not menus open. Hidden tabs suspend watchdog/HLS error count/countdown, defer fatal errors, resume browser-paused unless explicitly paused. `pauseWhenHidden` (default on) pauses/stops HLS (PiP exempt); hls.js `autoStartLoad:false` starts on play, stops pause/ended/hidden. Saver: saveData→480p / 2G→360p (no autoplay); 3G or discharging battery≤20%→720p; buffers 15/10 vs 30/20 s; highest≤cap else lowest. 20 s no-progress fails (`stream stalled`); 4 consecutive non-fatal HLS errors fail; progress saves 30 s+pause/hide/unload.
- **Loading/restore**: lazy `player/admin/settings/hls/dash` (15 s shared loader, cleanup/retry); inline `app.css`; gzip/ETag/304/`no-cache`; `?v=20261230-10`; cards `w780`, heroes `w1280`; lazy billboard; SVG fallback; no backdrop-filter/scroll-snap/content-visibility/smooth scroll. `STREAM_CHECK_CONCURRENCY=6`. Boot prefetches `/api/home`+`/api/list` only without active Stremio home; SWR 15 s; Stremio cache 60 s/128 LRU/6 concurrent. Reload restore `sessionStorage['rr_watch_source_v1:<titleId>:<season>:<episode>']` (`:movie`) = `{id,resolvedFrom?}`; reload-only, consumed once; late Stremio switches on settle; manual clears; unmatched drops after addons settle.

## Stremio addons

Browser-only (`public/js/{stremio,settings,views}.js`); server never fetches addon JSON. `POST /api/stremio/resolve` maps ids to slugs; `POST /api/stremio/proxy` signs/resolves links.

- **Settings**: `stremioEnabled` false blocks addon traffic/rows/sources; notes explain TMDB fallback (`Showing the TMDB catalog instead.`). `stremioAddons` ≤20 deduped by manifest URL; stores metadata, resources, constraints, hints, catalogs (≤12), enabled(false); types `movie|series|anime|anime.movie|anime.series` (anime keeps meta movie/series); repair on read; old dropped catalogs need **Refresh**. Add validates HTTPS manifest URL (optional `/manifest.json`, trailing slash); auto-enables when master on (`Added <name> — enabled automatically.`) else disabled. Configure opens new tab `noopener`; `stremioTimeoutSec` 5–180 default 60 clamped. Refresh/edit (**Save URL**)/remove/star/enabled preserve enabled, migrate favorite on id change, leave row unchanged on failure; provider id `stremio-<fnv8>` shared with favorites.
- **Protocol/caps**: base strips trailing `/manifest.json`, keeps config path/query. Stream `GET {base}/stream/{movie|series}/{id}.json` (IMDb else `tmdb:<id>`; series `{id}:{season}:{episode}`, per resource/idPrefixes), parallel append/dedupe. Catalog `GET {base}/catalog/{type}/{catalogId}.json`; needs catalog resource + `catalog.types`; unsupported required extras skipped, genre-only renders. Caps ≤12 catalogs/addon, 24 rows, 20 items/row, 15 s manifest/catalog timeout, concurrency 6, ≤100 streams scanned/addon & 300 total, bodies ≤1 MiB manifest/8 MiB catalog+stream. CORS GET, credentials omit, `no-store`, no custom headers, shared abort; network/CORS retry ≤3 (180/420 ms, `_rr_retry=<attempt>-<timestamp>`); other failures fail fast.
- **Playable**: HTTPS only (loopback HTTP tests), ≤8192, no creds/private targets; `.m3u8→hls`, `.mpd→dash`, `.mp4/.m4v→mp4`, `.webm`, `.mov`, `.mkv`; extension wins; S3 metadata honored; reject FLV/AVI/WMV/MPG/TS, archives/ISO/exe, torrents/subtitles/images/docs/HTML/JSON/XML. Known pages beat manifest-like hints (else hints→HLS): Pengu `pengu.uk/play/…`, PixelDrain `pixeldrain.dev|com/api/file/<id>`, HubCloud `hubcloud.<tld>/drive|file/…` (not `/drive/admin`), HubDrive `/file/…`, FshareTV `fsharetv.co/api/media/<token>`, Cno `cno.to/api/s/<n>/(movie|series)/<id>`, `*.workers.dev/d/<token>` → `page`+named resolver; unknown/extensionless → `page` `resolver:'probe'`. Drop `infoHash`/`externalUrl`/`ytId`-only & non-HTTPS; ignore `notWebReady`; sanitize `proxyHeaders.request` to 9 headers. Quality from URL/name (`2160p/4k/uhd`…`240p`) else `Auto`.
- **Subtitles/source/enrich**: `stream.subtitles` `.vtt`/`.srt` (`.m3u8` dropped), ≤8, ≤8192, sanitized `lang`/`label`, deduped; only signed `s:1` WebVTT sidecars survive as external `<track>`s (SRT converted server-side); raw URL deleted. Source keeps stremio id (`<addon8>:<url8>`), provider, direct mode, labels/url/flags/headers; enrichment preserves order, signs same-origin `url`/known kind, sets `needsResolve:false`/`resolvedFrom`; `manifestProxyUrl` only HLS/DASH distinct same-origin signed; validates/deletes invalid `directUrl` (HTTPS/loopback, no creds, ≤8192); shares consent/manifest/full-proxy/failover/MediaSession/ranking. `enrichStremioSources`: batches ≤20/≤96 KB to `/api/stremio/proxy`, concurrency 2; per-item/batch failure drops affected links; deadline timeout keeps prepared batches (`partialError`), user cancel discards; alt id prefixes retry when enrichment drops every link; dedupe `resolvedFrom||url`; `partialError`.
- **Reload/home/title**: `.source-addon-reload` aborts fetch/prep, marks pending `aria-busy`, refetches minus that addon; stale sources/seen/player removed, new appended, empty tears down (destroys player if none), failure keeps old, hidden clicks queue, stale completions ignored; player uses `addSources`/`removeSources`. Rows `<addon> · <catalog> · Movies|Series|Anime`; rendering hides `.home-default` (no `/api/home`/`/api/list`), TMDB fallback only if none/all fail/empty. Genre `.menu-select`: placeholder-only hides; declared `All` first/default; else manifest default or first real genre (never synthetic `All`); required zero-option keeps hidden `genre=All` fallback. `>` expands `.row.is-expanded`; collapsed hides **Load more**, expanded appends next deduped `skip`. Cache per addon base+type/id+extras: 60 s fresh, 128 LRU, successes only; stale revalidates (6 concurrent), failed stale keeps, reload clears. Card click: valid IMDb/TMDB posted directly (`mal:`/`kitsu:` ignored); else `/meta/<type>/<id>` then `/api/stremio/resolve` (`genericId` fallback only; local/meta/TMDB import incl `tvdb:`), returns `{slug,title}`, navigates `/title/<slug>`.
- **Watch**: panel `Searching Stremio addons…` count/timeout; per-addon searching/link-count/timeout/cancel/error states. Only enriched sources append via `player.addSources` without interrupting playback; local sources start normally; merged share failover/20 s stall/4 HLS error cutoff. Toggle/remove aborts inactive, removes cards/menus, prunes sources/seen, active removed fails over, none left destroys player, re-enable refetches.
- **Endpoints/CSP**: `POST /api/stremio/proxy` `{items:[{url,resolve?,headers?,subtitles?:[{url,lang?,label?}]}]}` 1–20 (`400 bad_request`) → ordered `{results}` of `{ok:true,url,kind,manifestProxyUrl?,directUrl?,subtitles?}` or `{ok:false,error}`. Pre-fetch rejects `Unsupported stream link.`/`Invalid stream link.`; direct media signed without fetch (`resolve` ignored); pages need `resolve!==false`. Resolver handles pages (direct/ext/S3/probe headers/path hints, Pengu ≤5 SSRF-guarded redirects, HTML ≤384 KiB, ≤4 candidates/≤2 hubs), errors `No playable media found at that link.`/`Timed out resolving the stream link.`/`Cancelled.`/proxy error; 9000 ms/item, concurrency 4, 60 s cache (256 resolver+URL+headers; no tokens), `x:1`, HLS/DASH `m:1` `manifestProxyUrl`, header-free `directUrl`; disconnect aborts. `POST /api/stremio/resolve` `{type:'movie'|'series',imdbId?,tmdbId?,genericId?}` (≥1 id); generic ignored with valid IMDb/TMDB, alone only series `tvdb:<id>`; errors `400 bad_request`/`400 unsupported_id`/`503 tmdb_unavailable`/`404 not_found`/`502 tmdb_error`; hits in `meta` `stremio_imdb:<type>:<imdbId>`/`stremio_tmdb:<type>:<id>`; 404 cache 5 min/≤512; CSP adds img `'self' data: https:`, media `'self' blob: https:`, connect `'self' https:`; scripts self-only, frames `https:`, `frame-ancestors 'self'`.
## Signed proxy (`server/proxy.js`)

`GET|HEAD /api/proxy?t=<token>`; token = `base64url(payload).base64url(HMAC-SHA256)` with `SECRET`; payload `{u,h,exp,x?,m?,s?}` (URL, sanitized headers, expiry, cross-host, manifest-only, subtitle-only); `/api/proxy/p/:token/*splat` = DASH path proxy.

- **Validation/SSRF**: token before network; ≤24576 chars (client ≤32768), invalid/tampered/expired → `403 bad_token`; path proxy rejects `m`/`s` (`403 bad_token`), keeps raw percent suffix, single decode (reject double-encoded separators/controls/traversal), supports `%20`, pins origin. Only `http(s)`, no creds; reject loopback/private/link-local/CGNAT/multicast/reserved/documentation/IPv4-mapped/local-only names after DNS (literal IPs skip DNS). Redirects ≤5 revalidated (private `403`, too many/missing Location `502`); manifest timeout `504 proxy_error` (`Upstream timed out.`).
- **Streaming/cache/dl**: `Range`/`HEAD` pass; relay headers; `video/*` kept, octet-stream on known paths relabelled `video/mp4|webm|x-matroska`; upstream errors `502 upstream_error`; backpressure/abort. `?dl=1` attachment from sanitized `fn` (`Title (Year).ext`/`Title S01E05.ext`) else URL path/`download.<ext>`; keep extension, UTF-8 `filename*`, strip control/injection; skips caches/prefetch. `PROXY_CACHE_MB` (32 MiB; `0` disables both): complete `200` ≤2 MiB/Content-Length/no Range cached (≤2048, 10 min TTL, LRU); progressive >512 KiB prefetches tail, open-ended tails in served `206` + `Content-Range` (≤16 windows, bad prefetch backs off 5 min); other ranges bypass; manifests uncached.
- **HLS/manifest-only**: fetch caps 8 MiB declared/4 MiB text; reject mislabelled video, require `#EXTM3U`; rewrite URI attrs (`#EXT-X-MEDIA/KEY/MAP/I-FRAME-STREAM-INF`…) + segment/variant lines to fresh signed `/api/proxy?t=…` with headers; nested same-site or `PROXY_ALLOW_HOSTS`; `data:/skd:` untouched; `x:1` signs public off-site nested URIs + propagates `x` (private/local/non-http untouched). `m:1` no media/caches, always GET (ignores `Range`/`dl=1`), forwards headers, validates HLS/DASH, rewrites to absolute direct URLs: HLS relative/protocol/query→direct, `data:/blob:/skd:` kept, credentialed/non-http/private→`hls_unsupported`; DASH refs/BaseURLs→direct preserving `$…$`/query/XML escape, public cross-host ok, invalid→`dash_unsupported`. Errors `not_manifest`/`not_hls`/`not_dash`/`manifest_too_large`/`upstream_error`; `Cache-Control: private, max-age=10`, no attachment.
- **Subtitle-only (`s:1`)**: GET only ≤2 MiB; sanitize VTT/convert SRT → `text/vtt`, `nosniff`, `private, max-age=3600`; errors `too_large`/`not_subtitles`/`upstream_error`; never media/cache/tail; path proxy rejects.

## Admin panel

`/admin` + admin token; API `Authorization: Bearer <ADMIN_TOKEN>`. Login `POST /api/admin/auth` stores token in `sessionStorage`; failed attempts share IP backoff/hard block (`429 too_many_requests` + `Retry-After`) across auth/bearer routes. Route owns `AbortController`, aborts on disposal, ignores late/aborted completions (incl 401 sign-out).

- **Overview**: counts/open reports/watchlist/progress/ffprobe/TMDB status/last sync, **Memory used/available**/Node RSS (`memory.js`); effective = cgroup cap below host RAM else `/proc/meminfo` (`MemAvailable`); System panel shows memory/timestamp ("No cgroup cap — host RAM applies").
- **Providers**: list/add/edit/enable/disable/delete/**Test**; name-derived id collision `409 conflict` (send existing id to edit); language badges; built-in fields locked, only priority/enabled sent. **Test template** validates draft, samples movie 550 / series 1399 S1E1: direct `checkStream()`; embed bypasses cache, `OK` only 2xx + framing allowed + no WAF/captcha, else `FAILED` reason + in-frame/new-tab guidance.
- **Reports/Catalog**: open/resolved filters, resolve, title link; list/search, TMDB search/import, manual sync all scopes.

## API summary

Public `/api` (per-IP 60s limits; errors `{error:{code,message}}`; JSON ≤128 KB → `413 too_large`, malformed → `400 bad_json`):

| Method & path | Description |
|---|---|
| `GET /health`, `/config` | Status; site name/TMDB flag |
| `GET /providers` | Enabled `{id,name,kind,priority,language,subtitleLanguages}` |
| `GET /art/:kind/:file` | SVG poster/backdrop |
| `GET\|HEAD /proxy?t=&dl=1`, `/proxy/p/:token/*splat` | Signed stream/DASH path proxy (`dl=1` attachment, no cache) |
| `GET /home` | Billboard/rows; stale TMDB refresh; 120/min |
| `GET /genres?type=movie\|series\|anime` | Genre counts; syncs section; 120/min |
| `GET /titles?type=&genre=&sort=&q=&page=&perPage=` | Browse (`popular\|rating\|newest\|release\|title`); `anime` filter; 120/min |
| `GET /search?q=` | Local + TMDB deduped; 120/min |
| `GET /titles/:slug` | Detail cast/seasons/episodes/progress/watchlist/similar; 120/min |
| `GET /titles/:slug/season/:season` | Lazy season episodes (0–500); 120/min |
| `GET /titles/:slug/sources?season=&episode=&embedProbe=1` | Sources+skipped; season 0–500, ep 1–10000; `embedProbe` cached WAF/framing; 120/min, probe 30/min |
| `POST /watchlist/:id`, `GET /list`, `POST /progress`, `DELETE /progress/:id` | Cookie watchlist/continue/progress; 120/min (progress 300/min) |
| `POST /reports` | Report title/episode/provider; 30/min |
| `POST /stremio/resolve` | `{type,imdbId?,tmdbId?,genericId?}` → `{slug,title}`; TMDB import; 60/min |
| `POST /stremio/proxy` | 1–20 Stremio items → ordered results; signs direct/resolves pages; 120/min |

Admin (`/api/admin`, bearer): `POST /auth`, `GET /overview`, `GET|POST /providers`, `DELETE /providers/:id`, `POST /providers[/:id]/test`, `GET /reports?resolved=0|1`, `POST /reports/:id/resolve`, `POST /sync`, `GET /tmdb/search?q=`, `POST /import`.

## Front-end routes

`/` home · `/movies` · `/series` · `/anime` · `/search?q=` · `/title/:slug` · `/watch/:slug?season=&episode=` · `/list` · `/admin`

Vanilla ES-module SPA (`public/js/{app,api,ui,views,player,admin,prefs,settings,stremio,swr-cache}.js`); serves readable `public/`, inlines `css/app.css` (`scripts/shell-css.mjs`). `npm run build` (esbuild minify per file/no bundle) writes `dist/public/`; server prefers `dist/` (`PUBLIC_DIR` override); Docker ships `dist/`. Vendor `/vendor/{hls,dashjs}.min.js`. CSP: script `'self'` (no unsafe-eval), worker `blob:`, style `'unsafe-inline'`, img `'self' data: https:`, media `'self' blob: https:`, connect `'self' https:`, frame `https:`, font `'self'`, object/base `'none'`, form `'self'`, `frame-ancestors 'self'`; nosniff, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: SAMEORIGIN`.

## Tests

`npm test` = Node `node:test`; `tests/helpers.mjs` spawns real server (free port, temp `DATA_DIR`, TMDB disabled, fixed admin token); proxy/WAF stub `fetch`/DNS or local servers. 18 suites: `lazy-catalog`, `build-assets`, `proxy`, `util`, `api`, `stremio-media`, `admin`, `providers`, `streamcheck`, `player`, `views`, `ui`, `client-api`, `prefs`, `stremio`, `swr-cache`, `memory`, `waf`. Playwright smokes (`scripts/smoke/`, not `npm test`; env `PLAYWRIGHT_MODULE`, `CHROMIUM_PATH`, `SMOKE_SCREENSHOT_DIR`): `stremio-aio.mjs`, `stremio-mal-click.mjs`.

## Docker

```bash
docker compose up -d --build
```

`node:22-bookworm-slim` + `ffmpeg`/`ffprobe`; non-root `node`; `/data` volume `reelraid-data`; port 8080; healthcheck `/api/health`; compose reads `.env` if present (v2.24+), else defaults. Token `docker compose exec reelraid cat /data/admin-token.txt` or `ADMIN_TOKEN`; `.dockerignore` excludes `.env`/`data/`.

## Project layout

```
server/   index.js app.js config.js db.js catalog.js tmdb.js providers.js streamcheck.js waf.js proxy.js stremio-media.js memory.js auth.js art.js dash.js routes/{api,admin}.js
public/   index.html favicon.svg css/app.css js/{app,api,ui,views,player,admin,prefs,settings,stremio,swr-cache}.js vendor/{hls,dashjs}.min.js
scripts/  seed.js build-assets.mjs shell-css.mjs smoke/
tests/    helpers.mjs *.test.mjs
```

## Notes

- Streams verified at listing, not playback; URLs can die/geo-block—report to admins.
- Watchlist/progress per browser cookie; prefs per-origin `localStorage`; clearing site data resets; no accounts/sync. Prefs reorder sources; admin declares provider language/subtitles.
- Auto-switch covers direct `<video>` only; cross-origin embeds cannot report playback errors.
- Embeds run third-party scripts; probes cover only HTML WAF/framing headers (advisory; not playback/captcha). Solve in-frame if allowed or **Open in new tab** then return (auto reload). Ads may appear; disable bad seeded rows in Admin (marker keeps disabled); update/disable dead domains.
- MediaSession direct `<video>` only; movie title+year, series `S2 E5: Episode Name`/show title with prev/next only adjacent; TMDB artwork, not generated SVG.
- Proxy caches are process-memory only (restart clears, not shared, `PROXY_CACHE_MB` + ≤16×512 KiB tails). No direct-stream scraping/extractor/VixSrc API; tested 2026-12-28 yielded none (`known-issues.md`).
