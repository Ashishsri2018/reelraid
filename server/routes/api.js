import express from 'express';
import { config, tmdbConfigured } from '../config.js';
import * as catalog from '../catalog.js';
import { listPublicProviders, resolveSources } from '../providers.js';
import { annotateEmbedSources } from '../waf.js';
import { proxyHandler } from '../proxy.js';
import { resolveStremioItems, STREMIO_PROXY_MAX_ITEMS } from '../stremio-media.js';
import { ApiError, toInt, MAX_SEASON, MAX_EPISODE } from '../util.js';
import { clientId } from '../auth.js';
import { posterSvg, backdropSvg } from '../art.js';

export const api = express.Router();

/* ------------------------------------------------------------------ */
/* Abuse guard (M1): unauthenticated routes that spend TMDB quota,      */
/* trigger outbound probes/resolution or write DB rows get a per-IP     */
/* sliding-window limit. Limits are generous for real viewers and only  */
/* bite scripted enumeration/abuse. In-memory, single-process by design. */
/* ------------------------------------------------------------------ */

const RATE_LIMITS = new Map(); // key -> timestamps[]
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_COOLDOWN_MS = 30_000;

function rateLimitHit(key, limit) {
  const now = Date.now();
  const kept = (RATE_LIMITS.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (kept.length >= limit) {
    RATE_LIMITS.set(key, kept);
    return Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - kept[0])) / 1000));
  }
  kept.push(now);
  // Evict expired buckets only: a flood of source IPs must not reset every
  // other client's limits. When full of live buckets, refuse new keys (429)
  // rather than evicting a live bucket back to a full budget.
  if (!RATE_LIMITS.has(key) && RATE_LIMITS.size > 2048) {
    for (const [entryKey, stamps] of RATE_LIMITS) {
      if (!stamps.length || now - stamps[stamps.length - 1] >= RATE_WINDOW_MS) RATE_LIMITS.delete(entryKey);
      if (RATE_LIMITS.size <= 2048) break;
    }
    if (RATE_LIMITS.size > 2048 && !RATE_LIMITS.has(key)) return 60;
  }
  RATE_LIMITS.set(key, kept);
  return 0;
}

function rateLimit(limit, action) {
  return (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const retryAfter = rateLimitHit(`${action}:${ip}`, limit);
    if (retryAfter > 0) {
      res.set('Retry-After', String(retryAfter));
      return next(new ApiError(429, 'too_many_requests', 'Too many requests. Please slow down and try again in a moment.'));
    }
    next();
  };
}

/* ---------------------------------- public ---------------------------------- */

api.get('/health', (_req, res) => {
  res.json({ ok: true, site: config.siteName, version: config.version, tmdb: tmdbConfigured() });
});

api.get('/config', (_req, res) => {
  res.json({
    siteName: config.siteName,
    tagline: config.siteTagline,
    tmdb: tmdbConfigured(),
    version: config.version,
  });
});

// Enabled providers for the settings panel (favorites + language metadata). No templates or headers.
api.get('/providers', (_req, res) => {
  res.json({ providers: listPublicProviders() });
});

// Resolves a Stremio catalog item to a local title slug (local hit, then TMDB when configured).
// Stremio addon manifests/streams are fetched by the browser, never here.
api.post('/stremio/resolve', rateLimit(60, 'stremio-resolve'), async (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const type = body.type;
  if (type !== 'movie' && type !== 'series') {
    throw new ApiError(400, 'bad_request', 'type must be movie or series.');
  }
  const imdbId = typeof body.imdbId === 'string' ? body.imdbId.trim() : '';
  const tmdbId = body.tmdbId;
  const genericId = typeof body.genericId === 'string' ? body.genericId.trim().slice(0, 40) : '';
  if (tmdbId !== undefined && tmdbId !== null && tmdbId !== '' && toInt(tmdbId, null) === null) {
    throw new ApiError(400, 'bad_request', 'tmdbId must be a positive integer.');
  }
  if (!imdbId && !genericId && (tmdbId === undefined || tmdbId === null || tmdbId === '')) {
    throw new ApiError(400, 'bad_request', 'Provide imdbId, tmdbId or genericId.');
  }
  res.json(await catalog.resolveStremioTitle({ type, imdbId, tmdbId, genericId }));
});

