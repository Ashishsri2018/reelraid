# Providers

Where playable streams come from, and how Reelraid checks them. Per-provider quirks and caveats live in [known-issues.md](known-issues.md).

## Two kinds of provider

Providers are editable rows managed in **Admin → Providers**. There are no built-in direct-stream providers.

- **Direct** (`kind: direct`) — a link to actual video (MP4/WebM/MKV/MOV/HLS/DASH). Reelraid checks that the link really serves browser-playable video before offering it (see [Stream check](#stream-check-serverstreamcheckjs) below). Depending on the link, playback may go straight from your browser to the provider, through Reelraid's manifest-only relay, or through its full proxy — see [api.md](api.md) for how that choice is made.
- **Embed** (`kind: embed`) — a webpage (an `<iframe>`) that plays the video inside its own player. Reelraid checks whether the page shows a captcha/WAF challenge or blocks embedding (see [Embed check](#embed-check-serverswafjs) below). These checks are advisory only — they never hide a provider.

### Adding your own

Each provider has movie and series URL templates. Placeholders: `{tmdb}`, `{imdb}`, `{id}`, `{season}`, `{episode}`, `{type}`, `{title}` (a readable slug). Rules:

- URLs must be `http(s)` and must include at least one of `{tmdb}`, `{imdb}`, or `{id}`; series templates also need `{season}` and `{episode}`.
- Values are URL-encoded; templates with missing/unknown values are skipped.
- `priority` (0–1000, lower = shown first) controls ordering.
- `language` is an optional code such as `en` or `pt-br`.
- `subtitleLanguages` is an optional comma-separated or JSON list (max 32, stored lowercase). It's optional, survives partial edits, and malformed values are rejected.
- `headers` is an optional JSON object. Only these headers are allowed: `Referer`, `User-Agent`, `Origin`, `Accept`, `Accept-Language`, `Sec-Fetch-Site`, `Sec-Fetch-Mode`, `Sec-Fetch-Dest`, `Sec-Fetch-User`. Values are cleaned (control characters replaced, max 600 characters).

The public list (`GET /api/providers`) only returns enabled providers with `{id, name, kind, priority, language, subtitleLanguages}`.

## Built-in free embeds

On a fresh database (unless `SEED_EMBED_PROVIDERS=false`), Reelraid seeds 24 free, no-key embed providers in 5 batches. Per-provider quirks: [known-issues.md](known-issues.md). Lower numbers play first. Each batch runs **once per database** (markers `default_embed_providers_v1`–`v5`), so your edits, disables, and deletes in Admin are never overwritten, and deleted providers never come back.

| Priority | Name | Movie | Series | Notes |
|---:|---|---|---|---|
| 10 | VidFast | `https://vidfast.vc/movie/{tmdb}` | `https://vidfast.vc/tv/{tmdb}/{season}/{episode}` | HLS |
| 20 | VidNest | `https://vidnest.fun/movie/{tmdb}` | `https://vidnest.fun/tv/{tmdb}/{season}/{episode}` | HLS |
| 30 | VidRift | `https://embed.vidrift.net/embed/movie/{tmdb}` | `https://embed.vidrift.net/embed/tv/{tmdb}/{season}/{episode}` | MP4/HLS |
| 40 | VidCine | `https://player.vidcine.net/embed/movie/{tmdb}` | `https://player.vidcine.net/embed/tv/{tmdb}/{season}/{episode}` | HLS |
| 50 | Cinezo | `https://player.cinezo.live/embed/movie/{tmdb}` | `https://player.cinezo.live/embed/tv/{tmdb}/{season}/{episode}` | HLS |
| 60 | VidCore | `https://vidcore.org/embed/movie/{tmdb}` | `https://vidcore.org/embed/tv/{tmdb}/{season}/{episode}` | HLS |
| 70 | Vidy | `https://vidy.st/movie/{tmdb}` | `https://vidy.st/tv/{tmdb}/{season}/{episode}` | HLS |
| 80 | Videm | `https://videm.cc/embed/movie/{tmdb}` | `https://videm.cc/embed/tv/{tmdb}/{season}/{episode}` | HLS |
| 90 | VidBolt | `https://vidbolt.xyz/movie/{tmdb}` | `https://vidbolt.xyz/tv/{tmdb}/{season}/{episode}` | click to play |
| 100 | VidSrc | `https://vidsrc.sh/embed/movie/{tmdb}` | `https://vidsrc.sh/embed/tv/{tmdb}/{season}/{episode}` | HLS |
| 110 | VidLink | `https://vidlink.pro/movie/{tmdb}` | `https://vidlink.pro/tv/{tmdb}/{season}/{episode}` | HLS |
| 120 | 2Embed | `https://www.2embed.cc/embed/{tmdb}` | `https://www.2embed.cc/embedtv/{tmdb}&s={season}&e={episode}` | click to play |
| 130 | AutoEmbed | `https://autoembed.me/movie/tmdb/{tmdb}` | `https://autoembed.me/tv/tmdb/{tmdb}-{season}-{episode}` | captcha |
| 140 | VixSrc | `https://vixsrc.to/movie/{tmdb}` | `https://vixsrc.to/tv/{tmdb}/{season}/{episode}` | captcha |
| 150 | MultiEmbed | `https://multiembed.mov/?video_id={tmdb}&tmdb=1` | `https://multiembed.mov/?video_id={tmdb}&tmdb=1&s={season}&e={episode}` | captcha, new tab |
| 160 | VidPrime | `https://vidprime.top/movie/{tmdb}` | `https://vidprime.top/tv/{tmdb}/{season}/{episode}` | HLS |
| 170 | AnyEmbed | `https://anyembed.xyz/embed/tmdb-movie-{tmdb}` | `https://anyembed.xyz/embed/tmdb-tv-{tmdb}-{season}-{episode}` | HLS |
| 180 | CineSRC | `https://cinesrc.st/embed/movie/{tmdb}` | `https://cinesrc.st/embed/tv/{tmdb}-{season}-{episode}` | HLS |
| 190 | MappleTV | `https://mapple.rip/watch/movie/{tmdb}?autoPlay=true&theme=%239900ff` | `https://mapple.rip/watch/tv/{tmdb}-{season}-{episode}?nextButton=true&autoPlay=true&theme=%239900ff` | HLS |
| 200 | Anthra | `https://player.anthra.to/movie/{tmdb}` | `https://player.anthra.to/tv/{tmdb}/{season}/{episode}` | HLS |
| 210 | Atlantic | `https://embed.atlantic.st/embed/movie/{tmdb}` | `https://embed.atlantic.st/embed/tv/{tmdb}/{season}/{episode}` | click to play |
| 220 | VidGold | `https://player.vidgold.net/embed/movie/{tmdb}` | `https://player.vidgold.net/embed/tv/{tmdb}/{season}/{episode}` | captcha |
| 230 | 1Embed | `https://1embed.lol/movie/{tmdb}` | `https://1embed.lol/tv/{tmdb}/{season}/{episode}` | captcha |
| 240 | Rive | `https://www.rivestream.app/embed?type=movie&id={tmdb}` | `https://www.rivestream.app/embed?type=tv&id={tmdb}&season={season}&episode={episode}` | Cloudflare challenge, framing blocked |

Seeded embeds need a TMDB id to play. You can rename, re-prioritize, disable, or delete any of them in Admin — your changes stick.

## Stream check (`server/streamcheck.js`)

Before a direct stream is offered, Reelraid verifies it:

- The URL must be `http(s)`. `.m3u8` means HLS; `.mpd` (or a DASH content type) means DASH.
- It fetches the first 64 KB (`bytes=0-65535`, 15 s timeout) and requires a 2xx/206 response. HTML or JSON responses are rejected ("URL returned a web page, not a video stream").
- For regular files (MP4/WebM/MOV/MKV), the container must be a known one — either from the content type or from the file extension when the type is generic/missing. Other video types (FLV, MPEG-TS, AVI, …) are rejected.
- HLS must start with `#EXTM3U`. DASH must be a static, single-period, unencrypted VOD manifest (see `server/dash.js`).
- If `ffprobe` is available, it checks the actual codecs (via a short-lived, authenticated loopback proxy): at least one browser-playable video codec (H.264, HEVC, VP8, VP9, AV1) and, if there's audio, one browser audio codec (AAC, MP3, Opus, Vorbis, FLAC, AC-3, EAC-3, PCM, …). Attached cover images are ignored. Files with multiple tracks or no metadata get a fallback pass based on container/extension alone.
- Results are cached for `STREAM_CHECK_TTL_HOURS` (checks run 6 at a time, in priority order). Streams that fail are left out of the source list and reported in `skipped`; if nothing can play, the player shows an error. Admin's **Test template** bypasses the cache.

Exact stream kinds are preserved throughout: `hls`, `dash`, `mp4`, `webm`, `mkv`, `mov` (`.m4v` counts as `mp4`).

## Embed check (`server/waf.js`)

Embed pages are probed in the background (desktop user agent, 64 KB cap, `EMBED_PROBE_TIMEOUT_MS` timeout, cached for `EMBED_CHECK_TTL_MINUTES`, max 4 at a time). Each result is one of:

- `ok` — reachable, no challenge detected
- `challenge` — a captcha/WAF page (Turnstile, reCAPTCHA, hCaptcha, Friendly Captcha, or generic)
- `blocked` — blocked
- `frame_blocked` — the page refuses to be embedded (`X-Frame-Options` or CSP `frame-ancestors`) with no solvable check behind it. Framing headers seen only on a challenge response stay `challenge` (`frameBlocked` still records them): a real browser may clear the check and frame the player, so the watch page shows a dismissible banner instead of the new-tab overlay. Dismissing the hint (or “load frame anyway”) is remembered per provider in `localStorage` (`rr_embed_dismiss_v1`)
- `http_error`, `unreachable`

Checks are lazy and advisory: the normal sources request doesn't run them; the watch page asks for them in the background (`?embedProbe=1`), and they never hide a source. If a provider shows a captcha, the player offers to solve it in-frame (when framing is allowed) or open it in a new tab and return. Details and caveats: [known-issues.md](known-issues.md).
