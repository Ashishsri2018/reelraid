# Feasibility: Client-Side Scraper Plugins + Avoiding Media Proxy

> Superseded partly by `e3b3f96`: approval-gated direct playback (`directUrl`, per-tab Play direct/Use proxy, same-source retry); plugin runtime unbuilt.
> Licensing: Nuvio/Vega "MIT" unverified; confirm LICENSE first. POC hard-codes TMDB key—never ship.

2026-12-28; feasibility/POC; origin `https://reelraid.onrender.com` (prod CORS/CSP); Reelraid+unified-streams; scope: default-off IP-bound plugins, proxy avoidance.

## Verdict
Partially feasible, narrowly—proven for small subset.
- Plugins: runtime (sandboxed worker, bundled, default-off) buildable; CORS-open: Archive/Brellor, Wikimedia/Jyniq (`origin=*`); CORS fails: Vidy/Rynara, Cinejoy/Fendrix, VidRock/Evyrith, Vidlink/Haylox. JS can't spoof forbidden headers; only egress-IP/browser-session gates fixable; none tested IP-bound qualify.
- Avoid proxy: feasible, measured. Direct playback (0 server bytes): Archive MP4, Unified HLS, Wikimedia WebM/OGV, Pixeldrain; CDP egress 0 vs 4.3–4.6 MB proxied. Recommend direct-first + same-source fallback (empty-header, then cached CORS/range/no-header probe). 17 seeded embeds: 0.

No visitor-IP rescue proven; one egress can't measure cross-IP affinity (§8).

## 1. Constraints
- `fetch`/`XHR` CORS-bound; `no-cors` opaque → ACAO readable.
- `Origin`/`Referer`/`User-Agent`/`Cookie` forbidden JS headers (browser sends own).
- WAF/captcha behavior-based → interactive browser only (Unified Streams: server Playwright).
- `hls.js` needs manifest+segment CORS; direct `<video>` MP4/WebM plays cross-origin without CORS/custom headers.
- CSP: `script-src 'self'`, `connect-src 'self' https:`, `media-src 'self' blob: https:`, `worker-src 'self' blob:`; remote JS rejected.

## 2. Flow today
Demo/admin direct + Stremio resolution emit only signed `/api/proxy` (browser-only addons; known pages server-probed). Proxy: SSRF-guarded fetch, signed HLS rewrite, Range passthrough, 32 MiB cache, MP4 tail prefetch → server carries watched bytes in+out. Embeds iframe: 0 bytes. Plugins need runtime + direct path.

## 3. Tiers
Fleets: Nuvio 52, SA7 29 (GPL-3.0), Vega 70 (claimed MIT); SA7 reuse needs license decision (Reelraid MIT).
- A IP/header-gated: Vidy/Rynara, Cinejoy/Fendrix, HubCloud/GDFlix/DriveSeed; need Origin/Referer/UA (Vidy per-city/`hetka` Railway-only; Cinejoy encrypted sessions+`enc-dec.app`). Bad fit.
- B WAF/session: NetMirror (Cloudflare, Android UA, `t_hash_t`), Showbox/Pynvix (FebBox cookie), GramCinema/Kartoons (token/device-link). Bad fit.
- C header/UA-bound: VidRock/Evyrith (`Origin`), Vidlink/Haylox (`okhttp` UA+`enc-dec.app`). Not candidates.
- D browser-clean (proven): Archive/Brellor, Wikimedia/Jyniq (`origin=*`); direct MP4/WebM. Good fit. BDIX excluded (`locked`).

## 4. POC (2026-12-28)
Headless Chrome + Playwright-core live page.
- 4.1 Headers: vidrock.net `Origin`/`Referer`, UA `EvilUA/1.0`, `Cookie: session=abc123`, custom header → site origin/referer, HeadlessChrome 159 UA, custom header; `Cookie` dropped; no vidrock/vidy/cinejoy/Android UA/`t_hash_t` spoof.
- 4.2 APIs (site): archive.org 200 (ACAO *); TMDB 200; Jyniq wikimedia fail (no ACAO; origin=* 200); wikipedia fail; vidrock.net fail (Cloudflare 403, no ACAO); api.wecollege.net/vidy.st fail (403); cinejoy.pk/api.shegu.st fail; api.wing.st 200 (ACAO *; needs Origin: cinejoy.pk, encrypted bodies); vidlink.pro fail; enc-dec.app timeout 20 s.
- 4.3 getStreams: Brellor 10331 movie 9 streams (`Night…_PS3.mp4`, unmodified); Evyrith/Rynara/Fendrix 550 0 (CORS).
- 4.4 Direct playback (0 proxy): BBB MP4 ✓ 3 s, seek 300 s ✓ state 4; Brellor Night… (5753 s) plays; seek 120 s stalled ~16 s at state 1 (not CORS); HLS Tears ✓ ACAO *; Wikimedia WebM origin=* ✓ state 4; Pixeldrain Range 206/ACAO */Content-Range ✓. Tier D real; A–C fail pre-IP.

