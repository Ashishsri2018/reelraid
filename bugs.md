# Reelraid — code review: bugs and logic issues

Date: 2026-12-28 · Commit reviewed: `39c404f` · Node v22.23.4

> **Re-audit 2026-12-28 (branch `battery-savings`).** Every finding below was
> re-verified against current HEAD. Fixed since the original review:
> H1, H2, H3, M2–M8, L1, L2, L4, L9, L10, L13, L16a, L16c, L17–L23, L25, L27,
> L30, L31, L33–L39. Fixed in this pass: H4 residual (same-suffix tenants),
> L29 (localhost/mapped-IPv6 + `fc*` false positives), L28 residue
> (`isSafeMediaUrl` whitespace bypass), M1 duplicate detail fetch, L11
> redirect-hop header scoping, L12 (ACAO removed), L15 TMDB null derefs,
> L3 detail negative cache, L5 auth-window expiry, L6 empty-string position,
> L7 empty secret/token file crash, L16b async-transaction guard, L16d CSP
> split, L14 `verified: container-only` label, L24 signal threading,
> L26 subtitle index fallback. Remaining by design/accepted risk:
> L8 legacy bare-UUID cookie migration, L32 32-bit provider-id hashes
> (case-preserving now), L40 legacy `res.text()` fallback (streaming path
> bounded), M1 rate-limit-only mitigation (no eviction/negative cache for
> search/resolve misses). Suite: 126/126.

## Scope and method

All server, frontend, Stremio, proxy, and test files were reviewed:
`server/*.js`, `server/routes/*.js`, `public/js/*.js`, `public/index.html`,
`scripts/seed.js`, `tests/*.test.mjs`, plus `Dockerfile`/`docker-compose.yml`.
The full suite passes at review time: **109/109 tests (~15 s, `npm test`)**,
and every JS file passes `node --check`. Several findings were reproduced
with small Node snippets against the real modules (prototype-keyed sort,
`coarseDomain` signing, unguarded `fetch` calls, TMDB id parsing) rather
than by reading alone.

Severity key: **Critical** = unauthenticated RCE/data loss today ·
**High** = exploitable security flaw or guaranteed data corruption ·
**Medium** = real bug with user-visible failure or invariant violation ·
**Low** = edge case, hardening, or latent hazard.
`[confirmed]` = traced and, where noted, executed. `[suspicious]` = plausible
race/edge case that needs a specific browser or upstream behaviour to fire.

Summary: **0 critical**, **4 high**, **8 medium**, **40 low**
(numbered L1–L40; some combine closely related instances). Fix order:
H1–H4, then M1–M8.

---

## High

### H1. `streamcheck.js` / `waf.js` fetch arbitrary URLs with no SSRF guard `[confirmed]`

- `server/streamcheck.js:143,201`, `server/waf.js:338`
- `performCheck`, `checkManifest`, and `runProbe` call global
  `fetch(url, { redirect: 'follow' })` after only an `http(s):` parse check.
  No `assertPublicUrl` / DNS / IP check exists in these modules (the guard
  lives only in `server/proxy.js`). `redirect: 'follow'` silently follows to
  `http://127.0.0.1/…`, `http://[::1]/…`, or `http://169.254.169.254/…`.
- Reachability: (a) public — `resolveSources` (`server/providers.js:603`)
  runs `checkStream()` for every enabled direct provider on an ordinary
  `GET /api/titles/:slug/sources`; a provider template (or its redirect)
  pointing at loopback/private hosts makes every viewer request SSRF the
  deploy host, and probe details (`finalUrl`, status, classified body
  snippets) are returned to callers. (b) admin — `POST /api/providers/test`
  fetches an arbitrary draft template; `validateTemplate`
  (`server/providers.js:343-368`) checks only scheme + placeholders, so
  `http://169.254.169.254/{tmdb}/…` is accepted and fetched.
- ffprobe is then also aimed at the redirect target (`finalUrl`).
- Fix: route all three fetches through the same manual-redirect +
  `assertPublicUrl` loop as `server/proxy.js:419-475` (extract a shared
  `fetchPublic` helper), inside `checkStream`/`probeEmbed` themselves.

### H2. Proxy DNS check does not pin the validated IP (DNS-rebinding TOCTOU) `[confirmed]`

