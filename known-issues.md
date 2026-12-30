# Known issues

Third-party embed/player/proxy/Stremio/hosting caveats. Shorthand: m-only=manifest-only; FP=full proxy.

## Embed providers — general behavior

- Probes advisory (WAF/captcha/XFO/frame-ancestors); /api/titles/:slug/sources template+probe; may fail, probe≠playback.
- {tmdb}: 23 seeded need TMDB; non-TMDB skip (needs a TMDB id); admin {id}/{title}/{type}/{imdb} no TMDB; missing=template value missing; no demo.
- Admin domains edit/disable; default_embed_providers_v1 (12), v2 (3 captcha), v3 (vidprime, anyembed), v4 (cinesrc, mappletv, anthra, atlantic; captcha: vidgold, 1embed) once/DB; edits/deletes persist.
- Autoplay/click vary; ads/geo vary.

## Title pages

- Cast TMDB only; no TMDB→none; startup adds cast_members+clears detail_synced_at once (TMDB refetch next); unreachable hidden.
- Long seasons >10 eps: first 10+inner .ep-list scroll; ≤10 none; tabindex/role/label; overscroll chaining (no contain).

## Viewer preferences, failover and controls

- Auto-failover/overlay/Try next/again direct <video> only; embeds manual. Favorites first; star all provider sources; res/lang tiebreak.
- Seeded embeds untagged (23 ''/[]; admin language/subtitleLanguages, unprobed); prefs miss until Admin→Providers tags; ! badge.
- Menus right-aligned ≤460px multiline; season truncated; clampMenuLeft; scroll min(420px,68vh).
- Res Auto/1080/720/480/360 exact; embed Auto→notice; hls currentLevel Auto/height; Safari/iOS→Auto+alt direct labels; Auto/unlabeled cap 12; resume on switch.
- Subs Off+HLS (hls.js/native <track>)+signed WebVTT; subtitleLanguage init off/manifest/native addtrack, sidecar>manifest, Off clears; manual same-player only; embeds own/none.
- Prefs rr_prefs_v1 localStorage (not rr_cid), no sync, clear loses; provider id only; failed write→memory fallback.
- Admin memory host/cgroup tighter; Render RAM uncapped; paused/failed controls stay; idle hide 4 s.

## Player controls, reload restore and tab switching

- Single click never pauses; dblclick fullscreen.
- Sub resets rebuild/ep/reload/nav (not persisted).
- Reload restore: sessionStorage rr_watch_source_v1:<titleId>:<season>:<episode> (:movie); reload-nav+watch-origin once; fresh/pasted/click ignored; no cross-tab; Stremio waits addon; pending survives lazy; timeout/disabled/gone drops (fallback stays); manual clears.
- Try again reloads current src preserving resume; broken→next/menu.
- Hidden: skip watchdog/HLS errors; fatal HLS/DASH→pendingHlsError/pendingDashError; resume only browser-paused non-explicit+autoplay (explicit stays); pauseWhenHidden pauses/stops HLS+resumes (PiP exempt; embeds unaffected; direct only), off=background audio; defer home/Stremio/search/adjacent/probe/boot fetches; no timer.
- Saver: Safari lacks saveData/connection/Battery API→no-op; caps hls.js auto-level only; re-eval ≤30 s/Battery; progress saves 30 s (crash kills; flush pause/hide/close).
- autoStartLoad:false defers HLS segments until play (manifest/levels fetch); stops pause/end/hidden; autoplay-blocked pre-Play stop.
- Lazy hls/dash 15 s timeout; fail→failover; dashjs needs MediaPlayer; listeners/timers cleaned; vendor unreachable repeats.
- Cold ffprobe (-probesize/-analyzeduration capped; loopback proxy SSRF-guards redirects/HLS) spawns ffprobe+upstream; STREAM_CHECK_TTL_HOURS cache, STREAM_CHECK_CONCURRENCY = 6; cold/expired/Admin Test bypass.
- Retry only network/CORS addon fetch; HTTP 4xx/5xx/bad JSON immediate (manual retry/toggle).

## Direct playback consent and transport fallback

