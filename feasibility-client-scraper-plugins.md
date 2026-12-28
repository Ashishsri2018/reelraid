# Feasibility: Client-Side Scraper Plugins + Avoiding the Media Proxy

> **Superseded in part by `e3b3f96`:** approval-gated direct playback (not direct-first) has shipped — header-free sources carry `directUrl`, the player prompts **Play direct** / **Use proxy** (per-tab `sessionStorage` choice), and retries the same source once through the signed proxy on failure. The plugin runtime remains unbuilt. Line references below were accurate at `4ad0ff2` and now drift; treat them as historical.
> **Licensing caution:** the "Nuvio/Vega MIT" notes in §3/§7 are **unverified in-workspace** (no component LICENSE file was found under those fleets) — do not bundle their code until each component's license is confirmed. Note §6's worker design also needs a TMDB-key story: the POC providers embed a hard-coded TMDB key, which must never ship bundled to visitors.

- **Date:** 2026-12-28
- **Status:** Feasibility only. No Reelraid code was changed for this report.
  A proof-of-concept was executed in headless Chrome against the live site
  (see §4 and §5.2); scripts and raw results are kept outside the repo in
  `/tmp/opencode/` (paths in the Appendix).
- **Scope:** (1) Can visitor-browser ("client-side") scraper plugins work for
  IP-bound providers, with per-plugin enable/disable settings defaulting to
  disabled? (2) Can Reelraid stop proxying segment/media bytes to reduce
  server data usage? Candidates were assessed from
  `/workspaces/unified-streams` (Nuvio/SA7/Vega fleets) and Reelraid itself.
- **Live test origin:** `https://reelraid.onrender.com` — all browser POC
  fetches ran from this exact origin so CORS `Origin`, `Referer`, and CSP
  match production.

## Verdict

**Partially feasible, narrowly — now proven for a small subset.**

1. **Client-side plugins:** the runtime (sandboxed worker, curated bundled
   plugins, per-plugin settings default-off) is buildable, and browser
   execution **works end-to-end for CORS-open providers** (proven: Internet
   Archive / Brellor, and Wikimedia/Jyniq after a one-line `origin=*` fix).
   It **does not work for the providers that motivated the ask**: Vidy/Rynara,
   Cinejoy/Fendrix, VidRock/Evyrith, and Vidlink/Haylox all fail in a real
   browser at the CORS layer, and the headers they require
   (`Origin`/`Referer`/`User-Agent`/`Cookie`) are provably impossible for
   page JavaScript to spoof. Moving the scraper to the visitor's browser
   fixes only providers whose sole gate is egress IP or a naturally
   browser-held session — none of the tested IP-bound set qualifies.
2. **Avoiding the media proxy:** **feasible and measured.** Direct playback
   (browser → CDN, Reelraid server carries no media bytes) worked for
   archive.org MP4, unified-streaming HLS, Wikimedia WebM/OGV, and
   Pixeldrain-class CDNs (CORS/range evidence in §5.3), with CDP-measured
   Reelraid egress of **0 bytes** vs. 4.3–4.6 MB for the same proxied
   playback recipe (§5.2). The recommended shape is **direct-first with
   automatic proxied fallback on the same source**, phased: empty-header
   sources first (demo + most Stremio finals), then a server-side
   eligibility probe (CORS/range/no-header) cached like `stream_checks`.
   Embeds (the 17 seeded providers) already bypass the proxy entirely and
   cost zero media bytes today.

No tested provider demonstrates the specific "rescued by the visitor's IP"
case: the IP-bound set is blocked earlier by CORS/WAF/headers, and the
CORS-open set (Archive, Wikimedia) was never IP-gated. A single-egress POC
cannot measure cross-IP affinity anyway (§8).

---

## 1. Browser constraints that decide everything