- `server/proxy.js:291-319,424,438`
- `resolvePublic` does its own `dns.lookup` (cached 30 s) and then discards
  the result; `fetch(current)` re-resolves. Nothing binds the validated
  address to the connection (no custom `lookup`/`Agent`). A hostname serving
  public answers first and private answers second (TTL 0) passes the check
  and connects to `127.0.0.1`/private space. The 30 s cache makes the race
  more reliable, not less. Redirect hops **are** correctly re-checked each
  hop (`assertPublicUrl` + `redirect: 'manual'`, max 6 requests) — each hop
  still has this window.
- Fix: undici dispatcher whose `lookup` returns only pre-validated
  addresses (and verifies the peer), or drop the cross-request cache hit
  and re-validate inside `lookup`.

### H3. Nested HLS tokens reset the 24 h TTL and re-mint `crossHost` forever `[confirmed]`

- `server/proxy.js:380`, `server/stremio-media.js:143`, `server/config.js:83`
- `rewriteNestedUri` always signs with `config.proxyTokenTtlMs` (fresh
  24 h), never capped by the parent token's `exp`. Verified: a parent token
  with ~1 s left produced a nested token with ~24 h left and `x: true`.
  Each manifest hop renews the whole chain while playback continues, so a
  single leaked `{crossHost: true}` token (minted for any browser-supplied
  Stremio URL, `stremio-media.js:143`) becomes a permanent open-proxy
  capability: serve a looping manifest and harvest fresh tokens forever.
  The HMAC itself is sound — the flaw is lifetime/privilege propagation.
- Fix: thread parent `exp` into `rewriteNestedUri`; nested `exp ≤ parent.exp`;
  don't propagate `crossHost` beyond one level without remaining budget.

### H4. `coarseDomain` (last two labels) signs any host under the same public suffix `[confirmed]`

- `server/proxy.js:347-360`
- `nestedHostAllowed` accepts when the last two dot-labels match. Verified
  by execution: parent `https://cdn.example.co.uk/master.m3u8` signs
  `https://evil.co.uk/seg.ts`; parent on `foo.github.io` signs
  `bar.github.io`. Every multi-label public suffix (`co.uk`, `github.io`,
  `amazonaws.com`, `workers.dev`, …) collapses to one bucket, so a manifest
  on shared infrastructure can pull segments/keys from any other tenant —
  defeating the documented "same-site or `PROXY_ALLOW_HOSTS`" invariant
  (AGENTS.md). Downstream `assertPublicUrl` still blocks private IPs, so
  this is open-relay + provider-header leakage, not direct loopback.
- Fix: real public-suffix list, or drop the coarse rule (exact host /
  true subdomain / explicit allowlist only).

---

## Medium

### M1. Unauthenticated TMDB quota burn + unbounded DB growth `[confirmed]`

- `server/routes/api.js:36-51,133-136`, `server/catalog.js:404-431,862-873,926`
- `POST /api/stremio/resolve` (no auth) → `importTmdb` fetches detail, then
  `ensureDetail({force:true})` fetches it **again**, then a season — up to
  3 upstream calls per request. `GET /api/search` upserts up to 24 TMDB
  results per query. Titles/episodes are never evicted. No rate limiting
  exists anywhere in `server/` (server binds `0.0.0.0`, `config.js:68`).
  Any remote client can exhaust the TMDB quota (all users degrade to
  stale/demo data) and grow the DB without bound.
- Fix: per-IP rate limit + in-flight dedupe on both routes, negative-cache
  misses, remove the duplicate detail fetch in `importTmdb`.

### M2. Fatal HLS errors fail over in hidden tabs (AGENTS.md invariant violation) `[confirmed]`

- `public/js/player.js:1459-1469`
- The non-fatal path checks `isPageHidden()` (line 1451); the fatal path
  retries once then calls `failCurrent()` unconditionally. Invariant:
  "Hidden tabs skip … HLS error counting." Background throttling can mark
  the current source failed and auto-switch while the user isn't looking.
- Fix: if hidden, defer (reset counters/clock, re-evaluate on
  `visibilitychange` return), don't `failCurrent` while hidden.

### M3. Unbounded manifest/body buffering despite size caps (memory exhaustion) `[confirmed]`