- Consent: directUrl→.direct-consent Play direct/Use full proxy (no pre-click request); rr_direct_consent_v1 allow/deny per-tab (new/cleared re-prompt); deny=full signed proxy incl header HLS/DASH; w/o directUrl: header HLS/DASH m-only unless chosen/denied; other header→FP.
- Transport: allow→HLS/DASH directUrl then manifestProxyUrl (Reelraid manifest; variants/keys/init/media direct)→.proxy-prompt (never silent FP); progressive skips m-only. Header HLS/DASH w/o directUrl: manifestProxyUrl server-fetches manifest w/ headers, segments direct; Referer/UA/CORS/hotlink/bad rewrite→prompt. Use full proxy retries once; Cancel/Escape failover; codec-incompatible skips retries.
- m:1 manifest-only: no media; GET always; no byte/tail cache/dl, forwards headers; HLS #EXTM3U/non-video/* or DASH static/VOD/single-Period/unencrypted; errors not_manifest/not_hls/not_dash/manifest_too_large/upstream_error/hls_unsupported/dash_unsupported. /api/proxy/p/<token>/... + resolvePathProxyTarget reject m→403 bad_token; HLS refs data:/blob:/skd: untouched else absolute direct, credentialed/non-http(s)/private-local→hls_unsupported; DASH refs/BaseURLs absolute (credentialed/private/non-http→dash_unsupported); progressive MP4/WebM/MKV/MOV excluded.
- Direct/checkStream: directUrl in <video>/hls.js/dash.js exposes URL+IP; bypasses Range/CORS/header/manifest rewrite; hotlink/Referer/UA/segment blocks→m-only/prompt. checkStream gates listing only (reachable/non-HTML/codecs), not browser compat (CORS/hotlink/IP-cookie/segment-CORS untested); empty headers can pass/fail; no browser probe.
- Fallback same-source: direct→m-only auto toast+reload; FP never auto (keeps resume→.proxy-prompt); Use full proxy adds only its proxyFallback, gesture reload, consent unchanged; FP fail normal failover. Per-source manifestFallback/proxyFallback cleared selectSource/auto-failover/Try next source; Try again/retryAll clears all. No auto-consent/timer; prompts wait viewer, suppress hidden auto-resume/autoplay+focus; manual/retry gesture, auto/restore non-gesture.
- Validation: sources+POST /api/stremio/proxy keep url signed /api/proxy?t=...; directUrl only empty sanitized headers; manifestProxyUrl signed HLS/DASH m:1 (x:1 Stremio) ≠url; enrichStremioSources rechecks directUrl addon rules; manifestPlaybackUrl() strict same-origin signed HLS/DASH; subtitle s:1 never on directUrl; stale/invalid dropped.

## OS media controls (MediaSession)

- MediaSession direct <video> only (embeds own; switch→playbackState none); metadata title/year, S2 E5: Episode Name/show/Reelraid, SVG art skipped; handlers play/pause/stop/seek*/prev/next adjacent; setPositionState ≤1/s+events; OS varies, tests metadata/state only; ep rebuilds, resume per saved progress.
- Continue Watching: GET /api/list latest progress; series latest finished+later unfinished resumes later, else next at 0% via ep list; finales/movies leave row. Watch awaits api.saveProgress(); unload keepalive; home/list/detail/watch wait ≤3 s writes+invalidate home cache; failed save/tab kill/other-tab progress→stale until refresh.

## Shell and asset caching

- Unhashed JS/CSS (/js,/css,/vendor/hls.min.js): no-cache+per-encoding ETag (304 If-None-Match); entry+imports share ?v=20261230-10 (bump per release) so stale lazy modules refresh; favicon/images public max-age=604800; ETag memory size+mtime; gzip/identity differ.
- Inlined CSS: index.html embeds minified app.css <style> every SPA route; shell ~55 KB raw/~12 KB gzip, no-cache, revalidated each nav; no second blocking CSS/duplicate parse; dist/public/css/app.css emitted for resolvePublicDir().
- Docker-only minify: npm run build→scripts/build-assets.mjs (esbuild/CSS inline); dev serves sources+request-time CSS; rebuild dist/public.

## Proxy byte cache

