# Known issues

Caveats and limitations only. Mechanics: [api.md](api.md) (player/proxy), [providers.md](providers.md) (providers/checks), [architecture.md](architecture.md) (invariants).

## Embeds (general)

- Probes are advisory (WAF/captcha/framing headers) and can be stale by region/cookie/JS; a probe never blocks playback. Autoplay, required clicks, ads, and geo availability vary per provider.
- Cross-origin iframes are unreadable: no post-load detection. Solve captchas in-frame when framing is allowed, otherwise open in a new tab and return (player reloads once, ~900 ms). Framing blocks (`X-Frame-Options`/`frame-ancestors`) cannot be bypassed by reload.

## Per-provider caveats (seeded embeds)

| id | caveat |
|---|---|
|vidfast|HLS movie/series; headless UA 403, normal UA ok.|
|vidnest|HLS; console sub-frame+403, video loads.|
|vidrift|MP4/HLS movie/series.|
|vidcine|HLS movie/series.|
|cinezo|HLS; some side fetches 403.|
|vidcore|Streams load; extra ad frame.|
|vidy|1080p HLS; vidy.st→www.vidy.st.|
|videm|Autoplay HLS; redirects in-frame to videm.buzz (direct = 403 SAMEORIGIN).|
|vidbolt|Click needed, then HLS.|
|vidsrc|Mirrors + nested frames; ads/trackers; no `<video>` until click.|
|vidlink|Loads; some H.265/HEVC won't play everywhere; cross-origin 428s.|
|2embed|Only `www.` works; expect play/ad click.|
|autoembed|In-frame rotate-circle captcha; solve in-frame.|
|vixsrc|Turnstile; solve in-frame/new tab; real-browser unconfirmed.|
|multiembed|Turnstile + embedding blocked; open in new tab.|
|vidprime|No captcha; some titles 502 — try another source.|
|anyembed|No captcha; "Tap to continue" ad/source list.|
|cinesrc|1080p HLS, no captcha; dashed series path; ads.|
|mappletv|HLS, no captcha; redirects to mapple.fun; ads.|
|anthra|HLS, no captcha.|
|atlantic|HLS, no captcha; click to start.|
|vidgold|In-frame Turnstile.|
|1embed|Turnstile; use `1embed.lol`.|
|rive|Cloudflare challenge + `X-Frame-Options: SAMEORIGIN` on plain probes; use `www.rivestream.app` (`.org` was dropped).|

Rejected/dropped (ads-only or broken, not seeded): bingeapi.st, zoryva.me, vidly.pro, vidfast.pro, vidsrc.cc, vidrock.ru, vidsrcme.ru, superembed.stream, vidsrc.to, embed.su, 111movies.com, rivestream.org, moviesapi.club, player.videasy.net, embedwave.cc, vidzen.fun, www.nontongo.win, vidapi.xyz, bare vidgold.net/play4u.org/1embed.cc, viduki.net, videm.buzz (homepage).

(See "Client scraper plugins" at the end.)

## Title pages

- Cast comes from TMDB only; without TMDB there is no cast. Long seasons (>10 episodes) scroll inside the episode list.

## Preferences, sources, and controls

- Auto-failover covers direct `<video>` sources only; embeds are manual (cross-origin frames can't report errors). Reload restore is reload-navigation-only, same tab only; a fresh/pasted/clicked navigation ignores it.
- Seeded embeds are untagged (no language/subtitles), so language/subtitle preferences miss them until an admin tags them in Providers.
- Subtitle/resolution preferences apply to HLS/native tracks, direct alternatives, and signed WebVTT sidecars — not embed players. Manual subtitle choice lasts one player session.
- Menus clamp to the viewport (≤460 px wide, scrollable); some labels truncate on narrow screens.
- Safari/iOS lack Data Saver/connection/battery APIs, so saver caps are a no-op there. Without ffprobe, codec gating falls back to container/content-type (HEVC/AC-3 may fail over late).

## Proxy and hosting

- Proxy caches are in-memory only (restart clears them); budget is `PROXY_CACHE_MB` plus MP4 tail windows. Paused tabs can hold an upstream connection indefinitely (idle timeout counts silence, not total time).
- On free/ephemeral hosting (e.g. Render free), the disk is wiped on restart/sleep: database, admin providers/imports, watchlists, progress, and reports are lost and re-seeded. Cold starts wait for TMDB sync.
- Egress: proxied (full-proxy) video counts against hosting bandwidth; direct and manifest-only playback mostly don't. Consider `PROXY_CACHE_MB=0` on tight budgets.
- DASH is VOD-only (static, single-Period, unencrypted); live/multi-Period/DRM manifests fail over. Stream kinds are preserved exactly — FLV/MPEG-TS/AVI are skipped, never guessed as MP4.
- Serverless hosting (e.g. Vercel): every request — HTML, JS modules, APIs — runs through the function with `no-cache` (edge MISS; ETag revalidation still costs a full round trip per file), and the first hit after idle pays cold start (~1s+ observed). Lazy chunks (Settings, player) can take seconds on a cold function; warm and self-hosted timings are unaffected. Not yet applied: immutable caching for `?v=`-stamped modules, keep-warm ping.

## Player and tabs

- Hidden tabs: stall/error handling pauses and fatal errors defer until visible; `pauseWhenHidden` pauses direct playback (PiP exempt). Progress saves every 30 s — a hard kill can lose the last interval.
- Autoplay-blocked or saver-skipped starts stop HLS segment loading until you press play. Lazy hls.js/dash.js loads time out after 15 s and then fail over.
- Watch loads title -> season (series) -> sources sequentially, so on remote/high-latency hosting each step adds a round trip before playback can start.

## OS media controls

- Media Session works for direct `<video>` only (embeds use their own controls). Metadata shows title/year or `S2 E5: Episode Name`; prev/next only for adjacent episodes. Behavior varies by OS/browser.

## Stremio addons

- Browser-only and CORS-dependent: addons whose streams fail CORS, expire (e.g. signed Hub links), or need login/JS will show no playable links. Live-checked failures (2026-12-28): HdHub expired links, dead Google links, HubDrive login gate, HubCloud quota chains, MovieBox HEVC limits (H.264/AAC MKV plays in Chromium).
- Addon streams skip the direct-stream check, so codec/CORS failures surface during playback (then fail over). Torrents and external-player links are never played.
- Stored addons are not auto-refreshed: catalogs dropped by older versions need Settings → Refresh. ID-less MAL/Kitsu items have no title+year fallback search.
- Per-tab state only (localStorage): no server/account sync. Disabling an addon mid-play fails over as if its sources vanished.

## Client scraper plugins & direct extraction (not shipped)

POC 2026-12-28 (headless Chrome): no scraper/extractor runtime exists, and none was usable — VixSrc/TMDB-Embed-API/`@movie-web/providers` extraction yielded nothing, and most fleet APIs fail CORS or require headers JS can't spoof (`Origin`/`Referer`/`User-Agent`/`Cookie`; cookies are dropped). Only CORS-open fleets qualified (Archive/Brellor, Wikimedia/Jyniq). Direct playback measured 0 server bytes and shipped consent-gated instead (see [api.md](api.md)). Unproved: cross-IP affinity, long-form/mobile Safari direct HLS, provider churn. Any future plugin runtime must be same-origin bundled, sandboxed, default-off, allowlisted — and no GPL code in this MIT codebase.