- `server/proxy.js:563-578`, `server/streamcheck.js:214`
- `proxyHandler` rejects `Content-Length > 8 MiB` and post-checks
  `text.length > 4 MiB`, but reads `await upstream.text()` — the full body
  is buffered **before** either check helps for chunked responses.
  `streamcheck.js:214` does `(await res.text()).slice(0, 262144)` — same
  full-buffer-then-slice pattern (the 32 KiB bound exists only on the WAF
  path via `readBodyLimited`). `AbortSignal.timeout` bounds time, not
  bytes; an upstream can stream gigabytes into memory.
- Fix: stream-read with the existing bounded-reader pattern
  (`readBodyLimited`) and abort past the cap, in both paths.

### M4. `checkManifest` throws on mid-body timeout/reset → whole sources request 500s `[confirmed]`

- `server/streamcheck.js:198-214`, callers `server/providers.js:603`,
  `server/providers.js:633-663`
- The `try/catch` covers only the `fetch` (headers); `await res.text()` at
  line 214 is outside it. Verified with a stubbed body erroring mid-read:
  `checkStream` **throws `TimeoutError`** instead of returning
  `{ok: false}`. `resolveSources` has no try/catch, so one slow direct
  provider 500s the entire public sources response.
- Fix: wrap body reads; classify timeout → `unreachable` detail (mirror
  `waf.js` `readBodyLimited`, which already swallows body errors).

### M5. Reload-restore applies to every SPA navigation in a reloaded tab `[confirmed]`

- `public/js/views.js:53-61,1379`
- `isReloadNavigation()` reads the *document* navigation entry, which
  stays `'reload'` for the tab's lifetime; `pendingRestore` is re-read on
  every `watchView`. Invariant (AGENTS.md): restore "on reload navigation
  only." Reload on ep1 → SPA-click ep2 in the same tab → ep2 snap-restores
  a stored source instead of the sorted-first source.
- Fix: capture the reload flag once at boot into `ctx`, or consume-and-clear
  a module flag after the first `watchView`.

### M6. Prefs change restarts embed playback `[confirmed]`

- `public/js/views.js:2288-2296`, `public/js/player.js:2232-2233`
- Auto-switch fires when `st.position < 1`; for embeds `getState().position`
  is the hidden `<video>` time — always 0 even mid-playback inside the
  iframe. Changing favorites/order in Settings while an embed plays
  restarts it from the new top source, losing iframe position.
- Fix: skip auto-switch when `st.mode === 'embed'` (exposed by the player
  but ignored here).

### M7. Browse "Load more" failure permanently skips a page `[confirmed]`

- `public/js/views.js:727-729,762,790-792`
- Click does `state.page += 1` **before** `load(false)`; success overwrites
  from `data.page`, but the error branch only toasts + `renderMore()`,
  leaving the incremented page. Page-2 failure → retry requests page 3;
  page-2 titles never appear.
- Fix: increment only on success (pass target page into `load`), or
  decrement in the non-reset `catch`.

### M8. Query-string addon tokens kept for manifest, dropped for streams/catalogs `[confirmed]`

- `public/js/stremio.js:136-154` (`normalizeManifestUrl` keeps `?…`;
  `baseFromManifestUrl` does `url.search = ''`), `:262-263,318-323`
- Verified: `https://h/cfg?token=SECRET` → manifest URL keeps the token;
  base (and therefore every stream/catalog URL + provider id) drops it.
  Manifest loads healthy; streams/catalogs then 401. Two addons differing
  only by query token are distinct in storage but share base + provider id,
  conflating favorites. The unused token is also stored verbatim in
  `localStorage`.
- Fix: preserve the search string in `base` (strip only `_rr_retry`), or
  reject/warn on query-bearing manifest URLs at add time.

---

## Low — confirmed

### Server

- **L1. `sort` whitelist bypass via prototype keys → HTTP 500**
  (`server/catalog.js:348-354,381`, `server/routes/api.js:125`).
  `SORTS[sort] || SORTS.popular` on a plain object: `SORTS['__proto__']`
  is `Object.prototype`, `SORTS['constructor']`/`'toString'` are functions.
  Verified by execution — interpolated SQL `ORDER BY [object Object]`
  throws → unauthenticated `GET /api/titles?sort=constructor` reliably
  500s (log spam / DoS noise). Not SQLi (values are fixed strings).
  Fix: `Object.hasOwn(SORTS, sort) ? … : SORTS.popular`, or a `Map`.