| Constraint | Consequence |
|---|---|
| `fetch`/`XHR` are CORS-bound; `no-cors` responses are opaque | Plugin JS can only read responses from servers sending `Access-Control-Allow-Origin` (ACAO). |
| `Origin`, `Referer`, `User-Agent`, `Cookie` are forbidden request headers | JS **cannot** set them; the browser substitutes its own values (proven in §4.1). Most target providers require exactly these. |
| Dark provider APIs rarely send ACAO for `https://reelraid.onrender.com` | Default browser mode fails before any scraping logic runs (§4.2). |
| Cloudflare/WAF/captcha challenges are behavior-based | Background fetch cannot solve them; only an interactive browser can (Unified Streams uses Playwright server-side for this). |
| `hls.js` needs CORS on manifest **and** every segment/key | An HLS URL found client-side still plays only if the CDN sends ACAO. |
| Direct `<video src>` MP4/WebM plays cross-origin **without CORS** | But it cannot carry custom headers/cookies; only the browser's native request (its own UA, `Referer: https://reelraid.onrender.com/`). |
| CSP (`server/app.js:12-27`): `script-src 'self'`, `connect-src 'self' https:`, `media-src 'self' blob: https:`, `worker-src 'self' blob:` | Same-origin **bundled** plugins fit as-is. Arbitrary remote plugin JS would require loosening `script-src` — a supply-chain risk, rejected in §6. |

## 2. How Reelraid moves media bytes today

Every non-embed play goes through the server:

- **Demo + admin "direct" providers** — `server/providers.js:559` (demo) and
  `server/providers.js:619` (direct) wrap every URL in a signed
  `/api/proxy?t=…` token (`server/auth.js:64-69`; provider headers are
  sanitized to Referer/User-Agent/Origin/Accept-Language, `server/auth.js:18-29`,
  and embedded in the token).
- **Stremio addons** — manifests/catalogs/streams are fetched browser-only,
  but `enrichStremioSources` (`public/js/stremio.js`) sends candidates to
  `POST /api/stremio/proxy`, and `server/stremio-media.js:374,390` only ever
  returns signed `/api/proxy` URLs (direct media signed immediately; known
  pages — Pengu/HubCloud/HubDrive/PixelDrain — first resolved server-side
  through small bounded HTML probes).
- **The proxy itself** — `server/proxy.js:728` (`proxyHandler`): fetches
  upstream server-side (SSRF-guarded `fetchUpstream`, `server/proxy.js:639`),
  rewrites every HLS URI to signed proxy URLs (`rewriteManifest`,
  `server/proxy.js:608,813`), streams MP4/WebM with Range passthrough, keeps a
  32 MiB segment cache (`PROXY_CACHE_MB`, `server/proxy.js:744`) and MP4
  tail-window prefetch for non-faststart files (`server/proxy.js:846-851`).
  **Server egress therefore equals all watched media bytes, and server
  ingress equals them again.**
- **Embeds** — `server/providers.js:588`: iframe URLs go straight to the
  browser; Reelraid carries no media. Only optional WAF probes
  (`?embedProbe=1`) touch the embed page (small HTML, cached).

So client-side plugins need **two** pieces, not one: a plugin runtime *and*
a direct-playback path. Today `enrichStremioSources`/`resolveStremioItem`
insist on signed proxy URLs, which would defeat the purpose of using the
visitor's IP (the server would still fetch and re-serve the media, from the
server's IP).

## 3. Provider tiers (from Unified Streams source)

Fleet shape: Nuvio 52 providers (mostly pure `fetch`; `require` ×2,
`cheerio` ×2, `axios` ×0 — the two Node-y ones are the BDIX `locked` set),
SA7/cb-providers 29 (`require` ×16, `cheerio` ×10, GPL-3.0), Vega baseline
70 (`axios` ×230 files, `cheerio` ×160, `openWebView` ×32 providers, MIT).
Unified Streams root + SA7 are GPL-3.0; Nuvio/Vega components MIT; Reelraid
MIT — reusing SA7 code in Reelraid needs a licensing decision.