- Memory/process clears restart/sleep; PROXY_CACHE_MB default 32 caps complete responses; MP4 tails 16×512 KiB (max 8 MiB)→worst budget+8 MiB; 0 disables both; not shared. Cache complete 200, Content-Length 1 B-2 MiB, no Range (HLS segments/init/keys/small); 10 min expiry, LRU 2048; Range/206/chunked/manifests never stored.
- Tail prefetch: video >512 KiB+known total (non-range GET/Range: bytes=0-); background Range: bytes=<total-512KiB>-; Range(200)/bad Content-Range/errors→stop; retries suppressed 5 min; 16 windows/10 min; open Range: bytes=N- hits (bounded bytes=0-1023/before-window untouched) get 206 correct Content-Range; counts egress.
- Idle timeout=upstream silence not total: PROXY_STREAM_IDLE_TIMEOUT_MS default 60 s aborts only no bytes while client accepts; backpressure resets→paused tab holds upstream indefinitely; connect bounded PROXY_CONNECT_TIMEOUT_MS.

## WAF and captcha support

- Unreadable iframe: no post-load detect; probe+Captcha?; framing allowed→in-frame solve+dismissible WAF banner (Open new tab/Reload); XFO/frame-ancestors (vidrift SAMEORIGIN+Cloudflare): refuses, solve new tab, overlay Open new tab/Load anyway/Try next; return (visibilitychange/focus) ~900 ms reload once+toast; reload can't bypass XFO.
- Probes: Chrome UA, 64 KB slice, 15 s (EMBED_PROBE_TIMEOUT_MS), 30 min cache (EMBED_CHECK_TTL_MINUTES); stale (DC/bot/region/cookie/JS); hint never gates (no removal; Captcha? all embeds); 5→15 s after vidfast/vidy/vidprime/anyembed.
- Probes ≤4 concurrent post-mount (?embedProbe=1); annotateEmbedSources conc 4; cold/expired→4 conn repeat; Admin Test bypasses cache/direct.
- http_error misleading: videm/vidbolt probe 403/404 but cookies/Referer iframe renders; player still tries frame.
- Direct WAF not retried: checkStream WAF/captcha/block on direct MP4/HLS skips with reason (e.g. Cloudflare check HTTP 403) not page; Admin Test same.
- Admin Test: bypass cache; clean 2xx=OK; challenge/WAF/XFO/HTTP error/timeout=FAILED label/status/header; provider still saved.

## Per-provider caveats

|id|caveat|
|---|---|
|vidfast|vidfast.vc: HLS movie/series; headless UA 403 XFO, normal UA ok.|
|vidnest|HLS movie/series; console sub-frame+403, video loads.|
|vidrift|MP4/HLS movie/series.|
|vidcine|HLS movie/series.|
|cinezo|HLS movie/series; some side fetches 403.|
|vidcore|streams load; extra ad frame 1xbet-official.wiki.|
|vidy|1080p HLS; vidy.st→www.vidy.st.|
|videm|autoplay movie/series HLS; videm.cc→videm.buzz in-frame; direct videm.buzz 403 (SAMEORIGIN).|
|vidbolt|click needed; then HLS api.vidbolt.cymru.|
|vidsrc|vidsrc.sh (mirrors vsembed.ru/.su, vidsrc2.ru, vidsrc.ir, vidsrc.to); nested stellarconductornexus.com; ads/trackers t.dtscout.com, crwdcntrl.net; no <video> headless w/o click; click+ads/popunders.|
|vidlink|loads; some H.265/HEVC won't play all browsers; cross-origin fetches 428.|
|2embed|only www.2embed.cc works (apex 403); series embedtv/{tmdb}&s={season}&e={episode}; shell loads, video iframe blank until click; ads.|
|autoembed|free/no key; movie/tmdb/{tmdb}, tv/tmdb/{tmdb}-{season}-{episode} (autoembed.co→autoembed.me); probe ok 200 frame-ancestors * (cst-captcha.js slider nested iframe, not URL); solve in-frame; ads dtscout/crwdcntrl/Histats; probe misses→no banner.|
|vixsrc|Cloudflare Turnstile; probe challenge 403 cf-mitigated: challenge, no framing headers→banner; solve in-frame/new tab; Playwright failed; real-browser unconfirmed.|
|multiembed|frame_blocked (403 CF challenge, XFO SAMEORIGIN); unreadable→overlay Open new tab; URL ?video_id={tmdb}&tmdb=1 (+&s={season}&e={episode}); redirects streamingnow.mov.|
|vidprime|free/no key, vidsrc.pm redirect; movie/series HLS headless Chrome 2026-12-28, no captcha/framing; 1399 S2E5+S1E1 502 via vidprime.top/api/vidora/v1/tv/1399/...?source=vjej; alt source may load.|
|anyembed|free/no key, player.smashystream.com redirect; autoplay movie/series HLS headless Chrome 2026-12-28, no captcha/framing (550→2:15:06; 1399 S2E5→54:09) via api.anyembed.xyz/api/proxy?url=...; in-frame Tap to continue overlay+source list.|
|cinesrc|free/no key; 1080p movie/series HLS headless Chrome 2026-12-30, no captcha/framing; series `/embed/tv/{tmdb}-{season}-{episode}` (dashed; slashed path 404); ads/trackers.|
|mappletv|free/no key; mapple.rip→mapple.fun; movie/series HLS headless Chrome 2026-12-30, no captcha/framing; keep `%23` encoded in theme; ads/trackers.|
|anthra|free/no key; 720p movie/series HLS headless Chrome 2026-12-30, no captcha, `frame-ancestors *` (old drop outdated).|
|atlantic|free/no key; 720p movie/series HLS headless Chrome 2026-12-30, no captcha/framing; paused until click; UI brand "Vidora".|
|vidgold|free/no key; in-frame Cloudflare Turnstile challenge (`player.vidgold.net/embed/...`); captcha-gated, solve in-frame/new tab.|
|1embed|free/no key; Cloudflare Turnstile, `frame-ancestors *`; use `1embed.lol` (`1embed.cc` NXDOMAIN); captcha-gated.|