- **L2. TMDB failures surface as HTTP 500; success-path JSON parse unwrapped**
  (`server/tmdb.js:25-39`, `server/app.js:79-94`, `server/routes/admin.js:92-103`).
  `TmdbError` carries 429/502/503/504 but the error middleware special-cases
  only `ApiError` and `err.status === 404` → everything else is generic 500.
  `res.json()` at `tmdb.js:39` throws raw `SyntaxError` on non-JSON success
  bodies → 500 instead of the intended 502. Upstream outages are
  misreported as server bugs; retryable failures are indistinguishable.
  Fix: handle `TmdbError` in the middleware (→ 502); wrap `res.json()`.

- **L3. `ensureDetail`/`ensureSeason` can refetch upstream forever; no in-flight dedupe**
  (`server/catalog.js:487-590`).
  `missingRuntime` (movie, no runtime) and `missingSeasons` (series, no
  synced seasons) bypass the freshness check even after `detail_synced_at`
  is updated — a permanently runtime-less TMDB movie or empty-seasons
  series refetches on **every** detail request. `ensureSeason` failures
  leave no negative cache, so a nonexistent season re-hits TMDB each time.
  Concurrent calls duplicate fetches (unlike `collectionSync`).
  Fix: gate `missing*` on freshness / negative-cache timestamp; per-key
  in-flight promise maps.

- **L4. Partial collection sync poisons the 6 h TTL** (`server/catalog.js:256-297`).
  `if (succeeded > 0) setMeta('collections_synced_at', …)` after looping 6
  collections with per-collection try/catch: 1 success + 5 failures marks
  the cache fresh for the full TTL and serves stale/absent rows.
  Fix: set the timestamp only when `errors` is empty, or per-collection.

- **L5. Admin token guessing is unlimited; weak env tokens accepted**
  (`server/routes/admin.js:19-24`, `server/auth.js:99-110`, `server/config.js:61`).
  `POST /api/admin/auth` has no delay/lockout/rate limit, and `ADMIN_TOKEN`
  of any length (`"a"`) is accepted. Generated file tokens are strong
  (18 random bytes); env-set ones are brute-forceable online.
  Fix: minimum length/entropy at startup; backoff on `/auth` failures.

- **L6. Progress/report coercion gaps** (`server/catalog.js:774-829`,
  `server/util.js:46-50`). `toInt(…, 1)` makes the `season === null` check
  dead — `"abc"`, `1.9`, `null`, missing all silently become 1.
  `Number(null)`/`Number("")` = 0 passes position validation. No
  season/episode upper bound or existence check (season 9999 accepted).
  Success response echoes **unclamped** `position`/`duration` while the DB
  stores values clamped to 86400. `addReport` accepts negative
  season/episode; admin resolve-report rejects id `0` but passes `-1` → 404.
  Fix: fallback-`null` validation, finite-number checks, bound against
  known seasons/episodes, return clamped values.

- **L7. Secret/token file creation race; numeric config unvalidated**
  (`server/config.js:30-43,48-58`).
  `loadOrCreate` does `existsSync` → generate → `writeFileSync` without
  `wx`/locking: two processes first-booting on one `DATA_DIR` (server +
  `scripts/seed.js`) can each mint different secrets; last writer wins the
  file while the loser keeps a divergent in-memory secret/token. `0o600`
  isn't applied to pre-existing files. Separately `int()` accepts
  negatives: `AbortSignal.timeout(-1)` throws `RangeError` (every TMDB
  call fails as "504"), out-of-range `PORT` crashes listen.
  Fix: `wx` + re-read on `EEXIST`; `chmod` existing files; range-validate
  port/timeouts.

- **L8. Client-identity cookie is unsigned, forgeable, no `Secure`**
  (`server/auth.js:6,84-97`). Any `/^[a-f0-9-]{16,64}$/` string is honored
  (verified: `"----------------"` matches) without proving the server issued
  it. Whoever learns/guesses an `rr_cid` reads/writes that client's
  watchlist/progress; over HTTP the cookie is sniffable/fixable. Impact is
  limited to anonymous watchlist/progress data.
  Fix: require UUID format, HMAC-sign the cookie, add `Secure` behind TLS.