// Prepares browser-fetched Stremio stream links: signs direct media into /api/proxy tokens and
// resolves known redirect/file pages server-side through the same SSRF guard as the proxy.
api.post('/stremio/proxy', rateLimit(120, 'stremio-proxy'), async (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  if (
    !Array.isArray(body.items) ||
    body.items.length < 1 ||
    body.items.length > STREMIO_PROXY_MAX_ITEMS
  ) {
    throw new ApiError(
      400,
      'bad_request',
      `items must be an array of 1 to ${STREMIO_PROXY_MAX_ITEMS} stream links.`,
    );
  }
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });
  const results = await resolveStremioItems(body.items, { signal: controller.signal });
  if (res.writableEnded || res.destroyed) return;
  res.json({ results });
});

// Generated poster/backdrop art for titles without an image.
api.get('/art/:kind/:file', (req, res) => {
  const { kind } = req.params;
  if (kind !== 'poster' && kind !== 'backdrop') throw new ApiError(404, 'not_found', 'Unknown art kind.');
  let id = String(req.params.file || '').replace(/\.svg$/i, '');
  try {
    id = decodeURIComponent(id);
  } catch {
    /* keep raw */
  }
  const row = catalog.getTitleRow(id);
  const meta = row
    ? { title: row.title, year: row.year, type: row.type, tagline: row.tagline, rating: row.rating }
    : {
        title: id.replace(/[-_:]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
        year: null,
        type: 'movie',
        rating: 0,
      };
  const svg = kind === 'poster' ? posterSvg(meta) : backdropSvg(meta);
  res.set({
    'Content-Type': 'image/svg+xml; charset=utf-8',
    // Generated art is content-addressed by title id; a week is safe (PageSpeed cache-insight).
    'Cache-Control': 'public, max-age=604800',
  });
  res.send(svg);
});

api.get('/proxy', proxyHandler);
api.head('/proxy', proxyHandler);
// DASH path-proxy: /api/proxy/p/<token><suffix> for BaseURL/template refs
// (dash.js resolves relative refs against the rewritten manifest URL).
api.get('/proxy/p/:token/*splat', proxyHandler);
api.head('/proxy/p/:token/*splat', proxyHandler);
api.get('/proxy/p/:token', proxyHandler);
api.head('/proxy/p/:token', proxyHandler);

// Everything below gets an anonymous client cookie for watchlist/progress.
api.use(clientId);

const BROWSE_TYPES = new Set(['movie', 'series', 'anime']);
function browseType(value) {
  return BROWSE_TYPES.has(value) ? value : null;
}

// TMDB collections sync on demand from browse/genres and from Home when the cache is stale.
async function ensureTypeCatalog(type) {
  if (!type || !tmdbConfigured()) return;
  try {
    await catalog.refreshCollections({ type });
  } catch (err) {
    console.error(`[catalog] ${type} sync failed: ${err.message}`);
  }
}

api.get('/home', rateLimit(120, 'home'), async (_req, res) => {
  res.json(await catalog.getHome());
});

api.get('/genres', rateLimit(120, 'genres'), async (req, res) => {
  const type = browseType(req.query.type);
  await ensureTypeCatalog(type);
  res.json({ genres: catalog.listGenres(type) });
});

api.get('/titles', rateLimit(120, 'titles'), async (req, res) => {
  const type = browseType(req.query.type);
  await ensureTypeCatalog(type);
  res.json(
    catalog.browse({
      type,
      genre: typeof req.query.genre === 'string' ? req.query.genre.trim().slice(0, 40) : '',
      sort: typeof req.query.sort === 'string' ? req.query.sort : 'popular',
      q: typeof req.query.q === 'string' ? req.query.q : '',
      page: toInt(req.query.page, 1) ?? 1,
      perPage: toInt(req.query.perPage, 30) ?? 30,
    }),
  );
});

api.get('/search', rateLimit(120, 'search'), async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';
  res.json({ query: q, items: await catalog.searchTitles(q) });
});

