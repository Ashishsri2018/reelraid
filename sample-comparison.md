# Sample-site audit → ReelRaid improvements

Sources in `/workspaces/sample/`: LibreTV, MoonTVPlus, p-stream, 101movies,
AIOStreams, Jellyfin (backend only), Streama. ReelRaid already leads on:
signed-proxy/SSRF-IP-pinning (`server/proxy.js:420`), ffprobe codec gate,
transport failover chain, trailer modal, CW with 95%-finished + next-ep
rollover (`server/catalog.js:708`), admin provider tests. Gaps below are
what those sites have that ReelRaid lacks. Effort: S/M/L.

## P0 — quick wins

- **Rankings/browse depth** — TMDB-discover-backed page: genre × decade/year
  × type (`sample/101movies/src/pages/Rankings.ts`). Current browse is only
  over the locally synced pool, no year filter.
- **Person pages** — cast is name-strings only (`titles.cast_members`);
  store TMDB person ids, add `/person/:id` filmography (all samples).
- **Dedicated Next Up rail** + 5% minimum-resume discard (Jellyfin
  `ServerConfiguration.cs:133`); ReelRaid folds next-ep into CW silently.
- **TMDB collections + real recommendations** — "Part of the X Collection"
  row; replace genre-only `similarTitles` (`server/catalog.js:734`) with
  TMDB `recommendations`.
- **Skip intro/outro marks** — local per-season manual marks, tail-anchored
  ending, colored progress band (`101movies/SkipSegments.ts`,
  `libretv/skip-marks.ts`); optional auto-skip.
- **External-player handoff** — VLC/mpv/PotPlayer/etc. buttons opening the
  signed proxy URL (`moontvplus/src/app/play/page.tsx`); bypasses browser
  codec limits for free. Gate like direct playback.
- **Local subtitle file picker** — user picks `.ass/.ssa/.srt/...`, client
  converts to VTT track (`moontvplus/subtitle-converter.ts`); JASSUB/PGS
  renderers optional later. Complements `s:1` sidecars.
- **Playback-speed menu** — `playbackRate` is restored (`player.js:1196`)
  but has no UI. Add 0.5–2× menu.
- **PWA manifest + OG cards** — installable manifest (no SW needed);
  `og:image` redirect to TMDB backdrop (`101movies/ogCard.ts` lite version).

## P1 — medium, high value

- **Cross-device sync without accounts** — biggest gap: cookie identity
  loses watchlist/progress/prefs on a new browser/device. Adopt
  101movies' 4-digit pairing code (`src/sync.ts`) simplified: second
  cookie aliases the same server profile in existing SQLite; merge rules
  for progress/watchlist; prefs opt-in (MoonTVPlus local-settings-sync
  allowlist pattern). No passwords/accounts needed.
- **External subtitle search by TMDB/IMDb** — parallel Wyzie/OpenSubtitles/
  etc. server-proxied into the existing `s:1` pipeline
  (`p-stream/src/utils/externalSubtitles/`). Biggest caption gap for
  embeds/streams with no sidecars.
- **Stremio stream intelligence (browser-side only, from AIOStreams)** —
  release-name parser beyond crude `detectQuality` (`stremio.js:1037`):
  resolution/codec/audio/lang/tags; dedupe by parsed release identity and
  merge duplicate subtitles/languages into the winner as failover variants
  (now URL-only, `stremio.js:1103`); verify title/year/episode against
  TMDB metadata; show per-addon removal reasons ("dropped: wrong year");
  filter/sort presets + early-exit tiered fetching in prefs.
- **User ratings + taste rail** — cookie-keyed 1–5★ ratings; genre weights
  from ratings/watchlist/progress → "For You" home rail (`p-stream`
  personalRecommendations). Trakt/Simkl export later, optional.
- **Admin ops** — provider health circuit-breaker: repeated `checkStream`
  failures auto-disable direct providers with ladder + manual restore
  (`libretv/store.ts`); validate-before-save probes (TMDB key, proxy
  reachability) beside existing provider Test; provider-pack import/export.
- **HLS lead-ad stripping** — server-side in existing manifest rewrite:
  drop short first `DISCONTINUITY` group when structurally unlike others
  (median guard) (`libretv/m3u8.ts`). Only if sources actually splice ads.
- **New-episode detection** — scheduled TMDB re-check of watchlisted series
  → "new episode" rail/badge (MoonTVPlus cron pattern); WebPush optional.
- **HLS download** — client-side segment-merge download for HLS sources;
  today `dl=1` covers progressive only. No server-side media storage.
- **Audio transcode-to-AAC (Streama)** — optional async job converting
  ffprobe-rejected direct streams (AC3/EAC3/DTS) instead of failing;
  docker already ships ffmpeg. Egress/storage cost — only if needed.

## P2 — niche, adopt only on demand

- **AppleCMS/MacCMS provider kind** (LibreTV + 101movies converge):
  operator-configured `api.php/provide/vod` sites as a new direct-provider
  kind covering non-TMDB titles. Transformative coverage, but new scraping/
  SSRF surface — admin-supplied sites only (no built-ins, per invariants),
  off by default. Biggest scope decision here.
- **Watch party** — small WebSocket room on own server (Streama pattern);
  needs room identity/moderation anonymous ReelRaid lacks.
- **Danmaku** — needs separately hosted danmu_api; anime-only value.
- **Live IPTV** (M3U + EPG) — new domain, separate proxy scoping.
- **Seek-preview thumbnails** — only via provider storyboard VTT;
  WebCodecs frame interception is ~3k lines fragile code.
- **Android TV shell** — WebView wrapper + D-pad focus, only if TV-bound.
- **Bangumi seasonal calendar** — anime rail, niche.

## Explicitly not adopted

- **Server-side AIOStreams aggregator / debrid / torrent+Usenet builtins /
  byte-relay proxy** — inverts browser-only-addons, consent-before-media,
  and 5 GB egress invariants; puts debrid credentials in operator custody.
  Browser-side pipeline subset (P1) captures most value.
- **Accounts/multi-user/profiles/LDAP** (Streama, MoonTVPlus, p-stream
  encrypted accounts) — product pivot; pairing-code sync covers the pain.
- **Jellyfin/Streama local-file library, transcoding/DVR, tuners** —
  ReelRaid stores no media by design.
- **Eval-based source scripts** (`new Function`, MoonTVPlus) — breaks
  `script-src 'self'` CSP and the allowlisted-header model.
- **Vendoring sample code** — LibreTV is AGPL-3.0; ReelRaid is MIT.
  Reimplement ideas clean-room. `@p-stream/providers` is external/closed.
- **Upscaler/HDR/surround/AI chat** — GPU/battery cost, CORS-taint and
  API-key/SSRF surface, flashy over useful for a personal instance.
