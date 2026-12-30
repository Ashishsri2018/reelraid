# Live Stremio smoke scripts

Playwright live checks for AIO Metadata catalogs; **not** in `npm test` (offline/deterministic).

Playwright not bundled: install locally or set `PLAYWRIGHT_MODULE` to its `index.mjs`; Chromium: `/usr/bin/chromium` (`CHROMIUM_PATH` overrides).

```bash
export PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs
node scripts/smoke/stremio-aio.mjs
node scripts/smoke/stremio-mal-click.mjs
```

- `stremio-aio.mjs`: adds live AIO Metadata manifest to local server; checks 8 home rows (movie/series/anime labels), MAL rows hide placeholder genre menu, TVDB + optional TMDB rows default to declared default genres (Action / Action & Adventure, no All), multiline expand/Load more DOM, mobile fit, hidden default home/no `/api/home` traffic, no page errors. Screenshots → `SMOKE_SCREENSHOT_DIR` (default temp).
- `stremio-mal-click.mjs`: clicks Fullmetal Alchemist: Brotherhood in MAL Top Series; `/api/stremio/resolve` gets only `imdbId`/`tmdbId` (no `genericId: mal:...`), not `unsupported_id`.