api.get('/titles/:slug', rateLimit(120, 'title-detail'), async (req, res) => {
  res.json(await catalog.getTitleDetail(req.params.slug, { clientId: req.clientId }));
});

api.get('/person/:id', rateLimit(60, 'person'), async (req, res) => {
  res.json(await catalog.getPerson(req.params.id));
});

api.get('/titles/:slug/season/:season', rateLimit(120, 'season'), async (req, res) => {
  const row = catalog.getTitleRow(req.params.slug);
  if (!row) throw new ApiError(404, 'not_found', 'Title not found.');
  if (row.type !== 'series') throw new ApiError(400, 'bad_request', 'Title is not a series.');
  const season = toInt(req.params.season, null);
  if (season === null || season < 0 || season > MAX_SEASON) {
    throw new ApiError(400, 'bad_request', 'Invalid season number.');
  }
  const episodes = await catalog.ensureSeason(row, season);
  res.json({ titleId: row.id, season, episodes });
});

const embedProbeLimit = rateLimit(30, 'embed-probe');
function limitEmbedProbe(req, res, next) {
  if (req.query.embedProbe === '1') return embedProbeLimit(req, res, next);
  next();
}

api.get('/titles/:slug/sources', rateLimit(120, 'sources'), limitEmbedProbe, async (req, res) => {
  let row = catalog.getTitleRow(req.params.slug);
  if (!row) throw new ApiError(404, 'not_found', 'Title not found.');
  let season = null;
  let episode = null;
  if (row.type === 'series') {
    season = toInt(req.query.season, null);
    episode = toInt(req.query.episode, null);
    if (
      season === null ||
      episode === null ||
      season < 0 ||
      episode < 1 ||
      season > MAX_SEASON ||
      episode > MAX_EPISODE
    ) {
      throw new ApiError(400, 'bad_request', 'season and episode are required for a series.');
    }
  }
  row = await catalog.ensureDetail(row);
  const resolveAbort = new AbortController();
  res.once('close', () => resolveAbort.abort());
  const result = await resolveSources(row, { season, episode, signal: resolveAbort.signal });
  if (res.writableEnded || res.destroyed) return;
  // `?embedProbe=1` adds cached WAF/framing hints per embed (slow on a cold cache, so the watch page asks lazily).
  if (req.query.embedProbe === '1') await annotateEmbedSources(result.sources);
  res.json({ titleId: row.id, type: row.type, season, episode, ...result });
});

/* ------------------------------- watchlist / progress ------------------------------- */

api.post('/watchlist/:id', rateLimit(120, 'watchlist-write'), (req, res) => {
  res.json(catalog.toggleWatchlist(req.clientId, req.params.id));
});

api.get('/list', rateLimit(120, 'list'), (req, res) => {
  res.json({
    watchlist: catalog.getWatchlist(req.clientId),
    continue: catalog.getContinueWatching(req.clientId),
  });
});

api.post('/progress', rateLimit(300, 'progress-write'), (req, res) => {
  const body = req.body || {};
  res.json(catalog.saveProgress(req.clientId, body));
});

api.delete('/progress/:id', rateLimit(120, 'progress-delete'), (req, res) => {
  res.json(catalog.removeProgress(req.clientId, req.params.id));
});

api.post('/reports', rateLimit(30, 'report-write'), (req, res) => {
  const body = req.body || {};
  res.status(201).json(catalog.addReport(req.clientId, body));
});
