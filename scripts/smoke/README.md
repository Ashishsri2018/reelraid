# Live Stremio smoke scripts

Manual Playwright + live-network checks for AIO Metadata addon catalogs. They are
**not** part of `npm test` (the test suite stays offline and deterministic).

Playwright is not a repo dependency. Install it locally or point
`PLAYWRIGHT_MODULE` at its `index.mjs`; Chromium defaults to `/usr/bin/chromium`
when present (override with `CHROMIUM_PATH`).

```bash
PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node scripts/smoke/stremio-aio.mjs
PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node scripts/smoke/stremio-mal-click.mjs
```

- `stremio-aio.mjs` — adds the live AIO Metadata manifest to the real local test
  server and checks all 8 home rows (movie/series/anime labels), MAL rows hiding
  the placeholder genre menu, required TVDB rows defaulting to the manifest
  Action genre with no fake All option, optional TMDB rows using All-first menus
  and bare catalogs, multiline expand/Load more DOM preservation, mobile fit,
  hidden default home/no `/api/home` traffic, and zero page errors.
  Screenshots go to `SMOKE_SCREENSHOT_DIR` (defaults to the OS temp dir).
- `stremio-mal-click.mjs` — clicks Fullmetal Alchemist: Brotherhood from MAL Top
  Series and verifies `/api/stremio/resolve` receives only `imdbId`/`tmdbId`
  (no wrapper `genericId: mal:...`) and is not rejected as `unsupported_id`.
