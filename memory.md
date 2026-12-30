# Memory

Session log (condensed). Current contracts: `architecture.md`, `README.md`, `configuration.md`, `providers.md`, `api.md`, `known-issues.md`.

## 2026-12-28

- **Stremio addons** — Browser-only addons (`public/js/stremio.js`), off by default; home takeover with per-addon watch menus (`stremio-<fnv8>` favorites); server resolves ids only (`/api/stremio/resolve`). Link prep (`server/stremio-media.js`, `/api/stremio/proxy`) signs direct media without fetching, resolves known pages (PenguPlay/PixelDrain/HubCloud/HubDrive) behind SSRF guards; batches ≤20, concurrency 4→2.
- **Player lifecycle** — Click never pauses (dblclick fullscreen); hidden tabs skip watchdog/error counting and resume browser-paused video; 20 s stall watchdog + 4-error HLS cutoff; reload-only restore (`rr_watch_source_v1:…`, incl. late Stremio); **Try again** keeps resume; manual picks `{gesture: true}`.
- **Approval-gated direct playback** — Header-free sources get `directUrl` behind per-tab **Play direct** consent (superseded by manifest-only/promoted full proxy, see 2026-12-29/30). Scraper-plugin POC proved direct = 0 Reelraid bytes; plugins deferred ([feasibility report](feasibility-client-scraper-plugins.md)).
- **Performance** — Lazy player/admin/settings/HLS; single inlined CSS shell (esbuild `dist/public/`, Docker); gzip/ETag/304, boot prefetch, SWR caches (home 15 s, Stremio 60 s); no smooth-scroll/snap/content-visibility. PageSpeed mobile 55→78.
- **Security audit fixes** — SSRF/DNS/redirect hardening, token caps, CSP split, auth backoff, strict config parsing; residual notes under Open notes.

## 2026-12-29

- **TMDB home fallback** — Demo catalog removed; per-section sync with TTL/dedupe/backoff; no TMDB → empty home + guidance; Stremio takeover suppresses home/list fetches, fallback loads lazily.
- **Formats/codec gate** — `server/dash.js` bounded MPD rewriter (static single-Period VOD only); exact kinds `hls|dash|mp4|webm|mkv|mov`; ffprobe codec gate with loopback proxy; lazy dash.js; codec failures skip transport retries.
- **Manifest-only proxy** — `m:1` tokens (rejected on path proxy); chain direct → manifest-only → full proxy prompt; per-source fallback marks reset on pick/retry/failover.
- **Stremio maturity** — Dual-prefix fallback, partial-batch enrichment, stored-addon repair, subtitle sidecars (`s:1` WebVTT), catalog extras/paging, generic-id fallback (`tvdb:` via TMDB), Settings refresh/edit preserving Enabled.
- **Watch UI** — `createMenuSelect` everywhere; subtitle grouping via `subtitleLanguageSummary`; underbar behind **More actions**; `clampMenuLeft`; admin links new-tab.
- **Cache-bust rule** — Shared `?v=` on entry + all imports; bump on module changes (enforced by build test).

## 2026-12-30

- **Watch fixes** — Removed auto-consent timer (full proxy prompts, Cancel/Escape fails over); gesture-immediate manual picks; clamped menus; grouped subtitle counts.
- **Stremio UX** — Settings icons/mobile layout, new addons auto-enable when master on; genre-menu rule (declared `All` only, else manifest default/first real); expandable rows with in-place paging; anime catalog types (`anime*` keep meta movie/series); generic ids fallback-only.
- **Title/episodes** — Cast backfill (`cast_members`, top 10); long seasons get a measured 10-row inner scroll.
- **Logic-audit fixes** — Tier-1/2 findings closed (cross-season next-ep, CW grouping, DASH template/BaseURL edge cases, path-token class `b:1`, saver/player lifecycle, admin abort sequencing, SWR poisoning, SRT sidecars). Regression tests added.
- **Docs** — `AGENTS.md` reduced to rules; README rewritten human-friendly, technical reference split into `configuration.md`/`providers.md`/`api.md`; all docs condensed and deduplicated (this pass).

## Open notes

- No push/deploy unless requested. Latest release stamp in `public/index.html` (`?v=`).
- Accepted residuals: unauthenticated TMDB quota/DB growth, weak env admin token, no season/episode existence check, legacy unsigned cookie, 32-bit FNV ids, legacy `res.text()` fallback.
- Limits: DASH VOD/single-Period/unencrypted only; dashjs audit high deferred; `.m3u8` subtitle sidecars dropped (`.srt` kept, converted by `s:1`); ID-less MAL/Kitsu lacks title+year fallback; stored addons need Settings Refresh for newer types/defaults.
- Deferred: browser eligibility probe + scraper plugins (see feasibility report); Unified Streams intermittent CORS unconfirmed.