| Tier | Providers | Why browser-run fails/passes |
|---|---|---|
| **A — IP-bound, header-gated** | Vidy/Rynara (`rynara.js`), Cinejoy/Fendrix (`fendrix.js`), HubCloud/GDFlix/DriveSeed cluster (`RESIDENTIAL_PROXY_HOST_SUFFIXES` in Unified Streams) | Require `Origin`/`Referer`/custom UA (Vidy segments per-city, `hetka` only from Railway egress; Cinejoy encrypted sessions to `api.wing.st`/`api.shegu.st` + `enc-dec.app`, egress-matched). Browser cannot send those headers; several APIs send no ACAO. **Bad fit** (confirmed live, §4). |
| **B — WAF/session, not IP affinity** | NetMirror (`soryn`, Vega mirrors: Cloudflare, Android UA, `t_hash_t` cookie, `openWebView`); Showbox/Pynvix (FebBox `ui` cookie/token + discovery); GramCinema/Kartoons (token/device-link setup) | Background fetch cannot clear WAF or mint sessions. Credential/setup problems, not IP problems. **Bad fit.** |
| **C — header/UA-bound, not IP-bound** | VidRock/Evyrith (`Origin: https://vidrock.net`), Vidlink/Haylox (`okhttp` UA + `enc-dec.app`) | Their gate is a header the browser forbids JS to set. Running them in-browser makes it worse, not better. **Not plugin candidates.** |
| **D — browser-clean (proven)** | Internet Archive/Brellor, Wikimedia/Jyniq (with `origin=*` fix) | APIs send `ACAO: *` (or accept `origin=*`); media is direct MP4/WebM on CORS/range-friendly CDNs. **Good fit** (§4). |
| **Excluded** | BDIX (`bdix-cf/df/fh`) | In Unified Streams `locked` config. Not evaluated. |

## 4. Proof of concept (executed 2026-12-28)

Method: headless Chrome (`/usr/bin/google-chrome`, Playwright-core) loaded
`https://reelraid.onrender.com/`, then each test ran **in that page** (prod
origin + CSP). Scripts: `/tmp/opencode/poc-scraper-plugins.cjs`,
`/tmp/opencode/poc2-data-ab.cjs`, `/tmp/opencode/poc3-cdp-bytes.cjs`;
results: `/tmp/opencode/poc-results.json`, `poc2-results.json`,
`poc3-results.json`.

### 4.1 Forbidden headers are stripped/overridden (route interception)

The page attempted `fetch` with `Origin: https://vidrock.net`,
`Referer: https://vidrock.net/`, `User-Agent: EvilUA/1.0`,
`Cookie: session=abc123`, plus an allowed custom header. What the browser
actually sent:

```json
{ "accept": "*/*",
  "origin": "https://reelraid.onrender.com",
  "referer": "https://reelraid.onrender.com/",
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) … HeadlessChrome/159.0.0.0 Safari/537.36",
  "x-custom-allowed": "yes", "sec-ch-ua": "…" }
```

`Cookie` was dropped entirely; `Origin`/`Referer`/`User-Agent` were replaced
with the browser's own. **No client-side plugin can impersonate
vidrock.net, vidy.st, cinejoy.pk, an Android app UA, or a `t_hash_t` session.**

### 4.2 Provider API fetches from the Reelraid origin

| Test (as coded in the provider) | Browser result |
|---|---|
| Brellor → `archive.org/advancedsearch.php` | **200 OK**, JSON readable (curl: `ACAO: *`) |
| Brellor → `archive.org/metadata/…` | **200 OK** |
| TMDB movie (Brellor/Jyniq step) | **200 OK**, `ACAO: *` |
| Jyniq → `commons.wikimedia.org/w/api.php` (no `origin` param, as coded) | **Failed to fetch** — CORS: no ACAO header |
| Jyniq → same API **with `origin=*` added** | **200 OK**, JSON readable |
| Jyniq → `en.wikipedia.org/w/api.php` (as coded) | **Failed to fetch** — CORS |
| Evyrith → `vidrock.net/api/movie/550`, `vidrock.net/` | **Failed to fetch** — CORS (curl from server: Cloudflare `403 cf-mitigated: challenge`, no ACAO) |
| Rynara → `api.wecollege.net/seed?mediaId=550`, `vidy.st/` | **Failed to fetch** — CORS (curl: Cloudflare 403) |
| Fendrix → `cinejoy.pk/`, `api.shegu.st/` | **Failed to fetch** — CORS |
| Fendrix → `api.wing.st/` root | 200 OK (`ACAO: *`) — but session creation needs `Origin: https://cinejoy.pk` + encrypted bodies; see §4.3 |
| Haylox → `vidlink.pro/` | **Failed to fetch** — CORS |
| Haylox → `enc-dec.app/api/enc-vidlink?text=550` | Timed out (20 s) — inconclusive, service slow/unreachable from test |

