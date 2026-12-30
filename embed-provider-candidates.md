# Embed provider candidate sweep — 2026-12-30

Probed 2026-12-30 via public TMDB embed lists plus live curl / headless-Chrome checks (Playwright, movie TMDB 550 / series 1399 S1E1, 24 s per URL, desktop UA, cross-origin iframe). Seeded in the v4 batch: cinesrc, mappletv, anthra, atlantic (non-captcha), vidgold, 1embed (captcha-gated). Everything else below is research notes only.

## Verified playing in headless Chrome

| id | name | movie URL | series URL | notes |
|---|---|---|---|---|
| `cinesrc` | CineSRC | `https://cinesrc.st/embed/movie/{tmdb}` | `https://cinesrc.st/embed/tv/{tmdb}-{season}-{episode}` | Played movie 1080p HLS + 1399 S1E1 1080p HLS; no XFO/CSP frame block seen; ad/tracker hosts (`usrpubtrk.com`, `adexchangerapid.com`). Series path uses dashes (`/embed/tv/1399/1/1` is 404). |
| `mappletv` | MappleTV | `https://mapple.rip/watch/movie/{tmdb}?autoPlay=true&theme=%239900ff` | `https://mapple.rip/watch/tv/{tmdb}-{season}-{episode}?nextButton=true&autoPlay=true&theme=%239900ff` | `mapple.rip` redirects to `mapple.fun`; played movie 1920x800 HLS + TV 720p HLS; loads ad/tracker hosts (`my.rtmark.net`, `luugy.com`, `usrpubtrck.com`, `yamaexchange.com`). Keep `%23` encoded in `theme` (raw `#` starts a fragment). |
| `anthra` | Anthra | `https://player.anthra.to/movie/{tmdb}` | `https://player.anthra.to/tv/{tmdb}/{season}/{episode}` | `frame-ancestors *`; played movie 720p + TV 720p HLS (previous known-issues drop was outdated). Loads `qn.metricsoboles.com`, `hls.cachehound.app`, introdb. |
| `atlantic` | Atlantic | `https://embed.atlantic.st/embed/movie/{tmdb}` | `https://embed.atlantic.st/embed/tv/{tmdb}/{season}/{episode}` | No XFO/CSP block seen; movie + TV both loaded `readyState 4` video (1280x720) from `prx-fr-t-2.vmptp.online` HLS; paused until click (needs interaction). Player UI brand reads "Vidora". |

## Loaded but not confirmed / conditional

- **Vidly / FilmU** — `embed.filmu.in` redirects to `vidly.pro`. Movie `https://vidly.pro/movie/{tmdb}`, series `https://vidly.pro/tv/{tmdb}/{season}/{episode}`; `frame-ancestors *`, page renders a `<video>` player, but headless run showed empty video + "Could not reach the server. Try again." (source API failed from this egress). Retest before seeding; FilmU is just an alias host.
- **VidGold** — seeded (v4, captcha-gated): `https://player.vidgold.net/embed/movie/{tmdb}`, TV `/embed/tv/{tmdb}/{s}/{e}`; renders a Cloudflare Turnstile challenge in-frame.
- **1embed.lol** — seeded (v4, captcha-gated): `https://1embed.lol/movie/{tmdb}`, TV `/tv/{tmdb}/{s}/{e}`; `frame-ancestors *`, Turnstile marker.
- **VidAPI / VAPlayer** — `https://vidapi.ru/embed/movie/{tmdb}` redirects to `https://vaplayer.ru/embed/movie/{tmdb}`; TV `/embed/tv/{tmdb}/{s}/{e}`; HTTP 200 with iframe/player markup, not browser-tested.
- **ZXCStream** — `https://zxcstream.cc/embed/movie/{tmdb}`; TV `/embed/tv/{tmdb}/{s}/{e}`; HTTP 200 app shell, not browser-tested.
- **CinemaOS** — `https://cinemaos.in/watch/movie/{tmdb}`, TV `https://cinemaos.in/watch/tv/{tmdb}?season={season}&episode={episode}`; returned Cloudflare 403 + `X-Frame-Options: SAMEORIGIN` from this IP (frame-blocked / new-tab-only class, like `multiembed`).

## Tested and rejected / not addable

- `2embed.skin`, `moviesapi.to`, `vidsrc.xyz`, `vidsrc.in`, `vidsrc.pro`, `videasy.to` (www/player), `moviesapi.club`, `vidfun.me`, `tryembed.us.cc`, `1embed.cc` — NXDOMAIN / does not resolve.
- `frembed.icu`, `vidsrc.net`, `vidbinge.com`, `streamed.su` (vidora.su redirect) — parked domains serving a ParkLogic "Redirecting..." interstitial (`router.parklogic.com`), no player.
- `vidsrc.to` — wrapper iframe pointing at `vidsrc.sh` (already seeded as `vidsrc`).
- `vidsrc.me` → `vidsrc.sh` (existing); `vidfast.pro` → `vidfast.vc` (existing); `vidsrc.pm` → `vidprime.top` (existing); `autoembed.co` → `autoembed.me` (existing); `player.smashystream.com` → `anyembed.xyz` (existing).
- `vidsrc.cc`, `nontongo.win`, `vidapi.xyz` — Cloudflare 403 + `X-Frame-Options: SAMEORIGIN`.
- `vidzen.fun` — 403 + `X-Frame-Options: SAMEORIGIN`.
- `player.vidzee.wtf` — sends both `X-Frame-Options: SAMEORIGIN` and `frame-ancestors *`; XFO blocks cross-origin framing in browsers.
- `velarium.cc` — `frame-ancestors 'self' https://velarium.cc`, cross-origin framing blocked.
- `embed.streamflix.one` — Turnstile challenge plus broken video element (`iu:tt0137523/en/`, media error 4).
- `vidrock.ru` — obfuscated JS redirect/ad page, no player.
- `embedwave.cc` — timed out from this environment (no response in 10 s).
- `www.superembed.stream/embed/movie/550` — 404; `megaplay.buzz/embed/movie/550` — Error page (wrong path / anime-specific); `2embed.stream` — 403 CF + XFO; `vidhawk.buzz`, `primesrc.me`, `play.xpass.top`, `web.nxsha.app`, `zoryva.me` — 403 CF + XFO.
