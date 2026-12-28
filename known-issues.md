# Known issues

Caveats around the seeded free embed providers and the hosting setup. Each was observed while building and testing Reelraid; none are fixed in code because they come from third-party sites or the free hosting tier.

## Embed providers — general behavior

- **Embed providers cannot be checked server-side.** Their pages run third-party scripts inside an iframe. `/api/titles/:slug/sources` can only verify that the URL template filled; it cannot prove the player will stream. A provider can be listed and still fail in the browser.
- **Embeds need a TMDB id.** Demo titles have no TMDB/IMDb id, so all seeded embed providers are skipped for them with `needs a TMDB id`. Demo titles only show their direct Open Library streams. Titles imported/browsed through TMDB get the 12 embed sources.
- **Free embed domains move and die often.** If a provider stops playing, update its template in Admin → Providers or disable the row. Seeding is once per database (meta marker `default_embed_providers_v1`), so disabled, edited, or deleted rows stay that way across restarts.
- **Some players require a click before video starts.** The iframe can load cleanly and still show only a play button or a server-selection screen; autoplay is not guaranteed.
- **Headless testing understates real playback.** A normal desktop browser user-agent was required for some players (e.g. VidFast returned a 403 `X-Frame-Options: SAMEORIGIN` page to Chrome's `HeadlessChrome` user-agent but loaded normally with a standard browser UA). Real browsers may also get different ads or geo-blocks.

## Viewer preferences, failover and controls

- **Auto-switch cannot see inside cross-origin embeds.** The player's error overlay, automatic failover, "Try next source" and "Try again" apply to direct MP4/HLS sources played in the `<video>` element. An embed iframe that loads but shows an ad wall, a broken player or a "not found" page never fires a `<video>` error, so the viewer has to pick another provider from the watch-page dropdown. Favorite providers still sort to the top and load first.
- **Seeded embed providers carry no language or subtitle tags.** `language` and `subtitleLanguages` are admin-declared metadata, not probed from streams. All 12 seeded embeds default to `''` / `[]`; until an admin tags them in Admin → Providers, a language or subtitle preference has nothing to match on embeds, so the server order is kept and the watch page shows fallback notes ("No English stream is offered — playing what the server has.", etc.). The built-in Open Library provider is fixed at `language: 'en'` and no subtitle tags.
- **Resolution list vs source quality values.** The settings dialog offers Auto, 1080p, 720p, 480p and 360p. Demo Open Library sources are labeled 872p and 240p, so choosing 720p/480p/360p on a demo title shows "No … source is offered — playing the best available." A saved custom value such as `240p` (valid in storage, shown in the settings dialog as "240p (custom)") matches the 240p demo stream. Matching is an exact string compare against the source's quality label.
- **HLS subtitle selection only covers hls.js tracks.** `subtitleLanguage: 'off'` disables selectable tracks and a code selects the first matching `lang` in the manifest after `MANIFEST_PARSED`. Native HLS playback (Safari/iOS) and embedded players use their own subtitle controls. The demo direct MP4s expose no subtitle tracks.
- **Preferences are per browser.** `rr_prefs_v1` lives in `localStorage`; it is not tied to the `rr_cid` cookie, does not sync across devices, and is lost when site data is cleared. Watch-page star toggles and favorite ordering depend only on the provider id, not on the title.
- **Embed favorites mark all sources from that provider.** Favoriting Open Library stars both demo rows (872p and 240p), with resolution/language preferences breaking the tie. The same applies to any provider with multiple sources.
- **Admin memory reflects the host or cgroup, whichever is tighter.** On Render the container may see host RAM when no finite cgroup limit is exposed ("No cgroup cap — host RAM applies"); the cards show the effective scope in their hint. Memory is sampled live on each overview request, not graphed over time.
- **Paused controls stay up by design.** The player only enters the idle (hidden-controls) state after 4 s of active playback; paused and failed players keep controls visible so "Play" is always one click away.

## Per-provider caveats

| id | caveat |
|---|---|
| `vidfast` | Played movie and series HLS in testing; rejected Chrome's headless user-agent with a 403 `X-Frame-Options` response. |
| `vidnest` | Played movie and series HLS; emits console errors about a sub-frame and a 403 resource, video still loaded. |
| `vidrift` | Played movie and series via MP4/HLS. |
| `vidcine` | Played movie and series HLS. |
| `cinezo` | Played movie and series HLS; some side fetches returned 403. |
| `vidcore` | Loaded streams, but pulls an extra ad frame (`1xbet-official.wiki`) alongside the player iframe. |
| `vidy` | Loaded 1080p HLS; redirects `vidy.st` to `www.vidy.st`. |
| `videm` | Autoplayed movie and series HLS; `videm.cc` redirects to `videm.buzz` inside the frame, and direct requests to `videm.buzz` returned 403. |
| `vidbolt` | Needed a click in testing; after the click the player loaded HLS from `api.vidbolt.cymru`. |
| `vidsrc` | Current primary domain `vidsrc.sh` (mirrors: `vsembed.ru`, `vsembed.su`, `vidsrc2.ru`, `vidsrc.ir`, `vidsrc.to`). Player loads inside a nested iframe (`stellarconductornexus.com`) and shows ads/tracker frames (`t.dtscout.com`, `crwdcntrl.net`). No `<video>` in headless without interaction; real playback needs a click and may hit ads/popunders. |
| `vidlink` | Player loads; some sources are H.265/HEVC and may not play in every browser. Failed cross-origin stream fetches (428) observed during testing. |
| `2embed` | Only `www.2embed.cc` worked (`2embed.cc` apex returned 403). Series URL uses `embedtv/{tmdb}&s={season}&e={episode}`. Player shell loads but the video iframe is `about:blank` until a play click; expect ads. |

## "Ads-only" and other rejected providers

"Ads-only" in testing notes means a provider loaded a player shell or ad frames but never produced a playable video. Specifically:

- `bingeapi.st` — hijacked the iframe and redirected the whole frame to `google.com`; no video element ever appeared.
- `zoryva.me` — fetched an HLS playlist URL but segments 403'd; Google Ads frames loaded instead of video.
- `vidly.pro` — a `<video>` element existed but stayed at `src=""` with zero media; stream fetches repeatedly failed/403'd.
- `vidsrc.sh`, `2embed.cc` — listed in the 12 with caveats above: player shell loads and shows ads, video only after interaction.

These were dropped from the seeded set because they failed to produce a playable stream in testing:

- `autoembed.me` — slider CAPTCHA in headless, plus `frame-ancestors` CSP violation.
- `multiembed.mov`, `superembed.stream` — blocked framing via `X-Frame-Options` / `frame-ancestors`.
- `vixsrc.to`, `vidfast.pro`, `vidsrc.cc` — Cloudflare 403.
- `vidsrc.to` — 200 but empty shell (no title, no player).
- `embed.su`, `111movies.com` — TLS/DNS errors.
- `rivestream.org`, `moviesapi.club` — NXDOMAIN.
- `player.videasy.net` — DNS error; redirects to `videasy.to`, loaded no video.
- `embedwave.cc` — broken cipher module (`Cipher module could not be loaded`), 403/404 resources.
- `vidzen.fun` — 403 plus `X-Frame-Options: SAMEORIGIN`.
- `www.nontongo.win` — 403 plus `X-Frame-Options: SAMEORIGIN`.
- `player.anthra.to` — no video; 404/API failures.
- `vidapi.xyz` — 403, no player.
- `vidgold.net`, `play4u.org`, `1embed.cc` — no video.
- `viduki.net`, `videm.buzz` homepage — 404/403.
- `vidly.pro` — player loaded, stream fetch never succeeded.

## X-Frame-Options (XFO) and framing blocks

`X-Frame-Options` is the HTTP response header a site sends to stop its pages being embedded in an `<iframe>` on another origin. `X-Frame-Options: SAMEORIGIN` (or CSP `frame-ancestors`) makes the browser refuse the frame and show `Refused to display ... in a frame` instead of the page. This is set by the third-party site, not by Reelraid; Reelraid's CSP allows `frame-src https:` and cannot override a provider's XFO.

Providers blocked or partially blocked by framing headers during testing:

- `multiembed.mov` — `X-Frame-Options: SAMEORIGIN`.
- `superembed.stream` — framing blocked (XFO/CSP `frame-ancestors`).
- `autoembed.me` — CSP `frame-ancestors`.
- `vidzen.fun`, `www.nontongo.win` — `X-Frame-Options: SAMEORIGIN`.
- `videm.buzz` direct — 403 with `SAMEORIGIN`; `videm.cc` worked inside an iframe.
- `vidfast.vc` — returns `X-Frame-Options: SAMEORIGIN` with a 403 when the request carries Chrome's headless user-agent; normal browser UA gets 200 and plays.

Reelraid's own responses send `X-Frame-Options: SAMEORIGIN` and CSP `frame-ancestors 'self'`, which stops other sites framing Reelraid. That does not affect outbound embeds.

## Hosting

- **Render free tier is ephemeral.** The disk is wiped on every restart/sleep, so the database re-seeds from scratch (12 embed providers + 10 demo titles) on each cold boot. Any admin-added providers, imported titles, watchlist/progress, and reports are lost on restart.
- **Render free tier sleeps after ~15 minutes idle**, with roughly a minute wake time on the next request.
- **5 GB/month egress** on the free tier; proxied direct-video streaming and HLS segments count against it.
- **Cold-boot catalog is demo-only until TMDB is triggered.** After a restart `/api/home` starts with 10 demo titles; TMDB rows populate lazily once home/search is hit or the sync runs.