### 4.3 Real provider functions executed in-browser

Each Nuvio file was evaluated in the page (with a `module` shim) and its
real `getStreams(...)` called:

| Provider run | Result |
|---|---|
| `brellor.getStreams(10331, "movie")` (Night of the Living Dead) | **9 streams**, e.g. `https://archive.org/serve/Night.Of.The.Living.Dead_1080p/NightOfTheLivingDead_PS3.mp4` — full pipeline (TMDB → Archive search → metadata) works unmodified in-browser |
| `evyrith.getStreams(550, "movie")` (VidRock) | **0 streams** (CORS-blocked at the first fetch) |
| `rynara.getStreams(550, "movie")` (Vidy) | **0 streams** (CORS-blocked at seed/sources calls) |
| `fendrix.getStreams(550, "movie")` (Cinejoy) | **0 streams** (CORS-blocked cinejoy/shegu; required Origin headers impossible) |

### 4.4 Direct playback from the Reelraid origin (0 proxy requests)

| Playback (direct `<video src>` / hls.js, no `/api/proxy`) | Result |
|---|---|
| archive.org MP4 (BigBuckBunny, Reelraid demo file) | loadedmetadata ✓, canplay ✓, playing ✓ (3 s), seek to 300 s ✓ readyState 4 |
| Brellor serve MP4 (Night of the Living Dead `.ps3.mp4`, 5753 s) | loadedmetadata ✓, canplay ✓, playing ✓; **seek to 120 s did not reach readyState 4 within ~16 s** (readyState 1) — this one huge file/node is slow for tail-probe/seek; not a CORS failure (media elements need no CORS). Note `fetch()` of the serve URL with a Range header failed (redirect target not readable via fetch) — irrelevant for `<video>`, relevant only if HLS-style byte reading were needed. |
| unified-streaming HLS (Tears of Steel demo, hls.js) | manifest parsed ✓, frag loaded ✓, playing ✓ (curl: `ACAO: *`) |
| Wikimedia WebM (`upload.wikimedia.org`, via `origin=*` API fix) | loadedmetadata ✓, canplay ✓, playing ✓, readyState 4 |
| Pixeldrain file API (curl, Range probe) | `206`, `ACAO: *`, `Content-Range` ✓ — direct-eligible CDN class |

**POC conclusion:** a browser plugin runtime is real for Tier D. For
Tiers A–C the failure is at the CORS/header/WAF layer, before IP affinity
is even tested.

## 5. Reducing data usage: avoid proxying segment/media bytes

### 5.1 Where the bytes go today

| Source class | Media route today | Reelraid media bytes |
|---|---|---|
| 17 seeded embeds (+ admin embeds) | browser ↔ embed iframe | **0** (already optimal; only small cached WAF probes) |
| Demo streams (`providers.js:559`) | signed `/api/proxy` | 100% of watched bytes ×2 handling (in+out) |
| Admin "direct" providers (`providers.js:619`, headers signed into token) | `/api/proxy` | 100% |
| Stremio direct + resolved media (`stremio-media.js:374,390`) | `/api/proxy` (crossHost) | 100% |
| Known-page resolution, `checkStream` probes, posters, JSON | server fetches small HTML/ranged probes (≤64 KiB–384 KiB caps); posters already direct | negligible (<1% of a film) |

### 5.2 Measured A/B (CDP `Network.dataReceived`, same recipe both sides)

Recipe: load → play → seek to 300 s (MP4) / play 4 s (HLS) → stop.
"Reelraid bytes" = wire bytes between browser and `reelraid.onrender.com`.