## "Ads-only" and other rejected providers

"Ads-only" = shell/ad frames, no video:

- bingeapi.st hijacked iframe→google.com; zoryva.me HLS, segments 403+Google Ads; vidly.pro <video> src="", fetch failed/403; vidsrc.sh/2embed.cc seeded above (shell/ads, video after click).

Dropped after failed video tests:

- vidfast.pro/vidsrc.cc Cloudflare 403/1020 (unsolvable); vidrock.ru/vidsrcme.ru timeout/ad redirect; superembed.stream XFO/frame-ancestors+404; vidsrc.to 200 empty shell; embed.su/111movies.com TLS/DNS; rivestream.org/moviesapi.club NXDOMAIN; player.videasy.net DNS→videasy.to no video; embedwave.cc broken cipher (Cipher module could not be loaded)+403/404; vidzen.fun/www.nontongo.win 403+XFO SAMEORIGIN; vidapi.xyz 403 no player; bare vidgold.net/play4u.org/1embed.cc no video; viduki.net/videm.buzz homepage 404/403.

## Direct-stream extraction (not shipped)

Evaluated 2026-12-28 for proxied HLS/MP4; none usable, no scraping:

- VixSrc embed API 403 Cloudflare; TMDB-Embed-API placeholder/bogus vidlink URLs; @movie-web/providers@2.4.13 (targets.NATIVE, movie 550) 0 usable—8stream No providers available; ee3/soapertv/2embed/primewire/hindiscraper fetch failed; streambox decrypt failed; whvxMirrors 0 streams/2 embeds; m4ufree/catflix/mp4hydra/nites no watchable item. Providers stay iframe; direct needs extractor first.

## X-Frame-Options (XFO) and framing blocks

XFO SAMEORIGIN/CSP frame-ancestors blocks iframe, third-party-set; Reelraid CSP frame-src https: can't override. Blocked: multiembed.mov (Turnstile new tab→overlay), embed.vidrift.net (+Cloudflare), plus rejected XFO domains in the dropped list above. vixsrc.to Turnstile no XFO; API may need Referer https://vixsrc.to/. Reelraid sends XFO SAMEORIGIN+CSP frame-ancestors 'self' (blocks framing Reelraid, not outbound).

## Stremio addons (browser-side)

