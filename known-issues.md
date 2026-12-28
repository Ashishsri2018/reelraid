# Known issues

Caveats around the seeded free embed providers and the hosting setup. Each was observed while building and testing Reelraid; none are fixed in code because they come from third-party sites or the free hosting tier.

## Embed providers — general behavior

- **Embed providers cannot be fully checked server-side.** The server can now fetch the embed page HTML and detect WAF/captcha pages and framing headers (`X-Frame-Options`, CSP `frame-ancestors`) — see WAF and captcha support below — but that probe is advisory. Their pages run third-party scripts inside an iframe; `/api/titles/:slug/sources` can only verify that the URL template filled and report what the probe saw. It cannot prove the player will stream, and a real browser can succeed where the server probe was blocked or timed out. A provider can be listed and still fail in the browser.
- **Embeds need a TMDB id.** Demo titles have no TMDB/IMDb id, so all seeded embed providers are skipped for them with `needs a TMDB id`. Demo titles only show their direct Open Library streams. Titles imported/browsed through TMDB get the 17 embed sources.
- **Free embed domains move and die often.** If a provider stops playing, update its template in Admin → Providers or disable the row. Seeding runs once per database per batch (meta markers `default_embed_providers_v1` for the original 12, `default_embed_providers_v2` for the three captcha-gated providers and `default_embed_providers_v3` for VidPrime and AnyEmbed), so disabled, edited, or deleted rows stay that way across restarts.
- **Some players require a click before video starts.** The iframe can load cleanly and still show only a play button or a server-selection screen; autoplay is not guaranteed.
- **Headless testing understates real playback.** A normal desktop browser user-agent was required for some players (e.g. VidFast returned a 403 `X-Frame-Options: SAMEORIGIN` page to Chrome's `HeadlessChrome` user-agent but loaded normally with a standard browser UA). Real browsers may also get different ads or geo-blocks.

## Viewer preferences, failover and controls

- **Auto-switch cannot see inside cross-origin embeds.** The player's error overlay, automatic failover, "Try next source" and "Try again" apply to direct MP4/HLS sources played in the `<video>` element. An embed iframe that loads but shows an ad wall, a broken player or a "not found" page never fires a `<video>` error, so the viewer has to pick another provider from the watch-page dropdown. Favorite providers still sort to the top and load first.
- **Seeded embed providers carry no language or subtitle tags.** `language` and `subtitleLanguages` are admin-declared metadata, not probed from streams. All 17 seeded embeds default to `''` / `[]`; until an admin tags them in Admin → Providers, a language or subtitle preference has nothing to match on embeds, so the server order is kept and the watch page shows fallback notes ("No English stream is offered — playing what the server has.", etc.). The built-in Open Library provider is fixed at `language: 'en'` and no subtitle tags.
- **Resolution list vs source quality values.** The settings dialog offers Auto, 1080p, 720p, 480p and 360p. Demo Open Library sources are labeled 872p and 240p, so choosing 720p/480p/360p on a demo title shows "No … source is offered — playing the best available." A saved custom value such as `240p` (valid in storage, shown in the settings dialog as "240p (custom)") matches the 240p demo stream. Matching is an exact string compare against the source's quality label.
- **In-player subtitle selection covers tracks the browser/hls.js exposes.** The player's Captions menu lists Off plus HLS subtitle tracks when hls.js is active, or native `<track>` text tracks (`subtitles`/`captions`) when the browser plays HLS natively. The Settings `subtitleLanguage` preference seeds the initial track (`off` disables selectable tracks; a language code picks the first matching track at `MANIFEST_PARSED` or on native `addtrack`). A manual in-player subtitle choice survives source changes within the same player but is not saved to `rr_prefs_v1` and is lost on reload/navigation. Embedded players use their own subtitle controls. The demo direct MP4s expose no subtitle tracks, so the menu shows `No subtitle tracks in this stream`.
- **Quality menu only switches what the stream/source list exposes.** For hls.js, it sets `hls.currentLevel` (Auto or a level sorted by height); browsers using native HLS on Safari/iOS do not expose hls.js levels, so the menu shows Auto plus alternative direct-source qualities instead (if any). Direct-source qualities are grouped by the source's declared `quality` label; streams labeled Auto/unlabeled appear as separate entries capped at 12. Switching source restarts playback at the resume position.
- **Preferences are per browser.** `rr_prefs_v1` lives in `localStorage`; it is not tied to the `rr_cid` cookie, does not sync across devices, and is lost when site data is cleared. Watch-page star toggles and favorite ordering depend only on the provider id, not on the title.
- **Embed favorites mark all sources from that provider.** Favoriting Open Library stars both demo rows (872p and 240p), with resolution/language preferences breaking the tie. The same applies to any provider with multiple sources.
- **Admin memory reflects the host or cgroup, whichever is tighter.** On Render the container may see host RAM when no finite cgroup limit is exposed ("No cgroup cap — host RAM applies"); the cards show the effective scope in their hint. Memory is sampled live on each overview request, not graphed over time.
- **Paused controls stay up by design.** The player only enters the idle (hidden-controls) state after 4 s of active playback; paused and failed players keep controls visible so "Play" is always one click away.

## Player controls, reload restore and tab switching

- **Single click on the video never pauses.** Play/pause is only on the play/pause button, big-play overlay, Space/K, and OS MediaSession controls; double-click still toggles fullscreen. This is deliberate so a click on the picture cannot interrupt playback, but users expecting click-to-pause will need the button or keyboard.
- **Subtitle and quality menus are player-session state.** A manual subtitle choice applies across source changes inside the same player instance but is not persisted to preferences and resets when the player is rebuilt (episode change, reload, navigation). The quality menu can only choose HLS levels hls.js exposes; native Safari/iOS HLS playback and direct MP4/WebM/MKV files have no selectable quality levels, so only alternative source qualities appear (or `No alternative qualities available`).
- **Browser reload restore is per-tab and reload-only.** The active source is stored in `sessionStorage` under `rr_watch_source_v1:<titleId>:<season>:<episode>` (movies: `:movie`) as `{ id, resolvedFrom? }`. It is read only when the navigation type is `reload`; a fresh tab, pasted URL, title-page click or other non-reload navigation ignores it and starts from the normal ranked first source. Because it is `sessionStorage`, it does not sync to other tabs and disappears when the tab closes. With addons enabled, if the saved source is a Stremio link its addon must answer again after reload; a local fallback may play briefly until it settles, then switches over. If the addon times out/is disabled or the link disappears, the pending restore is dropped after all addons settle and the fallback stays. Manual source picks clear a pending restore.
- **Try again retries the current source, not the first.** The failure overlay's **Try again** reloads the current source and keeps its resume point. If a source is permanently broken, use **Try next source** or pick another entry from the source menu.
- **Hidden tabs rely on browser visibility events.** The player skips the stall watchdog and HLS error counting while `document.visibilityState === 'hidden'`, resets them on return, and attempts `video.play()` when a previously playing video was paused by the browser during the tab switch and was not explicitly paused by the viewer. The latter depends on the browser actually pausing the video on hide and on autoplay permission on return; if the browser leaves the video playing, it simply continues. Background tab throttling varies by browser. Explicit pauses (button, Space/K, MediaSession pause/stop) stay paused on return.
- **Rapid retries can still hit hard upstream blocks.** Addon fetches retry only thrown network/CORS failures; an upstream that responds with HTTP 4xx/5xx or bad JSON fails immediately and shows the error state so the viewer can retry manually or toggle the addon.

## OS media controls (MediaSession)

- Only direct `<video>` sources use the Media Session API. Embed iframes are cross-origin and manage their own controls; switching to an embed sets `playbackState` to `none`.
- Metadata: movies use the title and year; series use `S2 E5: Episode Name` as title, the show title as artist, and `Reelraid` as album. Artwork uses TMDB backdrop/poster URLs and is skipped for generated SVG art (e.g. demo titles).
- Action handlers: `play`, `pause`, `stop`, `seekbackward`/`seekforward` (10 s default), `seekto`, and `previoustrack`/`nexttrack` only when an adjacent episode exists. `nexttrack` on the last episode and previous/next on movies are unregistered.
- `setPositionState` updates at most once per second and on play/pause/seek/rate change. Support for each action and lock-screen behavior varies by browser and OS; automated checks only verify metadata and playback state hooks, not real hardware media keys.
- Episode changes navigate to the watch route and rebuild the player; playback position resets or resumes per the saved progress rules.

## Proxy byte cache

- The cache is in-memory per server process: restarting or sleeping the server clears it, and it is not shared between instances.
- `PROXY_CACHE_MB` (default 32) caps the byte total of cached complete responses only. MP4 tail windows are capped separately at 16 entries × 512 KiB (8 MiB max), so worst-case footprint is roughly the configured budget plus 8 MiB. Set `PROXY_CACHE_MB=0` to disable both.
- Only complete `200` responses with a `Content-Length` of 1 byte–2 MiB and no `Range` header are cached (HLS segments, init parts, keys, small files). Entries expire after 10 minutes and are evicted least-recently-used; at most 2048 entries. Range requests, `206` responses, chunked bodies and manifests are never stored.
- Tail prefetch runs only for video responses larger than 512 KiB whose total size is known (first non-range GET or `Range: bytes=0-`), one background `Range: bytes=<total-512KiB>-` request per URL/header cache key. If upstream ignores `Range` (200 instead of 206), sends a mismatched `Content-Range`/length, or errors, the prefetch stops and retries are suppressed for 5 minutes. The tail cache keeps 16 windows for 10 minutes.
- Tail range hits require an open-ended request (`Range: bytes=N-`) whose start falls inside the cached window; bounded ranges (`bytes=0-1023`) and ranges starting before the window go upstream unchanged. A tail cache hit returns `206` with the correct `Content-Range`; the prefetch itself counts toward outbound egress.

## WAF and captcha support

- **The watch page cannot see inside a cross-origin iframe.** Browser same-origin rules stop Reelraid from reading the provider's DOM, so it cannot detect a captcha or "Verify you are human" widget *after* the iframe has loaded. WAF help is built from two things: the server's advisory probe of the embed URL and the viewer pressing **Captcha?** when the frame looks blank, stuck or shows a check.
- **Captcha solving depends on the provider's framing policy.**
  - If the provider allows framing, the viewer can solve the captcha directly inside the player iframe. Reelraid shows a dismissible banner (`<Provider> may ask for a <WAF>`) with **Open in new tab** and **Reload**; the frame still loads behind it.
  - If the provider sends `X-Frame-Options` or CSP `frame-ancestors` (for example `vidrift` currently returns `X-Frame-Options: SAMEORIGIN` with a Cloudflare check), the browser refuses to render the page inside the iframe at all. The check cannot be solved in-frame; the viewer must open the provider in a new tab, solve it there, then return. Reelraid shows an overlay with **Open in new tab**, **Load frame anyway** and **Try next source**.
  - **Open in new tab** starts a return watch (`visibilitychange` / `focus`). Coming back after ~900 ms auto-reloads the embed once and shows a "Welcome back — reloading …" toast. Reloading does not bypass a server-side `X-Frame-Options`; if the header still blocks framing, the frame stays blank and the viewer needs to watch in the new tab or pick another source.
- **Probe results can go stale or differ from the real browser.** The probe uses a desktop Chrome user-agent, a 64 KB body slice and a 5 s timeout (`EMBED_PROBE_TIMEOUT_MS`), and results are cached for 30 min (`EMBED_CHECK_TTL_MINUTES`). Some providers return different pages to datacenter IPs, bots, or certain regions, or require cookies/JS before they show a captcha. A probe status is a hint, never a gate: no source is removed because of it, and the **Captcha?** button works on every embed regardless of probe status.
- **`http_error` probes can be misleading.** Some embed hosts answer the plain HTTP probe with 403/404 (e.g. `videm`/`vidbolt` seen during testing) while still rendering inside a browser iframe that carries cookies and a Referer. The badge shows the HTTP status and the player still tries the frame.
- **Direct-stream WAF blocks are reported, not retried.** When `checkStream()` sees a WAF/captcha page or block response for a direct MP4/HLS URL, the source is skipped with that reason (e.g. `Upstream blocked by Cloudflare check (HTTP 403)`) instead of the generic "web page" message. The admin **Test** button shows the same reason.
- **Admin Test marks challenged embeds FAILED.** Embed provider tests bypass the probe cache. Only a 2xx page with no frame-blocking header and no WAF/captcha signal counts as `OK`; a challenge, WAF block, `X-Frame-Options` block, HTTP error or timeout is reported as `FAILED` with the detected label, status and header. The provider is still saved normally — Test is advice for the admin.

## Per-provider caveats

| id | caveat |
|---|---|
| `vidfast` | Played movie and series HLS in testing; rejected Chrome's headless user-agent with a 403 `X-Frame-Options` response. |
| `vidnest` | Played movie and series HLS; emits console errors about a sub-frame and a 403 resource, video still loaded. |
| `vidrift` | Played movie and series via MP4/HLS. |
| `vidcine` | Played movie and series HLS. |
| `cinezo` | Played movie and series HLS; some side fetches returned 403. |
| `vidcore` | Loaded streams, but pulls an extra ad frame (`1xbet-official.wiki`) alongside the player iframe. |
| `vidy` | Loaded 1080p HLS; redirects `vidy.st` to `www.vidy.st`. |
| `videm` | Autoplayed movie and series HLS; `videm.cc` redirects to `videm.buzz` inside the frame, and direct requests to `videm.buzz` returned 403. |
| `vidbolt` | Needed a click in testing; after the click the player loaded HLS from `api.vidbolt.cymru`. |
| `vidsrc` | Current primary domain `vidsrc.sh` (mirrors: `vsembed.ru`, `vsembed.su`, `vidsrc2.ru`, `vidsrc.ir`, `vidsrc.to`). Player loads inside a nested iframe (`stellarconductornexus.com`) and shows ads/tracker frames (`t.dtscout.com`, `crwdcntrl.net`). No `<video>` in headless without interaction; real playback needs a click and may hit ads/popunders. |
| `vidlink` | Player loads; some sources are H.265/HEVC and may not play in every browser. Failed cross-origin stream fetches (428) observed during testing. |
| `2embed` | Only `www.2embed.cc` worked (`2embed.cc` apex returned 403). Series URL uses `embedtv/{tmdb}&s={season}&e={episode}`. Player shell loads but the video iframe is `about:blank` until a play click; expect ads. |
| `autoembed` | Free API, no key. URL forms are `movie/tmdb/{tmdb}` and `tv/tmdb/{tmdb}-{season}-{episode}` (`autoembed.co` redirects to `autoembed.me`). The server probe returns `ok` (200, `frame-ancestors *`) because the captcha is loaded by the outer page's nested player iframe (`player.autoembed.me` → `stellarconductornexus.com/embed_player_va/...`), not the URL itself. In a browser the frame shows an interactive "Rotate the circle to match the background" slider captcha (`cst-captcha.js`) that must be solved before video plays; the page also loads ad/tracker frames (`t.dtscout.com`, `crwdcntrl.net`, Histats). In-frame solving is supported; the probe cannot see the captcha, so the watch page shows no WAF banner for it. |
| `vixsrc` | Cloudflare Turnstile "Verify you are human" checkbox. The server probe returns `challenge` (403, `cf-mitigated: challenge`) with no framing headers, so the challenge page renders in-frame and the watch page shows the dismissible banner (not the frame-blocked overlay). Solve in-frame or via **Open in new tab**; automated Playwright clicks did not pass Turnstile in testing, so real-browser playback after verification was not confirmed here. |
| `multiembed` | Server probe returns `frame_blocked` (403, Cloudflare challenge, `X-Frame-Options: SAMEORIGIN`). The browser cannot render the Cloudflare check inside Reelraid's iframe, so the watch page shows the frame-blocked overlay with **Open in new tab**. The URL uses `?video_id={tmdb}&tmdb=1` (series adds `&s={season}&e={episode}`); normal loads redirect to `streamingnow.mov`. |
| `vidprime` | Free embed, no key; where `vidsrc.pm` redirects. Played movie HLS (550 → 2:19:08, 693134 → 2:45:55) and series HLS (94605 S1E1 42:53, 94605 S2E3 40:06, 66732 S1E1 48:48) in headless Chrome on 2026-12-28 with no captcha and framing allowed. Game of Thrones 1399 S2E5 and S1E1 returned 502 from `https://vidprime.top/api/vidora/v1/tv/1399/...?source=vjej` in testing; another source for the title may still load. |
| `anyembed` | Free embed, no key; where `player.smashystream.com` redirects. Autoplayed movie HLS (550 → 2:15:06) and series HLS (1399 S2E5 → 54:09) through `api.anyembed.xyz/api/proxy?url=...` in headless Chrome on 2026-12-28; no captcha, framing allowed; shows an in-frame "Tap to continue" ad overlay and a source list. |

## "Ads-only" and other rejected providers

"Ads-only" in testing notes means a provider loaded a player shell or ad frames but never produced a playable video. Specifically:

- `bingeapi.st` — hijacked the iframe and redirected the whole frame to `google.com`; no video element ever appeared.
- `zoryva.me` — fetched an HLS playlist URL but segments 403'd; Google Ads frames loaded instead of video.
- `vidly.pro` — a `<video>` element existed but stayed at `src=""` with zero media; stream fetches repeatedly failed/403'd.
- `vidsrc.sh`, `2embed.cc` — listed in the seeded set with caveats above: player shell loads and shows ads, video only after interaction.

These were dropped from the seeded set because they failed to produce a playable stream in testing:

- `vidfast.pro`, `vidsrc.cc` — Cloudflare 403 / block 1020 (not a captcha the viewer can solve; `vidsrc.cc` shows "Sorry, you have been blocked" in a browser).
- `vidrock.ru`, `vidsrcme.ru` — timeout / redirect to ad page.
- `superembed.stream` — blocked framing via `X-Frame-Options` / `frame-ancestors` and 404 on the embed path.
- `vidsrc.to` — 200 but empty shell (no title, no player).
- `embed.su`, `111movies.com` — TLS/DNS errors.
- `rivestream.org`, `moviesapi.club` — NXDOMAIN.
- `player.videasy.net` — DNS error; redirects to `videasy.to`, loaded no video.
- `embedwave.cc` — broken cipher module (`Cipher module could not be loaded`), 403/404 resources.
- `vidzen.fun` — 403 plus `X-Frame-Options: SAMEORIGIN`.
- `www.nontongo.win` — 403 plus `X-Frame-Options: SAMEORIGIN`.
- `player.anthra.to` — no video; 404/API failures.
- `vidapi.xyz` — 403, no player.
- `vidgold.net`, `play4u.org`, `1embed.cc` — no video.
- `viduki.net`, `videm.buzz` homepage — 404/403.
- `vidly.pro` — player loaded, stream fetch never succeeded.

## Direct-stream extraction (not shipped)

Direct-stream scraping was evaluated on 2026-12-28 to see whether third-party providers could be upgraded from iframe embeds to proxied HLS/MP4 sources. Nothing usable came back, so no scraping path is shipped:

- **VixSrc embed API** — requests returned `403` behind Cloudflare from this environment.
- **TMDB-Embed-API provider harness** — ran but only emitted placeholder/bogus `vidlink` URLs, not playable streams.
- **`@movie-web/providers@2.4.13`** (`targets.NATIVE`, movie 550) — zero usable streams: `8stream` "No providers available"; `ee3`, `soapertv`, `2embed`, `primewire`, `hindiscraper` fetch failed; `streambox` decrypt failed; `whvxMirrors` 0 streams / 2 embeds; `m4ufree`, `catflix`, `mp4hydra`, `nites` "No watchable item found".

Third-party providers therefore remain iframe embeds; a direct-source path would need a reliably working extractor before it is worth wiring into `resolveSources`.

## X-Frame-Options (XFO) and framing blocks

`X-Frame-Options` is the HTTP response header a site sends to stop its pages being embedded in an `<iframe>` on another origin. `X-Frame-Options: SAMEORIGIN` (or CSP `frame-ancestors`) makes the browser refuse the frame and show `Refused to display ... in a frame` instead of the page. This is set by the third-party site, not by Reelraid; Reelraid's CSP allows `frame-src https:` and cannot override a provider's XFO.

Providers blocked or partially blocked by framing headers during testing:

- `multiembed.mov` — `X-Frame-Options: SAMEORIGIN` (seeded as `multiembed`; viewer solves Cloudflare Turnstile in a new tab and Reelraid shows the frame-blocked overlay).
- `embed.vidrift.net` — `X-Frame-Options: SAMEORIGIN` with a Cloudflare check (already seeded as `vidrift`).
- `superembed.stream` — framing blocked (XFO/CSP `frame-ancestors`).
- `vidzen.fun`, `www.nontongo.win` — `X-Frame-Options: SAMEORIGIN`.
- `autoembed.me` — the outer embed page allows framing (`CSP frame-ancestors *`, no XFO); only its nested player/captcha chain (`player.autoembed.me` → `stellarconductornexus.com/embed_player_va/...`) shows the slider captcha, which renders inside the frame.
- `vixsrc.to` — Cloudflare Turnstile challenge with no XFO, so the checkbox renders in-frame; solve there or in a new tab (the embed API can also require `Referer: https://vixsrc.to/`, which the browser sends automatically when the iframe loads from vixsrc.to).
- `videm.buzz` direct — 403 with `SAMEORIGIN`; `videm.cc` worked inside an iframe.
- `vidfast.vc` — returns `X-Frame-Options: SAMEORIGIN` with a 403 when the request carries Chrome's headless user-agent; normal browser UA gets 200 and plays.

Reelraid's own responses send `X-Frame-Options: SAMEORIGIN` and CSP `frame-ancestors 'self'`, which stops other sites framing Reelraid. That does not affect outbound embeds.

## Stremio addons (browser-side)

- **Off by default, twice.** `stremioEnabled` is `false` until the viewer turns on the master switch in Settings, and every configured addon starts/stays `enabled: false` until its own switch is turned on. Nothing about a stored addon is fetched while either switch is off. The default home stays visible and the page explains why no Stremio rows appear (`Stremio addons are off…` / `No Stremio addons are enabled…` / `Enabled Stremio addons have no home catalogs.`).
- **The addon must allow browser CORS.** Manifests, catalogs and streams are fetched by the viewer's browser with plain `GET` (`credentials: 'omit'`, no custom headers), so an addon that does not send `Access-Control-Allow-Origin` will fail with a network/CORS error in the status list. The server never proxies or fetches addon URLs.
- **HTTPS-only playable links and known pages.** The browser-playable filter lists HTTPS `.m3u8` / manifest-like HLS URLs, `.mp4`, `.m4v`, `.webm` and `.mkv` files, plus known pages: PenguPlay `pengu.uk/play/…`, PixelDrain `pixeldrain.dev|com/api/file/…`, HubCloud `hubcloud.<tld>/drive|file/…` (not `/drive/admin`) and HubDrive `hubdrive.<tld>/file/…`. `.mpd`, unknown extensions/pages (anything outside those patterns, e.g. Google Drive folder links or arbitrary redirectors), HTTP links (outside localhost tests), `infoHash`-only torrents, `externalUrl`-only links and `ytId`-only links are dropped before preparation. `behaviorHints.proxyHeaders.request` is sanitized to `Referer`/`User-Agent`/`Origin`/`Accept-Language` and used by proxy fetches.
- **Link preparation is server-side and best-effort.** Direct media links are signed with no network check; known pages are probed by `POST /api/stremio/proxy` (9 s per item, 4 concurrent, 60 s cache, up to 4 candidates and 2 hub hops) and then played through the signed same-origin `/api/proxy` URL, including browser HLS manifests rewritten with the `x` cross-host capability. Links that fail resolution (dead host, 403, quota, expired token, login-gated page, unrecognised HTML) are dropped and not counted in the addon's playable total.
- **Provider caveats seen in live probes (2026-12-28):** HdHub R2 links returned `403 ExpiredRequest`; Google `video-downloads.googleusercontent.com` links were dead; HubDrive pages were JS/login-gated; HubCloud chains reached `workers.dev` links where one returned a quota `403` and others were unverified; MovieBox MP4 H.265 links on `bcdn.hakunaymatata.com` returned 428/429. H.264/AAC MKV plays in Chromium; HEVC MKV does not decode in the current Chromium build (and HEVC browser support varies by platform), so such links will fail over rather than play.
- **Timeout is a deadline; only network failures retry.** `stremioTimeoutSec` (5–180 s, default 60) bounds the addon's fetch and its link preparation together; at the deadline the controller aborts and the addon shows `Timed out` with no menu. A thrown network/CORS-style fetch is retried up to 3 attempts total with 180 ms/420 ms waits and a cache-busting `_rr_retry` query; HTTP errors, malformed/oversized JSON, timeouts and aborts are never retried. Addons that already finished keep their prepared links. A late response after timeout or removal is discarded. Catalogs on home use a fixed 15 s timeout (with the same network-only retry). A slow addon that times out is retried when the viewer reloads or toggles it off/on. The retry masks brief CDN/CORS failures (seen intermittently with Unified Streams) but cannot fix a permanently unreachable or CORS-disallowing addon.
- **Stall and HLS network cutoffs.** A direct source that makes no progress for 20 s while loading/playing/buffering fails with `stream stalled` and auto-switch moves to the next untried source (paused, ended, embed, autoplay-blocked and hidden-tab states are excluded). hls.js non-fatal network errors that never reach `FRAG_LOADED` fail the source after 4 without progress; errors are not counted while the page is hidden, and returning to the tab resets the counter and stall clock. Slow starts under 20 s keep waiting.
- **Home catalogs are limited and take over the home page.** Only catalogs without a required `extra` render on home (up to 4 catalogs per addon, 6 rows total, 20 items per row). Search/genre catalogs that need extras are skipped. When any active addon contributes a catalog row, the Stremio rows replace the default billboard, Continue Watching and catalog rows entirely, in stored addon order; disabled addons contribute nothing. If every selected catalog fails or returns no items, the default home stays hidden and the Stremio note reports the failure — turning off the active catalog addons restores the default home immediately. Active addons with only stream resources do not trigger takeover.
- **Catalog clicks need an IMDb or TMDB id.** A catalog item with only a Stremio/Kitsu/generic id cannot be matched and shows a note (`has no IMDb or TMDB id…`), staying on home. An IMDb/TMDB item resolves to a local title or is imported from TMDB when `TMDB_API_KEY`/`TMDB_READ_TOKEN` is configured; without TMDB, unmatched catalog items return `503 tmdb_unavailable`. Resolved slugs are cached in memory for the SPA session; the id→slug mapping is stored in `meta` under `stremio_imdb:<type>:<imdbId>` / `stremio_tmdb:<type>:<id>`.
- **Watch page keeps addon menus separate.** The main source dropdown lists only local/embed providers; each active Stremio source addon with playable links gets its own menu and favorite star inside its card under Stremio addons. Selecting from any menu or automatic failover updates the active source and synchronizes all menus. An addon with no links (pending/empty/timeout/error) has no menu, but its favorite star remains available and persists in `favoriteProviders` even if the addon is later disabled.
- **Live toggles prune playback.** Disabling an addon or the master switch while watching aborts its pending fetches and link preparation, removes its status card, menu and links, and calls `player.removeSources()`, deduping on `resolvedFrom || url`. If its link was the active source, playback moves to the next untried source (local or another enabled addon) or tears the player down to the no-source panel when nothing remains. Re-enabling fetches again and recreates the player and addon card. This only happens on the page where Settings was saved; other open tabs update on their next watch/home render.
- **No torrents, external links, or pre-play codec checks.** Stremio links are not run through `checkStream()` or `probeEmbed()`, so a prepared link can still fail to decode or 403 on playback and then follows normal direct-source failover (including the 20 s stall watchdog and HLS segment-error cutoff). `behaviorHints.notWebReady` is ignored. Stremio addons are per-browser `localStorage` state like all other prefs; there is no server-side addon list or account sync.
- **CSP is wider for Stremio.** The app now allows `connect-src 'self' https:`, `media-src 'self' blob: https:` and `img-src 'self' data: https:` so browser-side manifests/streams and catalog artwork work. Scripts and frames remain tight (`script-src 'self'` without `unsafe-eval`, `frame-src https:`), and `frame-ancestors 'self'` is unchanged.

## Client-side scraper plugins + media-proxy egress (feasibility, not shipped)

- **Browser plugins only work for CORS-open providers (POC 2026-12-28, `feasibility-client-scraper-plugins.md`).** Headless Chrome on the live origin proved page JS cannot spoof `Origin`/`Referer`/`User-Agent`/`Cookie` (browser substitutes its own; cookies are dropped), and VidRock/Vidy/Cinejoy/Vidlink APIs send no `Access-Control-Allow-Origin`, so their real `getStreams()` returned 0 in-browser. Internet Archive (Brellor) ran end-to-end unmodified (9 streams for TMDB 10331); Wikimedia (Jyniq) fails as coded but works with `origin=*` added to its API calls. A bundled-plugin runtime is feasible only for this CORS-open tier.
- **Direct playback (no `/api/proxy`) measured at 0 Reelraid bytes for archive.org MP4, unified-streaming HLS, and Wikimedia WebM** (CDP wire bytes: direct 0 vs proxied 4.31–4.60 MB for the same seek+play recipe). Not shipped yet: the recommended design is direct-first with same-source proxied fallback, starting with empty-header sources. Caveats: one huge archive.org serve file stalled on seek direct (>15 s, readyState 1), and fixed-window HLS byte comparisons understate proxied throughput.

## Hosting

- **Render free tier is ephemeral.** The disk is wiped on every restart/sleep, so the database re-seeds from scratch (17 embed providers + 10 demo titles) on each cold boot. Any admin-added providers, imported titles, watchlist/progress, and reports are lost on restart.
- **Render free tier sleeps after ~15 minutes idle**, with roughly a minute wake time on the next request.
- **5 GB/month egress** on the free tier; proxied direct-video streaming and HLS segments count against it.
- **Cold-boot catalog is demo-only until TMDB is triggered.** After a restart `/api/home` starts with 10 demo titles; TMDB rows populate lazily once home/search is hit or the sync runs.
