# AGENTS.md

Reelraid — self-hosted movie/series streaming site. Rules only; detail lives in `README.md` (setup), `configuration.md`, `providers.md`, `api.md`, `architecture.md` (invariants — read before player/proxy/Stremio changes), `known-issues.md`, `memory.md`. Trust code/tests over prose. **Keep all docs concise, one home per topic.**

## Commands

- `npm install`; `npm start` (`node --no-warnings server/index.js`); `npm run dev` (`--watch`); `npm run seed`; `npm run build`
- `npm test` (`node --no-warnings --test tests/*.test.mjs`); single suite: `node --no-warnings --test tests/proxy.test.mjs` (`--test-name-pattern='…'`). No lint/typecheck/CI — run relevant tests.

## Runtime

- Set env before importing `server/*` (`config.js`/`db.js` run on import). Never commit `.env`/`data/`. Empty `TMDB_API_KEY=`/`TMDB_READ_TOKEN=` disables TMDB. No demo catalog/built-in provider — never add one.
- Inline migrations in `server/db.js`; `ffprobe` optional (container/content-type fallback). `ApiError` `{error:{code,message}}`; JSON ≤128 KB.

## Frontend

- Vanilla ES modules (`public/js`), no bundler; keep `resolvePublicDir()`/`PUBLIC_DIR`. `app.css` is the sole stylesheet (inlined); no smooth-scroll/scroll-snap/card `content-visibility`.
- Strict CSP (`script-src 'self'`, no inline handlers/`unsafe-eval`). Module changes bump shared `?v=` in `index.html` + all imports. Admin links open `/admin` new tab, outside SPA nav.

## Streams/proxy/providers

- Preserve exact kinds (`hls|dash|mp4|webm|mkv|mov`; `.m4v`→`mp4`, never collapse `.mov`/`.mkv`). Direct streams pass `checkStream()` (cached `stream_checks`); codec failures skip transport retries.
- Transport: **Play direct** consent → manifest-only (HLS/DASH) → **Use full proxy** prompt. Never silent full-proxy/auto-consent. Full contract: `architecture.md`.
- DASH: static single-Period unencrypted VOD only. Never widen `/api/proxy/p/:token/*splat`. `scheduleWhilePaused:false` permanent. `m:1`/`s:1` tokens rejected on path proxy; raw addon subtitle URLs never survive.
- Proxy URLs are expiring HMAC tokens; SSRF-guard DNS/redirects. Embed probes advisory/cached, never hide a source.
- Seeded embeds: once-per-DB markers `default_embed_providers_v1..v4`; never revive admin-deleted rows. New providers need new marker + tests + `providers.md`/`known-issues.md` updates.

## Stremio

- Browser-only — server never fetches addons. Off by default; use `activeStremioAddons()`. Generic ids fallback-only (never sent beside valid IMDb/TMDB ids). Home takeover + lazy TMDB fallback: `architecture.md`.

## Workflow

- Tight bullets in all docs; caveats → `known-issues.md`, design → `architecture.md`, log → `memory.md`. Comment non-obvious constraints.
- Add/update tests for behavior changes; run the relevant suite.
- Auto-commit completed work (`[skip ci]` for docs-only); large features on own branch; no author/AI trailers.
- Never swallow errors in empty `catch` — throw typed errors with context. Search existing helpers/modules first; reuse, don't duplicate. Use subagents when parallelizable.

## Tests

- `tests/helpers.mjs` spawns a real server (free port, temp `DATA_DIR`, TMDB off, fixed admin token); proxy/WAF tests stub network — offline/deterministic. Provider tests assert seeded count/order (23), template shapes, validation messages.