- Browser-only addons (never server-fetched); master/addons default off (new auto-enable only if master on); no fetch off; GET credentials:omit no headers; addon CORS required; home notes off/none.
- Link filter (HTTPS; localhost test ok): HLS/MPD/MP4/M4V/WebM/MOV/MKV, extensionless+S3 disposition/type, known pages (PenguPlay/PixelDrain/HubCloud except /drive/admin/HubDrive/FshareTV/Cno/*.workers.dev/d/*); unknown/ext-less probed; non-media ext blocklist no probe (opaque kept; server rechecks); path ext>query/known pages>manifest hints (HubCloud manifest unless explicit media), else /manifest→HLS; drop HTTP non-localhost, infoHash/externalUrl/ytId-only; proxyHeaders.request allowlist Referer/UA/Origin/Accept/Accept-Language/Sec-Fetch-{Site,Mode,Dest,User} (not Cookie/Range/Cache-Control).
- Prep: direct media signed no net check; known/unknown/extensionless POST /api/stremio/proxy (9 s/item, 4 conc, 60 s cache, ≤4 candidates, 2 hub hops)→signed /api/proxy; HLS/DASH x cross-host; media-only response/redirect; HTML/unsupported/fail/403/quota/expired/login dropped; manifestProxyUrl (x+m) Reelraid manifest+direct segments, fail→FP prompt; empty sanitized headers→directUrl (browser-validated; pre-direct prompt; HLS/DASH auto m-only→prompt).
- Batches: enrichStremioSources ≤20 items/≤96 KB JSON, STREMIO_ENRICH_CONCURRENCY = 2; many/long→sequential waves; failed drops only its links; caller timeout/abort cancels all.
- Dual prefixes→preferred+ordered streamAltIds; alt only if preferred 0 playable within deadline; live tt 0 vs tmdb 41; failing alt doesn't hide answered-empty preferred; no repeat id.
- Live 2026-12-28: HdHub R2 403 ExpiredRequest; Google video-downloads.googleusercontent.com dead; HubDrive JS/login-gated; HubCloud workers.dev chains (one quota 403, other unverified); MovieBox H.265 428/429; H.264/AAC MKV Chromium OK, HEVC no.
- Timeout: stremioTimeoutSec 5-180 s (default 60) covers fetch+prep; expiry→Timed out no menu; reschedule on change; network/CORS retry max 3 (180/420 ms+_rr_retry); HTTP/bad JSON/timeout/abort no retry; finished keep links; late discarded; home cats 15 s+same retry; timeout retries reload/card/toggle.
- Stall/HLS: direct no progress 20 s→stream stalled; auto-next if untried (paused/ended/embed/autoplay-blocked/hidden excluded); hls.js non-fatal before FRAG_LOADED fail after 4 no-progress; hidden uncounted; return resets.
- Home cats/lazy TMDB: ≤12 cat/addon; catalog.types; skip unsupported extras; real genres+search (placeholder hidden); declared All first/default, else manifest default/first real genre (never synthetic All); required zero-option hidden genre=All; ≤24 rows addon-major (20/row,6 conc); Load more collapsed, > multiline in-place append (hasMore/full); extras /catalog/<type>/<id>/genre=<v>&skip=<n>.json cached/key, never bare if required; /configure behaviorHints→Settings tab; configured manifest only; ≥1 section→TMDB home empty/hidden, no /api/home//api/list, boot prefetch skip; off/none/fail/empty→lazy fallback+reason; hard reload settle 15 s+retry; stream-only none; no TMDB key→empty card.
- Return-home: /api/home+/api/list fresh 15 s; Stremio cat pages 60 s, 128-entry LRU, SWR first; /title instant; hard reload/new tab cold; failed stale refresh keeps rows+warn.
- Catalog clicks: Stremio/Kitsu/generic→bounded addon /meta/<type>/<id> (IMDb/TMDB); tvdb:<id>→server TMDB /find (external_source=tvdb_id, series; cache stremio_tvdb:<type>:<id>); mal:/kitsu→400 unsupported_id; wrapper genericId ignored; no TMDB+unmatched→503 tmdb_unavailable; IMDb beats stale TMDB; meta keys stremio_imdb/tmdb/tvdb:<type>:<id>; 404 not_found memory 5 min/512 (transient uncached); addon_catalog unrendered; types movie/series/anime/anime.movie/anime.series (anime→movie/series meta); person/collection/Trakt ignored; stored not auto-refreshed, dropped cats need Refresh.
- Settings: addons below language/subtitle/resolution prefs, above auto-switch/Favorites; refresh (saved URL, keeps Enabled, migrates Favorite on base/config change), edit (paste+Save preserves), configure (external), remove; mobile fits viewport/safe-area/inner-scroll; reject manifests missing stream/catalog/types; legacy idPrefixes; failed refresh/edit leaves row.
- Watch menus: main dropdown local/embed only; active Stremio addon w/ playable links gets own menu+star; pick/auto-failover syncs active source/all menus; no links→no menu; star stays favoriteProviders if disabled.
- Per-addon reload: reload aborts that addon fetch/prep, retries same deadline/id fallback; old resolvedFrom||url freed from seen set; success unchanged, stale dropped from picker/seen/player, new append; empty removes links; fail/timeout/superseded keeps old links+status; only that card; hidden clicks defer; streams not catalogs/manifest (Settings Refresh).
- Live toggles: disable addon/master aborts pending fetch/prep, removes card/menu/links, player.removeSources() dedup resolvedFrom||url; active→next untried local/other or no-source panel; re-enable refetches/recreates player/card; only Settings page; other tabs next watch/home.
- No torrents/external links/pre-play codecs: Stremio links skip checkStream()/probeEmbed()→decode/403 fail then direct failover (20 s stall, HLS cutoff, m-only/FP rules); behaviorHints.notWebReady ignored; localStorage only, no server/account sync.
- Subtitles: stream.subtitles[] client-sanitized (≤8/source, HTTPS/loopback)→POST /api/stremio/proxy s:1; proxy fetches 2 MiB/SSRF/provider headers, serves sanitized WebVTT only (tags stripped/SRT→VTT), never media; s:1 rejected DASH path proxy; only strict /api/proxy?t=… survives enrichment; after manifest/native tracks (externalSubtitleTracks), preferred same-origin <track>; .srt kept client-side (s:1 converts to VTT, format normalized vtt); .m3u8 sidecars dropped at sanitize (no attach path); failure non-blocking.
- CSP: connect-src 'self' https:, media-src 'self' blob: https:, img-src 'self' data: https:; strict script/frame (script-src 'self', no unsafe-eval, frame-src https:, frame-ancestors 'self').

## Client-side scraper plugins + media-proxy egress (feasibility report; approval-gated direct playback shipped, plugins not shipped)

- Plugins only CORS-open (POC 2026-12-28, feasibility-client-scraper-plugins.md): headless Chrome page JS can't spoof Origin/Referer/UA/Cookie (browser substitutes; cookies dropped); VidRock/Vidy/Cinejoy/Vidlink no Access-Control-Allow-Origin, getStreams() 0; Internet Archive (Brellor) unmodified (9 streams, TMDB 10331); Wikimedia (Jyniq) fails as coded, origin=* works.
- Direct=0 Reelraid bytes for archive.org MP4, unified-streaming HLS, Wikimedia WebM (CDP 0 vs proxied 4.31-4.60 MB same seek+play). Shipped 2026-12-28 approval-gated: header-free directUrl, Play direct/Use full proxy, rr_direct_consent_v1; 2026-12-29 m-only fallback; 2026-12-30 FP prompt only (no auto). Caveats: huge archive.org direct seek stalls (>15 s, readyState 1); fixed-window HLS bytes understate proxied throughput.

## Hosting

- Render free ephemeral: disk wiped restart/sleep; DB re-seeds (23 embeds, no demo); admin providers/imports/watchlist/progress/reports lost; sleeps ~15 min, wake ~1 min.
- 5 GB/month egress: proxied video+HLS/DASH segments count; direct+m-only segments off budget (manifests only); FP fallback counts.
- Cold boot waits TMDB: /api/home runs full TMDB collection sync (9 endpoints parallel) if configured; no TMDB→empty-catalog guidance until import/Stremio catalog.
- DASH VOD-only single-Period: live/dynamic, multi-period, DRM (ContentProtection), DOCTYPE rejected (dash_unsupported/not_dash)→failover; SegmentTemplate $Time$ via dash.js; >1 Period SegmentTimeline not; <BaseURL>/refs unproxyable (cross-host needs crossHost token/PROXY_ALLOW_HOSTS; private/non-http)→dash_unsupported, no live upstream URLs; m-only rewrites absolute direct (public cross-host ok), credentialed/private/non-http→FP prompt.
- Without ffprobe: container/content-type codec gate only; browser gate lacks codecs→HEVC/AC-3 failover via <video>/MSE.
- Explicit video/* maps only video/mp4, video/x-m4v, video/webm, video/quicktime, video/x-matroska, video/matroska; octet-stream/missing use .mp4/.m4v/.mov/.webm/.mkv; FLV/MPEG-TS/AVI skipped, not guessed MP4.
