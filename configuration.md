# Configuration

Setup and environment reference. For a plain-English overview, see the [README](README.md).

## Requirements

- **Node.js 22.5+** (uses `node:sqlite`; scripts run with `--no-warnings`)
- **ffprobe** (from ffmpeg) — optional but recommended. Without it, direct-stream checks fall back to file type/extension.

## Commands

```bash
npm install
npm start          # http://localhost:8080
npm run dev        # restart on file changes
npm run seed       # add the built-in free embed providers only
npm run build      # build the optimized site into dist/public
npm test           # run the test suite
```

## First start

First start creates a `data/` folder containing:

- `reelraid.db` — your catalog, settings, watchlists, and saved progress
- `secret.key` — generated automatically; keep it safe
- `admin-token.txt` — your admin password/token (also printed in the terminal)

Losing `data/` means losing your database and admin token. Changing or losing `secret.key` invalidates existing stream links (old links stop working; new ones are generated).

`PUBLIC_DIR` can override where built site files are served from. `REELRAID_ALLOW_PRIVATE_FETCH=1` exists only for tests — don't use it in production.

## Environment variables

Copy `.env.example` to `.env` and edit it. Real environment variables take precedence over `.env`. Setting a variable to empty (for example `TMDB_API_KEY=`) disables that feature.

Most people only need to touch the TMDB keys and, optionally, `ADMIN_TOKEN`.

| Variable | Default | What it does |
|---|---|---|
| `PORT` / `HOST` | `8080` / `0.0.0.0` | Port and address the server listens on |
| `SITE_NAME` / `SITE_TAGLINE` | `Reelraid` / `Movies and series. Press play.` | Site name shown in the footer/title; tagline served from `/api/config` |
| `DATA_DIR` | `data` | Where the database and keys are stored (relative to the project root) |
| `DB_FILE` | `$DATA_DIR/reelraid.db` | Database path (relative paths resolve under `DATA_DIR`) |
| `ADMIN_TOKEN` | generated → `data/admin-token.txt` | Admin password/token for `/admin` and `/api/admin/*` |
| `SECRET` | generated → `data/secret.key` | Key that signs temporary stream links |
| `TMDB_API_KEY` / `TMDB_READ_TOKEN` | — | TMDB v3 key or v4 read token; enables the built-in catalog |
| `TMDB_TIMEOUT_MS` | `15000` | How long to wait for TMDB |
| `TMDB_API_BASE` / `TMDB_IMAGE_BASE` | `https://api.themoviedb.org/3` / `https://image.tmdb.org/t/p` | TMDB API and image addresses |
| `COLLECTIONS_TTL_HOURS` | `6` | How often the movie/series/anime lists refresh |
| `DETAIL_TTL_HOURS` / `SEASON_TTL_HOURS` | `168` / `168` | How often title details/seasons refresh |
| `SEED_EMBED_PROVIDERS` | `true` | Add the 23 built-in free embed providers (in 4 one-time batches); `false` skips this on a fresh database |
| `PROXY_TOKEN_TTL_HOURS` | `24` | How long temporary stream links stay valid |
| `PROXY_CONNECT_TIMEOUT_MS` | `20000` | Timeout for connecting to a stream server |
| `PROXY_STREAM_IDLE_TIMEOUT_MS` | `60000` | Abort a stream if the server sends nothing for this long |
| `PROXY_CACHE_MB` | `32` | Size (in MB) of the in-memory cache for streamed segments/small files; `0` disables it |
| `PROXY_ALLOW_HOSTS` | — | Extra hostnames allowed for cross-site nested HLS streams |
| `STREAM_CHECK_TTL_HOURS` | `6` | How long a direct-stream check result is cached |
| `EMBED_PROBE_TIMEOUT_MS` / `EMBED_CHECK_TTL_MINUTES` | `15000` / `30` | Timeout and cache lifetime for embed provider checks |
| `FFPROBE_PATH` | `ffprobe` | Path to the ffprobe binary |

## Docker

```bash
docker compose up -d --build
```

- Based on `node:22-bookworm-slim`, with ffmpeg/ffprobe included
- Runs as the non-root `node` user
- Your data is stored in the `reelraid-data` volume — it survives container restarts
- Listens on port 8080, with a health check at `/api/health`
- Reads `.env` if present (Compose v2.24+), otherwise uses defaults
- Get your admin token with: `docker compose exec reelraid cat /data/admin-token.txt` (or set `ADMIN_TOKEN` yourself)

`.dockerignore` excludes `.env` and `data/` from the image.

## Building for production

`npm run build` minifies the site into `dist/public/` (the Docker image uses this build). In development the server serves the plain files in `public/` directly.