- **L9. Admin-token source misreported; generated token printed to logs**
  (`server/config.js:48-61`, `server/routes/admin.js:37`,
  `server/index.js:15-16`). `loadOrCreate` returns `generated:false` for
  both env tokens and existing files, so after first boot the overview
  claims "token from environment" when it came from
  `data/admin-token.txt`. First boot also `console.log`s the full token —
  anyone with log access (aggregators, shipped logs) has full admin despite
  the `0o600` file. Fix: track source explicitly; print only the path.

- **L10. `posterSvg` interpolates `year` unescaped; tagline suffix duplicates text**
  (`server/art.js:87,99`). `${year}` is raw while `backdropSvg` (line 138)
  `xmlEscape`s the whole string; with rating and tagline both absent the
  suffix renders "Open Library · Open Library" (verified by execution).
  Needs a non-integer year in the DB (all current producers store ints), so
  latent. Fix: `xmlEscape(year)`; fix suffix logic.

- **L11. Provider `Referer`/`Origin`/`User-Agent` forwarded to every redirect hop and cross-host nested fetch**
  (`server/proxy.js:440-450,380`). `fetchUpstream` spreads provider headers
  on every hop; combined with H4, secret-ish headers leak to arbitrary
  public hosts chosen by the manifest/redirect chain. Names are allowlisted
  (CRLF stripped, 600-char cap — good), but hop-scoping is missing.
  Fix: same-host only for `Referer`/`Origin`.

- **L12. Cached segments served `Cache-Control: public` + `ACAO: *`**
  (`server/proxy.js:119-130,594-599`). Any token holder's browsers/CDNs may
  cache private segments publicly for 1 h **beyond token expiry** (compounds H3).
  Fix: `private, max-age=…` or no-store for token-gated responses.

- **L13. ffprobe probe promise cached forever** (`server/streamcheck.js:17-24`).
  A transient early failure disables probing process-wide; a probe hang
  resolves `available: true` after 5 s. Fix: TTL/re-probe.

- **L14. `codec check is first-stream-only; skipped without ffprobe`**
  (`server/streamcheck.js:52-60,172-186`). `probeCodecs` inspects only the
  first video + first audio stream; without ffprobe the source is accepted
  on content-type alone (incl. `application/octet-stream` by extension)
  yet listed `verified: 'checked'`. Documented behaviour, but the label
  overclaims. Fix: probe all streams; label `container-only` when unprobed.

- **L15. Malformed-upstream derefs** (`server/catalog.js:946-960` null
  `mapped.tmdb_id` unguarded — route 500s; `server/tmdb.js:120-124` null
  episode entry throws; `tmdb.js:137` episode-0 counted but never inserted,
  so counts exceed listed episodes). All need malformed TMDB payloads.
  Fix: null-guard like `searchTitles` (`catalog.js:414`).

- **L16. Misc server/API nits.**
  (a) `listSeasons` poster URL concatenates `${base}/w342…` ignoring
  full-URL paths (`catalog.js:475` vs `93-109`) — broken image if full URLs
  ever reach the DB. (b) `transaction()` (`db.js:171-181`) is not async- or
  nesting-safe (async fn would COMMIT immediately; nested call rolls back
  the outer) — all 4 current call sites are sync/non-nested, latent hazard.
  (c) `createApp({seed})` (`app.js:28-30`) runs `seedProviders()`
  unconditionally — flag only half-controls seeding; no current caller
  passes `false`. (d) CSP parser splits on commas, conflating multiple
  headers with intra-policy commas (`waf.js:70-88`) — classification-only.

### Frontend

- **L17. Partial `createPlayer` throw leaks document listeners** `[suspicious]`
  (`public/js/player.js:2034`, wired from ~1542 under `sig`;
  `public/js/views.js:2124-2135`). `loadSource(preferredStart)` can throw
  (e.g. `new Hls()`); the returned `destroy()` is then unreachable and the
  abort controller is lost, so keydown/visibility handlers keep acting on
  detached DOM. Fix: try/catch init inside `createPlayer` → abort + teardown.

