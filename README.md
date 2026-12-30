# Reelraid

A self-hosted site for watching movies, series, and anime. Browse and search titles, open a title page, pick a source, and press play — right in your browser.

Reelraid stores no video itself. It shows what's available from providers you configure (plus a built-in set of free embeds you can edit or remove), remembers where you left off, and keeps playback going if a source fails.

## Quick start

You need [Node.js 22.5+](https://nodejs.org). Optionally, [ffmpeg](https://ffmpeg.org) (for better stream checking) and a free [TMDB](https://www.themoviedb.org/settings/api) API key (for the built-in catalog).

```bash
npm install
npm start        # then open http://localhost:8080
```

On the first start, Reelraid creates a `data/` folder with your database and an admin token (printed in the terminal and saved to `data/admin-token.txt`). Keep both safe — losing `data/` loses your setup.

**Prefer Docker?**

```bash
docker compose up -d --build
```

Then open http://localhost:8080. Get the admin token with `docker compose exec reelraid cat /data/admin-token.txt`.

## Setting it up

1. **(Optional) Add TMDB** — copy `.env.example` to `.env` and set `TMDB_API_KEY` (or `TMDB_READ_TOKEN`). This fills the home page with movies, series, and anime you can browse without any providers configured. Without it, the catalog starts empty until you import titles in Admin or enable a Stremio addon.
2. **Open Admin** — go to `/admin` (it opens in a new tab, so a video you're watching keeps playing) and sign in with your admin token. From there you can manage providers, import titles, force a catalog refresh, and see/read reports.
3. **Watch something** — pick a title, choose a source, and press play. If a source can't play, Reelraid tries the next one.

The full list of settings is in [configuration.md](configuration.md) — most people never need to change anything beyond the TMDB key.

## What you get

- **Browse** movies, series, and anime — home page with featured picks and rows, genre browsing, search, and title pages with cast, seasons/episodes, and similar titles.
- **Play** MP4, HLS, and DASH streams, or provider embeds, in a single player with captions, quality choices, resume, next-episode, and automatic failover to the next working source.
- **Your lists, per browser** — watchlist and continue-watching are tied to your browser (no accounts). Clearing site data resets them.
- **Your preferences** — preferred audio language, subtitle language, resolution, and favorite providers, saved in your browser and used to rank sources. You can also let a bad source switch automatically, or be asked first.
- **Data-saver aware** — on metered/slow connections or low battery, quality is capped and autoplay is skipped.
- **Reports** — viewers can flag a broken title or source from the watch page; admins triage them in Admin.

## Where streams come from

Two kinds of providers, both managed in **Admin → Providers**:

- **Embeds** — third-party pages that play the video in their own player. Out of the box, Reelraid seeds 23 free ones (VidFast, VidNest, VidSrc, and others). They need a TMDB id to work, and you can reorder, disable, edit, or delete any of them — your changes stick. Some show ads or ask you to click play; a few show a captcha (the player helps you solve it or open it in a new tab). The full list and how to add your own providers: [providers.md](providers.md).
- **Direct links** — URLs to actual video files/streams that you add yourself. Reelraid checks each link actually serves browser-playable video before offering it, and can play it directly, relay just its manifest, or proxy the whole stream — your choice, asked the first time.

### Stremio addons (optional)

If you use [Stremio](https://www.stremio.com) addons, you can add them in **Settings** (same page as your viewing preferences) and their catalogs and streams appear on the home page and watch page alongside everything else. Addons run only in your browser and are off until you turn them on. A TMDB key is still recommended for titles no addon recognizes.

## Good to know

- A source that worked yesterday may stop today (providers come and go) — report broken ones, or disable them in Admin.
- Embeds run third-party pages, so they may show ads and can't always report playback problems; direct streams get automatic failover.
- Watchlists, progress, and preferences live in your browser only — no account, no sync between devices.
- Known limitations and per-provider quirks are listed in [known-issues.md](known-issues.md).

## Documentation

| File | What's in it |
|---|---|
| [configuration.md](configuration.md) | Installation, environment variables, Docker, building |
| [providers.md](providers.md) | The built-in embeds, adding your own providers, stream/embed checks |
| [api.md](api.md) | HTTP API, signed proxy, player and Stremio internals |
| [architecture.md](architecture.md) | How the code is organized and its design rules |
| [known-issues.md](known-issues.md) | Caveats, limitations, and per-provider notes |

## Disclaimer

Reelraid is a browser interface only — it stores no media. Videos play from third-party providers (or, when you choose the proxy option, pass through your server). Metadata and artwork belong to TMDB and the respective providers; Reelraid is not affiliated with them. Only use services you're permitted to use, and obey the laws where you are.

Reelraid's own code is released under the [MIT License](LICENSE); dependencies retain their own terms.
