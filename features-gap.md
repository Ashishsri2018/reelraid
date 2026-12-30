# Feature gaps (backlog)

Ideas from comparing LibreTV, MoonTVPlus, p-stream, 101movies, AIOStreams, Jellyfin, Streama. Shipped behavior lives in the other docs; this file is only what's missing. Effort S/M/L.

## P0 — quick wins

- **Rankings page** (S): TMDB-discover browse by genre × year/decade × type with a year filter (today's browse only covers the synced pool).
- **Person pages** (M): store TMDB person ids (cast is name-only today), add `/person/:id` filmography.
- **Next Up rail** (S): dedicated rail + discard resumes under 5% (today next-episode folds silently into Continue Watching).
- **Real recommendations** (S): TMDB `recommendations` + collections rows instead of genre-only similar titles.
- **Skip intro/outro** (M): per-season manual marks, tail-anchored ending, colored progress band.
- **External player handoff** (S): VLC/mpv buttons opening the signed proxy URL, gated like direct playback.
- **Local subtitle picker** (S): user-chosen `.ass/.srt/...` converted client-side to a VTT track.
- **Playback-speed menu** (S): `playbackRate` is restored but has no UI; add 0.5–2×.
- **PWA/OG cards** (S): installable manifest; `og:image` from TMDB backdrop.

## P1 — medium, high value

- **Cross-device sync without accounts** (M) — biggest gap: cookie identity loses lists/progress/prefs on a new browser. Pairing-code alias to the same server profile (no passwords), merge rules for progress/watchlist, opt-in prefs.
- **External subtitle search** (M): Wyzie/OpenSubtitles etc. proxied into the existing subtitle pipeline (biggest caption gap for embeds).
- **Stremio stream intelligence** (M): release-name parsing (resolution/codec/audio/lang), dedupe by release identity merging subtitles, title/year checks with per-addon drop reasons, filter/sort presets.
- **User ratings + "For You" rail** (M): cookie-keyed 1–5★ ratings driving genre weights.
- **Admin ops** (M): provider health circuit-breaker (auto-disable repeat failures), validate-before-save probes, provider-pack import/export.
- **HLS lead-ad stripping** (M): drop structurally-anomalous first ad group during manifest rewrite — only if sources actually splice ads.
- **New-episode detection** (M): scheduled TMDB re-check of watchlisted series → badge/rail.
- **HLS download** (M): client-side segment-merge download (today downloads cover progressive files only).
- **Audio transcode to AAC** (L): async job for ffprobe-rejected AC3/EAC3/DTS directs; egress/storage cost, only if needed.

## P2 — niche, on demand only

- AppleCMS/MacCMS provider kind (admin-configured sites only; new SSRF surface) · watch party (WebSocket rooms) · danmaku (needs separate danmu_api) · live IPTV (new domain) · seek-preview thumbnails (provider storyboard VTT only) · Android TV shell · Bangumi seasonal calendar.

## Explicitly not adopted

- Server-side aggregator/debrid/torrent builtins or byte-relay proxy (breaks browser-only addons, consent-before-media, egress budget).
- Accounts/multi-user/LDAP (product pivot; pairing sync covers the pain).
- Local-file library/transcoding/DVR/tuners (Reelraid stores no media).
- Eval-based source scripts (`new Function`) — breaks CSP and the header allowlist.
- Vendored sample code (LibreTV is AGPL-3.0; Reelraid is MIT) — reimplement clean-room.
- Upscalers/HDR/AI chat (GPU/battery/API-key surface over usefulness for a personal instance).