- **L18. Native `<video>` error can fail the wrong (new) source** `[suspicious]`
  (`public/js/player.js:1708-1719`). Handler checks mode/source/`src` but
  captures no load epoch; rapid A→B switch can let A's queued error
  `failCurrent` B. (HLS path is immune via instance guards.)
  Fix: load-epoch counter captured in native handlers.

- **L19. "Buffering…" spinner stuck when paused while buffering** `[confirmed]`
  (`public/js/player.js:1601-1607,1621-1647`). `waiting` shows loading;
  `pause` never calls `setLoading(false)`. Fix: hide spinner in pause handler.

- **L20. Up-next countdown runs in hidden tabs** `[suspicious]`
  (`public/js/player.js:1692-1700`). 1 s interval auto-`goNext()` with no
  visibility check — backgrounding at episode end lands on the next episode.
  Fix: pause countdown while hidden.

- **L21. Unguarded `item.progress.*` can crash home/list renders** `[suspicious]`
  (`public/js/views.js:435-438,2391-2396`; `public/js/ui.js:280` renders
  `NaN%`). Direct property access throws before home mounts its fragment →
  home stuck on spinner. Fix: optional chaining + default percent 0.

- **L22. Empty-string image `src` fetches the page URL** `[confirmed]`
  (`public/js/ui.js:7,20,274` and call sites). `h()` skips
  `null/undefined/false` only; `src: ''` → `setAttribute('src','')`
  resolves to the document URL (spurious HTML fetch + broken image).
  Currently masked because the server always synthesizes a URL.
  Fix: treat `''` as missing for `src`/`poster`; add `onerror` fallback art.

- **L23. Unencoded path params** `[confirmed]` (`public/js/api.js:82,102`).
  `season/${season}` and `admin/reports/${id}/resolve` lack
  `encodeURIComponent` (all siblings encode). Admin-gated, numeric today —
  defense-in-depth. Fix: encode both.

- **L24. Missing cancellation/timeouts** `[confirmed]`
  (`public/js/views.js:805,1199`; `public/js/api.js:38-44`;
  `public/js/app.js:294`). `api.genres()` and the season fetch pass no
  signal (guards prevent wrong renders but requests run to completion);
  `request()` has no timeout and boot `api.config()` passes no signal — a
  server that accepts-but-never-responds leaves the boot spinner forever.
  Fix: thread signals; `AbortSignal.timeout(...)` in `request()`.

- **L25. `openModal().close()` double-fires `onClose`** `[confirmed]`
  (`public/js/ui.js:230-236`). No closed guard; second Escape/backdrop-click
  within the 160 ms removal window re-runs `onClose` + focus restore.
  Fix: `closed` flag.

- **L26. Manual subtitle choice goes stale across sources** `[confirmed]`
  (`public/js/player.js:964-977,1079-1081`). Choice stores index + possibly
  empty lang; matcher falls back to raw index when lang is empty — on a new
  source that index is a different track. Fix: prefer label match; drop
  index fallback when lang is empty.

- **L27. Resume latch set before validity known** `[suspicious]`
  (`public/js/player.js:858-863`). `loadSeekDone = true` precedes
  duration/target checks; a `loadedmetadata` with non-finite duration
  permanently disables resume. Fix: latch only after a valid seek decision.

- **L28. Unsafe URL sinks with no protocol allowlist** `[confirmed absence;
  currently unreachable]` (`public/js/ui.js:13,84`;
  `public/js/player.js:646,1391,1474,1480`; `public/js/app.js:65-75`).
  `h()` `html:` → `innerHTML`; `icon()` interpolates unescaped `size`;
  player assigns `iframe.src`/`video.src`/`a.href` from `currentSource.url`
  unchecked; `navigate()` would `location.href` a `javascript:` URL. All
  current callers pass literals or validated/signed URLs and CSP
  (`frame-src https:`, `img-src … https:`) blocks `javascript:` frames —
  but there is no defence in depth. Fix: scheme allowlist
  (`https:`/`http:`/relative/`blob:`), coerce `icon()` size to a number.

### Stremio / prefs / admin (browser)

