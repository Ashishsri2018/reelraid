# Feasibility: client-side scraper plugins + avoiding the media proxy

> Status: POC done 2026-12-28. Direct playback + manifest-only + full-proxy prompt shipped (see [api.md](api.md)); plugin runtime **not** built. Unverified-license fleets (Nuvio/Vega "MIT") must have LICENSE confirmed before any reuse; POC hard-coded a TMDB key — never ship that.

## Verdict

- **Plugins: narrowly feasible.** A sandboxed, default-off, bundled worker runtime is buildable, but only CORS-open fleets qualify: Archive/Brellor and Wikimedia/Jyniq (`origin=*`). Vidy, Cinejoy, VidRock, Vidlink fail CORS and/or need `Origin`/`Referer`/`UA`/`Cookie` headers JavaScript cannot spoof (browser substitutes its own; cookies dropped).
- **Avoiding the proxy: proven.** Direct playback used 0 server bytes (Archive MP4, Unified HLS, Wikimedia WebM, PixelDrain) vs 4.3–4.6 MB for a proxied seek+play window. Shipped as consent-gated direct → manifest-only → prompted full proxy.

## Evidence (headless Chrome POC, 2026-12-28)

- Forbidden headers (`Origin`, `Referer`, `User-Agent`, `Cookie`, custom) could not be spoofed; `Cookie` was dropped.
- APIs: archive.org / TMDB / wing.st returned CORS `*`; vidrock, vidy, cinejoy, vidlink blocked (403/timeout/no ACAO). `getStreams()`: Brellor/TMDB 10331 → 9 streams unmodified; Evyrith/Rynara/Fendrix on 550 → 0 (CORS).
- Direct playback worked for Tier-D clean sources (Archive MP4 incl. seek, HLS with ACAO `*`, Wikimedia WebM, PixelDrain ranged 206); huge-file deep seeks stalled (~16 s, state 1 — not CORS).

## Not proved

- Cross-IP affinity (single egress; no IP-bound provider shown reachable from a browser).
- Long-form direct playback, mobile Safari native HLS direct, provider churn (bundled plugins need redeploys).

## If plugins are ever built

Same-origin bundled worker (`script-src 'self'`), default-off in `rr_prefs_v1`, allowlisted hosts, 60 s default timeout, no DOM/storage/credentials; output feeds the existing direct/proxy transport. Candidates: Brellor/Archive, Jyniq/Wikimedia only. Exclude header/WAF-gated fleets (Vidy, Cinejoy, VidRock, Vidlink, NetMirror, Showbox). No GPL-3.0 (SA7) code in MIT Reelraid.

Repro artifacts (uncommitted): `/tmp/opencode/poc*.cjs` → `poc*-results.json`.