| Playback | Reelraid wire bytes | Upstream wire bytes | Outcome |
|---|---|---|---|
| BBB MP4 **direct** (archive.org) | **0** | 4.37 MB (`dn710604.ca.archive.org`) | playing, readyState 4 |
| BBB MP4 **proxied** (live `/api/proxy`) | **4.31 MB** | (server also fetched ≈same from archive) | playing, readyState 4 |
| Tears of Steel MP4 direct | **0** | 4.70 MB | playing, readyState 4 |
| Tears of Steel MP4 proxied | 4.60 MB | — | playing, readyState 4 |
| Unified HLS **direct** (hls.js) | **0** | 10.01 MB in 4 s window | playing, readyState 4 |
| Unified HLS proxied (hls.js) | 0.83 MB in 4 s window | — | playing, readyState 4 — **caveat:** in a fixed wall-clock window the proxied path delivers less because throughput is lower (server relay + segment cache); over a full watch both paths transfer the same film bytes — the difference is *who carries them* |

Earlier header-based accounting overstates 206 ranges (declared
`Content-Length` of aborted range responses); the CDP figures above are
actual transferred bytes and are the ones to trust.

Scale: at 720p ≈0.7 GB/h and 1080p ≈1.8–2.7 GB/h of viewing, proxied
playback consumes that much **server egress per viewer-hour** (plus equal
ingress). Direct-first reduces it to ~0 for eligible sources; the residual
server traffic is the small resolution/probe/JSON traffic in §5.1.

### 5.3 Eligibility evidence (curl with production `Origin`)

- `archive.org` download/serve + APIs: `ACAO: *`, 302 → `dn*.archive.org`, Range ✓
- `demo.unified-streaming.com` HLS: `ACAO: *` (+ `Access-Control-Allow-Headers: origin, range`)
- `api.themoviedb.org`: `ACAO: *`
- `pixeldrain.dev/.com` file API: `206`, `ACAO: *`, `Content-Range` ✓
- `test-streams.mux.dev` HLS (control): `ACAO: *`
- `vidrock.net`, `vidy.st`, `cinejoy.pk`, `vidlink.pro`, `api.wecollege.net`:
  **no ACAO** (and Cloudflare challenge to non-browser clients)

### 5.4 Options

**A. Direct-first with proxied fallback on the same source — recommended.**
Emit each source with both a direct `url` and a proxied fallback
(e.g. `proxyUrl`). The player already fails over cleanly: fatal HLS
network errors and `<video>` errors call `failCurrent`
(`public/js/player.js:809`, HLS handler `player.js:1455-1482`, video error
`player.js:1739`). Add one rule inside `failCurrent`: if the current
attempt was direct and a proxied fallback exists, swap `url → proxyUrl`,
reload the **same** index once, and keep it out of `failed` — instead of
advancing to the next source. Deterministic per-load variant choice
(server-decided eligibility) keeps reload-restore (`rr_watch_source_v1`)
unaffected; the in-session swap is not persisted.

Eligibility, phased:

- **Phase 1 (no new probes):** direct-first only when the source needs
  **no provider headers** after sanitization (`{}`): all demo streams,
  admin direct providers with `headers: {}`, Stremio/resolved finals with
  empty `behaviorHints.proxyHeaders`. MP4/WebM need no CORS for `<video>`
  (range/seek still needs upstream Range support — archive/PixelDrain ✓;
  if Range is absent the browser degrades to linear playback, acceptable
  with fallback on outright failure). HLS direct-first is safe even when
  ACAO is unknown **because fallback covers the CORS failure** — cost is a
  few seconds of hls.js retry before switching.
- **Phase 2 (probe):** extend `checkStream`-style probing
  (`server/streamcheck.js`, cached 6 h in `stream_checks`) with a
  browser-condition check: fetch with the browser's own forced headers
  (Chrome UA, `Origin`/`Referer` = site origin, **no provider headers**),
  small ranged GET; classify `directOk` when status is 200/206 and
  (for HLS) ACAO allows the site origin on manifest + a sampled segment;
  (for MP4/WebM) Range/`206` works without headers. This extends
  direct-first to header-carrying sources whose CDNs demonstrably ignore
  headers — likely many Stremio finals (R2/workers.dev/PixelDrain classes).
  Probe cost is ≤64 KiB per unique URL, cached — negligible vs. a film.