- **L29. HTTPS addon/stream URLs to private/loopback hosts accepted**
  `[suspicious, browser-dependent]` (`public/js/stremio.js:115-133`).
  Verified: `https://192.168.1.1:8080/…` and `https://127.0.0.1:1234/…`
  pass `parseAllowedUrl`. Fetches use `credentials: 'omit'` (limits impact),
  but a pasted attacker addon URL still probes LAN services from the
  victim's browser. (Server side is safe: `fetchUpstream`'s guard blocks
  private ranges.) Fix: block private/link-local/reserved IPs + `*.local`.

- **L30. `normalizeResources` is O(n²), uncapped** `[confirmed]`
  (`public/js/stremio.js:179,185`). `entries.some/find` per item over an
  unbounded array — measured 20k entries ≈ 887 ms; a cap-sized (512 KiB)
  malicious manifest can freeze the tab for seconds on "Add".
  Fix: `Set` lookup; cap entries (e.g. 64).

- **L31. Body-read abort/timeout escapes unmapped**
  (`public/js/stremio.js:718`). `return readJsonCapped(res, …)` sits outside
  the retry loop's try/map: a slow-drip body + timeout escapes as raw
  `DOMException TimeoutError`, so catalogs report `code:'error'` for what
  was a timeout and Settings shows the raw browser message.
  Fix: wrap in try/catch → `mapAddonFetchFailure`.

- **L32. 32-bit FNV provider ids + full-URL lowercasing** `[confirmed collision]`
  (`public/js/stremio.js:103-111,318-323,493`). `stremioProviderId`
  lowercases the base before hashing — verified
  `https://h/ConfigABC` ≡ `https://h/configabc` → same id (plus the M8
  query collisions). Distinct addons share favorites; two stream URLs
  colliding on the 8-hex suffix duplicate source ids within one addon.
  Fix: case-preserved hash, ≥64-bit output.

- **L33. `catalogMeta` TMDB id parsing** `[confirmed]`
  (`public/js/stremio.js:926-932`). `Number(raw.moviedb_id ?? raw.tmdb_id)`
  — `??` doesn't fall through on NaN: `{moviedb_id:'tmdb:550', tmdb_id:550}`
  → `tmdbId: null`. Unbounded digits lose precision (`tmdb:999…9` → `1e+23`,
  passes `isInteger`). Fix: try each candidate; require safe positive ints.

- **L34. Quota/blocked `localStorage` reported as "Settings saved."**
  `[confirmed]` (`public/js/prefs.js:143-147`, `public/js/settings.js:441-453`).
  `writePrefs` swallows `setItem` errors and returns prefs as if persisted;
  Save still toasts success. With full/blocked storage, settings apply for
  the page load then silently revert on reload — including loss of all
  configured addon URLs/tokens. Fix: return a persisted flag; error toast
  and keep the modal open on failure.

- **L35. `STREMIO_MAX_ADDONS` (20) not enforced in Add flow** `[confirmed]`
  (`public/js/settings.js:281-326`). The 21st manifest fetches and renders,
  then is silently dropped by the cap in `cleanStoredAddons` on save.
  Fix: check before fetching; show an error status.

- **L36. `toggleFavoriteProvider` bypasses validation/cap** `[confirmed]`
  (`public/js/prefs.js:166-174`). Pushes any non-empty lowercased string;
  verified `('BAD ID!')` → `['bad id!']`, which `normalizePrefs` then drops
  on save — the star appears toggled but the favorite silently vanishes.
  Fix: validate with `PROVIDER_ID_RE`, dedupe, cap inside the toggle.

- **L37. `refreshData()` swallows failures → dead buttons, stale UI**
  `[confirmed]` (`public/js/admin.js:166-186` + callers at 347-363, 499-514,
  591-596, 839-848, 936-942, 1050-1059). Callers disable their button before
  the mutation and rely on the post-success re-render to replace it; a
  failed refresh never re-renders and the `catch` re-enable paths never
  run — e.g. deleted provider still shown, import stuck on "Importing…".
  Fix: return success/rethrow; re-enable in `finally`.

- **L38. 4096-char URL cap exists server-side only** `[confirmed]`
  (`server/stremio-media.js:17,59` vs `public/js/stremio.js:120-133`).
  Long signed CDN URLs accepted client-side are dropped per-item
  server-side ("Invalid stream link.") with no surfaced reason.
  Fix: align limits (raise server cap, e.g. 8192, or enforce client-side).

