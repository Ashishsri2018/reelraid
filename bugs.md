# Reelraid — open bugs and residuals

Last re-audited: 2026-12-29 (branch `main`, suite 196/196).
Fixed entries from the original review have been removed from this file;
git history retains them. What remains below is still open (mostly partial
fixes / accepted risks).

Severity key: **High** = exploitable security flaw or guaranteed data
corruption · **Medium** = real bug with user-visible failure or invariant
violation · **Low** = edge case, hardening, or latent hazard.

Summary: **0 critical**, **0 high**, **1 medium** (M1 residual),
**6 low** (L5, L6, L8, L28, L32, L40 residuals).

---

## Medium — residual

### M1 (residual). Unauthenticated TMDB quota burn + unbounded DB growth `[confirmed]`

- `server/routes/api.js`, `server/catalog.js` (`searchTitles`, `resolveStremioTitle`)
- Per-IP rate limits now exist on both routes and the duplicate detail
  fetch in `importTmdb` is gone (fixed in the 2026-12-28 pass); failed
  `POST /api/stremio/resolve` calls now negative-cache definitive 404
  misses in memory for 5 minutes (bounded to 512 keys, transient errors
  stay retryable). Still open: `GET /api/search` upserts up to 24 TMDB
  results per query with no eviction anywhere, so a remote client can grow
  the DB without bound and burn quota at the limited rate.
- Remaining fix: bound/evict imported rows.

---

## Low — residuals

- **L5 (residual). Weak env admin tokens still accepted**
  (`server/config.js`, `server/routes/admin.js`). Guessing is now
  backoff-limited (429 after 3 failures/IP, window expiry fixed), but an
  env `ADMIN_TOKEN` shorter than 8 chars only logs a warning and is
  accepted; generated file tokens are strong (18 random bytes).

- **L6 (residual). No season/episode existence check**
  (`server/catalog.js`). Strict validation, bounds (season ≤500,
  episode ≤10000), clamped echo, and empty-string rejection are fixed.
  A nonexistent season/episode (e.g. S500E9999 on a 2-episode demo title)
  is still accepted and stored as progress.

- **L8 (residual). Legacy unsigned `rr_cid` accepted once**
  (`server/auth.js`). New cookies are HMAC-signed UUIDs (`Secure` behind
  HTTPS); a bare unsigned UUID is still honored once and upgraded, so
  knowledge of a UUID alone suffices without the signature. Plain-HTTP
  cookies carry no `Secure`.

- **L28 (residual). `h()` `html:` assigns raw `innerHTML`** (`public/js/ui.js`).
  `isSafeMediaUrl` strips C0 controls/space, `h()` now filters
  `href`/`src`/`poster` through `isSafeMediaUrl` (dropping empty/unsafe
  values), `reloadEmbed()` fails the source with `failCurrent('unsafe
  source URL')` instead of assigning an unsafe `iframe.src`, `icon()` size
  is coerced, and `navigate()` drops non-http(s) cross-origin targets.
  Remaining: `h()` `html:` assigns raw `innerHTML` (one static caller in
  `app.js`).

- **L32 (residual). 32-bit FNV provider ids**
  (`public/js/stremio.js:103-111,375-378,555`). Lowercasing collision is
  fixed (hashing is case-preserved), but `fnv1a` is still 32-bit / 8 hex
  for both provider ids and per-stream source ids, so ~2^16-scale
  collisions remain possible. A ≥64-bit hash would close it.

- **L40 (residual). Legacy `res.text()` fallback buffers before measuring**
  (`public/js/stremio.js` `readJsonCapped`). The streaming path counts
  bytes incrementally and the declared `Content-Length` pre-check covers
  all paths, but a response without `getReader` (fake/legacy) is still
  fully buffered by `res.text()` before rejection. Real fetch responses
  always stream.

---

## Checked and OK

Carried over from the original review; re-verified 2026-12-29.

- **SQL injection:** all queries use bound parameters; `browse` ordering is
  a fixed whitelist (L1 is the only escape, and it is not injectable);
  `LIKE` escapes `\ % _`; `json_each` genre filters are bound.
  **Path traversal:** `/api/art` id is used only for a DB lookup;
  static/`sendFile` paths are fixed constants.
- **Proxy core:** HMAC verify is sound (`timingSafeEqual` with
  unequal-length burn, 24576-char cap, expiry enforced, headers re-sanitized
  — C0 controls stripped). Encoded/obfuscated hosts (`0x7f000001`, `2130706433`,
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
  option injection unreachable; `maxBuffer`/timeout/`SIGKILL` set; the
  target URL is last and ffprobe now runs behind a per-probe authenticated
  loopback proxy so its own redirects/HLS child fetches stay SSRF-guarded.
- **WAF classification** (`waf.js`): pure functions; frame-header logic
  matches tests; adversarial bodies bounded (worst observed 194 ms,
  no catastrophic backtracking).
- **Frontend XSS surface:** no `innerHTML` with untrusted data anywhere in
  `public/js` (text nodes/`textContent` throughout; `html:` used once with
  a static string in `app.js`); storage access is try/catch-guarded for
  private mode/quota; player passes `{signal}` correctly (verified in
  headless Chrome: bare form leaks, wrapped form is removed).
- **Player invariants hold:** single-click never pauses; Space/K/MediaSession
  pause paths; menus close on outside-pointerdown/Escape/selection and
  block idle-hide; stall watchdog and non-fatal counting skip hidden tabs
  **and** reset on return; `retryAll` preserves resume position;
  hidden tabs — including fatal HLS errors, the up-next countdown, and
  reload-restore — behave per AGENTS.md.
- **Stremio:** retry behaviour matches AGENTS.md exactly (max 3 attempts,
  180/420 ms, `_rr_retry` cache-bust, network-only, fail-fast otherwise —
  test-covered); credentials-in-URL rejected; `credentials: 'omit'` on
  addon fetches; no torrents/`externalUrl` playable; server resolver
  rejects credentialed URLs; `enrichStremioSources` batching (20 items /
  96 KiB serialized request body, concurrency-2, 9 s/item incl. chain,
  384 KiB cap, 60 s cache) sound, and per-addon timeout is the single
  fetch deadline (`timeoutMs: 0` lets configured timeouts exceed 15 s).
  `/api/stremio/proxy` is rate-limited 120/min and `embedProbe=1` 30/min
  (non-probe source requests unaffected). Admin token lives in
  `sessionStorage`, removed on sign-out/401, stored
  only after successful auth. `index.html`: no inline scripts/handlers.
- **Provider admin collision:** creating a provider without an explicit id
  whose derived id already exists is rejected with HTTP 409 `conflict`
  instead of overwriting the existing row; explicit-id update/upsert
  semantics are unchanged.
- **Billboard rotation:** hover and focus pause rotation independently and
  rotation resumes only when neither is active.
- **Intentional behaviours confirmed by tests (not bugs):** nonexistent
  season → `200 {episodes: []}`; Continue Watching picks the latest
  unfinished episode row; `stremio_enabled` default-off addons.
- **Hygiene:** no empty `catch` blocks, no TODO/FIXME, no `eval`/
  `new Function`/`document.write`, `.env`/`data/` gitignored and untracked,
  Docker runs as non-root `node` with ffprobe installed.