**B. Manifest-only proxy for HLS (niche Phase 3).** Server rewrites the
manifest but leaves segment/key URIs as absolute upstream URLs. Server
bytes drop to manifests only (~KBs). Unique value over A: CDNs that gate
the **manifest** on headers (server can send them) but serve **segments**
openly with ACAO — direct manifest fetch would fail, direct segments
succeed. Implementation is a token flag in `rewriteManifest`
(`server/proxy.js:608`) + `manifestOnly` delivery; player unchanged.
If segments lack ACAO, B fails exactly like A-direct — so B complements,
never replaces, the proxied fallback.

**C. 302-redirect `/api/proxy` → upstream (not recommended).** Zero server
bytes with no player change, but: signed provider headers cannot be
applied to the redirected browser fetch (same failure as direct, minus
fallback), upstream URLs (including expiring signatures) are exposed in
the network log, and token expiry/SSRF story weakens. Option A dominates
it on every axis that matters.

**D. Status quo / embeds-only.** Embeds already cost 0 media bytes; if
viewing is mostly embeds, the data problem is mostly solved today and
A/B only matter for demo/direct/Stremio usage. A is still the cheapest
real saving available for the proxied classes.

### 5.5 Risks and non-goals

- **Upstream URL exposure:** direct URLs appear in browser network logs
  (embed URLs already do; Stremio URLs originated in the browser anyway).
  Admin direct-provider template URLs become visible to viewers — accepted
  tradeoff, note it in admin copy if implemented.
- **Fallback latency:** a doomed direct HLS attempt costs hls.js retry
  time (seconds) before the proxied swap. Phase-2 probing minimizes this;
  Phase 1 accepts it for empty-header HLS.
- **Lost proxy benefits on direct:** segment cache (`proxy.js:744`) and
  MP4 tail prefetch (`proxy.js:846`) no longer apply; browsers issue their
  own range requests (seek worked direct in §4.4/§5.2, one huge-file seek
  stalled — §4.4). MKV/HEVC decode limits are unchanged (direct MKV still
  needs a decodable codec in Chromium).
- **Mixed content / scheme:** direct eligibility requires HTTPS (existing
  classifiers already enforce this outside loopback dev).
- **IP-bound synergy:** direct-first also *helps* IP-bound finals (the
  viewer’s IP fetches, not Render’s) — the same mechanism plugins need,
  available today for Stremio links without any plugin runtime.

## 6. Recommended plugin architecture (if built)

```text
bundled plugin manifest (static, same-origin, validated at load)
  id · name · sourceTypes(movie/series) · allowedHosts · timeoutSec
        │  enable/disable per plugin in Settings prefs; DEFAULT DISABLED
        ▼
sandboxed Web Worker (created from same-origin blob; CSP worker-src 'self' blob:)
  fetch-only wrapper: host allowlist enforced pre-fetch · timeout (60 s
  default, clamp 5–180, same bounds as Stremio) · body caps · no DOM,
  no storage, no parent access, no credentials
        ▼
plugin adapter → Reelraid source { origin: 'plugin', providerId: 'plugin-<id>' }
        ▼
Option-A playback: direct-first (visitor IP) with proxied fallback where applicable
```

Decisions:

1. **Curated bundled plugins only** — no remote/user-supplied code; keeps
   `script-src 'self'`. Any plugin found to need WAF interaction, cookies,
   or forbidden headers is rejected at curation, not worked around.
2. **Per-plugin setting, default disabled**, stored in `rr_prefs_v1`
   (`public/js/prefs.js`) with a Settings section mirroring the Stremio
   master/per-addon switches (`public/js/settings.js`,
   `stremioEnabled` + stored `enabled:false` precedent).
3. **Provider identity:** each plugin is its own provider
   (`plugin-<fnv8>` style, mirroring `stremio-<fnv8>`), sharing
   `favoriteProviders`, watch-page source menus and Settings favorites.
4. **No home-catalog takeover initially** — home takeover stays exclusive
   to active Stremio catalog addons; plugin catalogs are a separate later
   decision so the default home does not change.
5. **Source timeout** reuses the existing configurable 5–180 s (default
   60 s) contract, effective through enrichment/playback preparation.
6. **Preserve everything else:** favorite ordering, prefs persistence,
   auto-switch-on-fail, MediaSession, WAF/embed probes, reload restore,
   retry-current, tab-resume, and the Stremio flow.