- **L39. `fetchStreamsFromAddon` defaults to no timeout** `[suspicious]`
  (`public/js/stremio.js:753`). Omitting `signal` hangs indefinitely;
  the sole current caller always passes the shared deadline
  (`views.js:1925-1948`), so impact is latent. Fix: sane default timeout
  or document `signal` as required.

- **L40. Non-streaming `readJsonCapped` fallback measures size after full load**
  `[suspicious]` (`public/js/stremio.js:602-606`). `res.text()` awaited
  first, byte check after — only bites fake/legacy responses lacking
  `getReader`. Fix: drop the fallback or check declared length first.

---

## Checked and OK

- **SQL injection:** all queries use bound parameters; `browse` ordering is
  a fixed whitelist (L1 is the only escape, and it is not injectable);
  `LIKE` escapes `\ % _`; `json_each` genre filters are bound.
  **Path traversal:** `/api/art` id is used only for a DB lookup;
  static/`sendFile` paths are fixed constants.
- **Proxy core:** HMAC verify is sound (`timingSafeEqual` with
  unequal-length burn, 8192-char cap, expiry enforced, headers re-sanitized
  — CRLF rejected). Encoded/obfuscated hosts (`0x7f000001`, `2130706433`,
  `127.1`, trailing-dot, mapped IPv6…) all normalize via WHATWG `URL` and
  are blocked. Redirects: manual mode, per-hop re-validation, 6-request
  cap verified by tests. Header injection: none found. HLS rewriting
  (relative/absolute/key/map/part/preload-hint, query-string keys) verified
  correct, including protocol-relative URLs. Segment/tail caches: budget,
  LRU, TTL, and header-keyed isolation verified; eviction accounting correct.
- **Auth mechanics:** admin router applies `requireAdmin` after `/auth`
  with no bypass (case/slash variants fall through to 404); `safeEqual`
  timing-safe incl. empty-buffer edge; unknown errors return generic 500
  with stack server-side only.
- **FFprobe invocation:** `execFile` arg array (no shell), dash-leading
  option injection unreachable; `maxBuffer`/timeout/`SIGKILL` set.
- **WAF classification** (`waf.js:104-266`): pure functions; frame-header
  logic matches tests; adversarial bodies bounded (worst observed 194 ms,
  no catastrophic backtracking).
- **Frontend XSS surface:** no `innerHTML` with untrusted data anywhere in
  `public/js` (text nodes/`textContent` throughout; `html:` used once with
  a static string at `app.js:232`); storage access is try/catch-guarded for
  private mode/quota; player passes `{signal}` correctly (verified in
  headless Chrome: bare form leaks, wrapped form is removed).
- **Player invariants hold** except M2/M5/M6 above: single-click never
  pauses; Space/K/MediaSession pause paths; menus close on
  outside-pointerdown/Escape/selection and block idle-hide; stall watchdog
  and non-fatal counting skip hidden tabs **and** reset on return;
  `retryAll` preserves resume position.
- **Stremio:** retry behaviour matches AGENTS.md exactly (max 3 attempts,
  180/420 ms, `_rr_retry` cache-bust, network-only, fail-fast otherwise —
  test-covered); credentials-in-URL rejected; `credentials: 'omit'` on
  addon fetches; no torrents/`externalUrl` playable; server resolver
  rejects credentialed URLs; `enrichStremioSources` batching (20,
  concurrency-4, 9 s/item incl. chain, 384 KiB cap, 60 s cache) sound.
  Admin token lives in `sessionStorage`, removed on sign-out/401, stored
  only after successful auth. `index.html`: no inline scripts/handlers.
- **Intentional behaviours confirmed by tests (not bugs):** nonexistent
  season → `200 {episodes: []}`; Continue Watching picks the latest
  unfinished episode row; `stremio_enabled` default-off addons.
- **Hygiene:** no empty `catch` blocks, no TODO/FIXME, no `eval`/
  `new Function`/`document.write`, `.env`/`data/` gitignored and untracked,
  Docker runs as non-root `node` with ffprobe installed.