## 5. Reducing data usage
Today: 17 embeds (+admin) 0; demo/admin + Stremio direct/resolved 100% `/api/proxy` (×2 in+out); probes <1% (posters direct).
CDP A/B (300 s MP4 seek / 4 s HLS): BBB MP4 direct 0, upstream 4.37 MB, proxied 4.31 MB; Tears 0/4.70 MB upstream, 4.60 MB proxied; HLS 0/10.01 MB upstream, 0.83 MB proxied 4 s. Window undercounts proxied; trust CDP (206 headers overstated). 720p ≈0.7 GB/h, 1080p ≈1.8–2.7 GB/h → proxied egress/viewer-hour (+ingress); direct-first ≈0.
Curl eligibility: archive.org *+302 dn*.archive.org+Range ✓; demo.unified-streaming HLS/themoviedb/mux control ACAO *; pixeldrain 206/ACAO */Content-Range ✓; vidrock/vidy/cinejoy/vidlink/api.wecollege no ACAO+Cloudflare.
Options:
- A direct-first + same-source fallback—recommended. Emit `url`+`proxyUrl`; `failCurrent` swaps once (same index, not `failed`); server choice keeps reload restore. P1: sanitized headers `{}` (demo, admin direct, empty `behaviorHints.proxyHeaders`); MP4/WebM no CORS, Range seek (archive/PixelDrain ✓ else linear); HLS OK without ACAO; fallback covers CORS. P2: `streamcheck.js` (6 h `stream_checks` cache): browser-forced headers+ranged GET; `directOk`: 200/206 + HLS ACAO manifest/segment or MP4/WebM headerless Range/206; adds R2/workers.dev/PixelDrain; ≤64 KiB.
- B manifest-only HLS proxy (P3): server rewrites manifest; segments/keys absolute upstream (~KBs); helps header-gated manifest+ACAO-open segments; `rewriteManifest`+`manifestOnly`; player unchanged; needs fallback.
- C 302 `/api/proxy`→upstream (rejected): 0 bytes/no player change; loses signed headers, exposes URLs, weakens token/SSRF.
- D status quo: embeds 0; A cheapest saving for proxied classes.
Risks: URL exposure (embeds/Stremio already; admin templates viewer-visible, note admin copy); HLS fallback latency (P2 limits); lost cache/tail prefetch (browser ranges; huge-file stall; MKV/HEVC unchanged); HTTPS outside loopback; viewer IP already exposed by Stremio finals.

## 6. Plugin architecture (if built)
```text
manifest (same-origin bundle, validated): id/name/sourceTypes/allowedHosts/timeoutSec
 │ per-plugin Settings; DEFAULT DISABLED
 ▼
sandboxed Worker (blob, CSP worker-src 'self' blob:): fetch-only, allowlist,
 timeout 60s default (5–180), caps, no DOM/storage/credentials
adapter → {origin:'plugin', providerId:'plugin-<id>'} → Option-A
```
Bundle only (`script-src 'self'`; no WAF/cookie/forbidden headers); default-off `rr_prefs_v1`, Settings like Stremio; `plugin-<fnv8>` provider shares favorites/watch menus; no home takeover; preserve favorites/prefs/failover/MediaSession/WAF probes/reload restore/retry-current/tab-resume/Stremio. Candidates: Brellor/Archive, Jyniq/Wikimedia (`origin=*`); A–C excluded.

## 7. Phases, effort, risk
- 0 POC: done.
- 1: Option-A direct-first + fallback for empty-header sources (demo, headerless admin/Stremio); wire `providers.js`/`stremio-media.js`/`stremio.js`/`player.js`; tests+smoke—small–medium (days), low–medium risk (delay, URL exposure).
- 2: cached `streamcheck.js` probe (ACAO/range/no-header)—medium, low; adds open header-carrying CDNs; failures proxied.
- 3: optional manifest-only proxy—medium, low–medium.
- 4: plugin runtime (manifest, worker/sandbox, prefs/Settings, Brellor/Jyniq, Phase-1)—medium–high (1–2 wks+tests), medium–high risk (third-party code; sandbox/allowlist mandatory; churn redeploy); Brellor/Jyniq MIT unverified; no SA7/GPL-3.0 in MIT Reelraid.

## 8. Not proved
- Cross-IP affinity: single egress; no provider shown needing residential IP browser-open; Unified Streams (`hetka` Railway-only; HubCloud-class residential proxies)—IP-gated = header/WAF-gated.
- Long-form: seconds tested; full-film direct (deep-seek throttling, 24 h token expiry) untested.
- Mobile Safari: native HLS direct untested; same forced headers; Tier D device check needed.
- Provider churn: vidrock/vidy/cinejoy rotate; bundled redeploy needed.
- Huge-file seek stall / `enc-dec.app` timeout inconclusive.

## Appendix — artifacts/repro
Uncommitted `/tmp/opencode/`: `poc-scraper-plugins.cjs`→`poc-results.json` (headers/API/getStreams/playback); `poc2-data-ab.cjs`→`poc2-results.json` (Brellor serve/Wikimedia/headers); `poc3-cdp-bytes.cjs`→`poc3-results.json`. Curl: `Origin: https://reelraid.onrender.com`.