Initial plugin candidates by POC evidence: Brellor/Internet Archive
(works unmodified), Jyniq/Wikimedia (needs the `origin=*` adaptation —
porting is *adaptation*, not always copy-paste). Everything in Tiers A–C
is excluded from v1.

## 7. Phased plan, effort, risk

| Phase | Work | Effort | Risk |
|---|---|---|---|
| 0 | POC (this report) | done | — |
| 1 | Option-A direct-first + same-source proxied fallback for empty-header sources (demo, headerless admin direct, headerless Stremio finals); emit `directUrl`/`proxyUrl` through `providers.js`, `stremio-media.js`, `stremio.js` enrich, `player.js` fallback swap; tests + smoke | **small–medium** (days) | Low–medium: fallback-latency on doomed HLS directs; URL exposure note |
| 2 | Browser-condition eligibility probe in `streamcheck.js` (ACAO/range/no-header), cached; extends direct-first to header-carrying-but-open CDNs; player has no undo needed | **medium** | Low: probe is additive; failures stay proxied |
| 3 | (Optional) Manifest-only proxy mode for header-gated manifests with open segments | medium | Low–medium: new token mode needs careful tests |
| 4 | Plugin runtime: bundled-plugin manifest + worker sandbox + prefs/Settings UI + Brellor/Jyniq adapters + direct playback path share with Phase 1 | **medium–high** (1–2 wks incl. tests) | Medium–high: third-party code in visitor browser (sandbox/allowlist mandatory); provider churn harder to hotfix when bundled |

Licensing note for Phase 4: Brellor/Jyniq are Nuvio components (MIT);
do not bundle SA7/GPL-3.0-derived provider code into MIT Reelraid without
a license decision.

## 8. What the POC did not prove

- **Cross-IP affinity:** all tests share one egress (this sandbox). The
  mechanism "visitor IP fetches" is sound, but no provider here was shown
  to *require* a residential IP while being browser-open. Unified Streams'
  own data (Vidy `hetka` only from Railway egress; residential proxy for
  HubCloud-class hosts) says the IP-gated set is exactly the
  header/WAF-gated set.
- **Long-form stability:** playback tests ran seconds of media. Full-film
  direct stability (CDN throttling of deep seeks, token expiry mid-film —
  tokens already last 24 h by default, `PROXY_TOKEN_TTL_HOURS`) is untested.
- **Mobile Safari:** native HLS direct playback was not tested (headless
  Chromium only); Safari sends the same browser-forced headers, so Tier A–C
  conclusions transfer, Tier D needs a device check before shipping.
- **Provider churn:** vidrock/vidy/cinejoy endpoints and challenges rotate;
  a bundled plugin needs an update path (redeploy), unlike server scrapers.
- One huge-file seek stall (§4.4) and one `enc-dec.app` timeout (§4.2) are
  recorded as inconclusive/file-specific, not generalized.

## Appendix — POC artifacts and reproduction

Not committed to the repo; kept in the workspace temp area:

- `/tmp/opencode/poc-scraper-plugins.cjs` → `poc-results.json`
  (forbidden headers, API matrix, `getStreams` runs, first playback tests)
- `/tmp/opencode/poc2-data-ab.cjs` → `poc2-results.json`
  (brellor serve playback, Wikimedia `origin=*`, proxied-vs-direct headers)
- `/tmp/opencode/poc3-cdp-bytes.cjs` → `poc3-results.json`
  (CDP wire-byte A/B in §5.2)
- Curl CORS/range probes quoted in §5.3 were run with
  `Origin: https://reelraid.onrender.com`.

Key code references: CSP `server/app.js:12-27`; header allowlist
`server/auth.js:18-29`; token signing `server/auth.js:64-88`; demo/direct
proxy wrapping `server/providers.js:559,619`, embeds `:588`; Stremio signing
`server/stremio-media.js:142-145,374,390`; proxy handler/manifest rewrite
`server/proxy.js:608,728,813`; stream checks `server/streamcheck.js:123`;
player load/failover `public/js/player.js:809,1368-1497`;
Stremio source conversion `public/js/stremio.js:521-548`.
