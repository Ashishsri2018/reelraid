import express from 'express';
import { config, tmdbConfigured } from '../config.js';
import {
  authBackoffMs,
  authBlockedMs,
  checkAdminToken,
  recordAuthFailure,
  recordAuthSuccess,
  requireAdmin,
} from '../auth.js';
import { get } from '../db.js';
import * as catalog from '../catalog.js';
import {
  deleteProvider,
  listProviders,
  saveProvider,
  testProviderById,
  testProviderDraft,
} from '../providers.js';
import { ApiError, toInt } from '../util.js';
import { ffprobeAvailable } from '../streamcheck.js';
import { getMemoryStats } from '../memory.js';

export const adminApi = express.Router();

// The /auth endpoint shares the backoff state in auth.js with requireAdmin below,
// so guessing against any admin route counts the same as guessing here.
adminApi.post('/auth', async (req, res, next) => {
  const blocked = authBlockedMs(req);
  if (blocked > 0) {
    res.set('Retry-After', String(Math.ceil(blocked / 1000)));
    return next(new ApiError(429, 'too_many_requests', 'Too many failed attempts. Try again later.'));
  }
  if (!checkAdminToken(req.body?.token)) {
    const wait = authBackoffMs(req);
    if (wait > 0) {
      res.set('Retry-After', String(Math.ceil(wait / 1000)));
      return next(new ApiError(429, 'too_many_requests', 'Too many failed attempts. Try again later.'));
    }
    recordAuthFailure(req);
    return next(new ApiError(401, 'unauthorized', 'That admin token is not right.'));
  }
  recordAuthSuccess(req);
  res.json({ ok: true });
});

adminApi.use(requireAdmin);

adminApi.get('/overview', async (_req, res) => {
  const providers = listProviders();
  const reports = get('SELECT COUNT(*) AS n FROM reports WHERE resolved = 0').n;
  const watchlist = get('SELECT COUNT(*) AS n FROM watchlist').n;
  const progress = get('SELECT COUNT(*) AS n FROM progress').n;
  const syncedAt = catalog.collectionsSyncedAt();
  res.json({
    siteName: config.siteName,
    version: config.version,
    tmdb: tmdbConfigured(),
    ffprobe: await ffprobeAvailable(),
    adminTokenFromEnv: config.adminTokenSource === 'env',
    catalog: catalog.catalogStats(),
    providers: {
      total: providers.length,
      enabled: providers.filter((p) => p.enabled).length,
      direct: providers.filter((p) => p.kind === 'direct').length,
      embed: providers.filter((p) => p.kind === 'embed').length,
    },
    reportsOpen: reports,
    watchlistEntries: watchlist,
    progressEntries: progress,
    collectionsSyncedAt: syncedAt,
    memory: getMemoryStats(),
  });
});

adminApi.get('/providers', (_req, res) => {
  res.json({ providers: listProviders() });
});

adminApi.post('/providers', (req, res) => {
  const provider = saveProvider(req.body || {});
  res.status(201).json({ provider });
});

adminApi.post('/providers/test', async (req, res) => {
  res.json(await testProviderDraft(req.body || {}));
});

adminApi.post('/providers/:id/test', async (req, res) => {
  res.json(await testProviderById(req.params.id));
});

adminApi.delete('/providers/:id', (req, res) => {
  res.json(deleteProvider(req.params.id));
});

adminApi.get('/reports', (req, res) => {
  const resolvedParam = req.query.resolved;
  const resolved = resolvedParam === '1' ? true : resolvedParam === '0' ? false : null;
  res.json({ reports: catalog.listReports({ resolved }) });
});

adminApi.post('/reports/:id/resolve', (req, res) => {
  const id = toInt(req.params.id, null);
  if (id === null || id <= 0) throw new ApiError(400, 'bad_request', 'Invalid report id.');
  res.json(catalog.resolveReport(id));
});

adminApi.post('/sync', async (_req, res) => {
  if (!tmdbConfigured()) throw new ApiError(400, 'tmdb_not_configured', 'Set TMDB_API_KEY or TMDB_READ_TOKEN to sync TMDB collections.');
  const result = await catalog.refreshCollections({ force: true });
  res.json({ ...result, catalog: catalog.catalogStats() });
});

adminApi.get('/tmdb/search', async (req, res) => {
  if (!tmdbConfigured()) throw new ApiError(400, 'tmdb_not_configured', 'TMDB is not configured.');
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';
  res.json({ items: await catalog.adminTmdbSearch(q) });
});

adminApi.post('/import', async (req, res) => {
  if (!tmdbConfigured()) throw new ApiError(400, 'tmdb_not_configured', 'TMDB is not configured.');
  const { type, tmdbId } = req.body || {};
  const title = await catalog.importTmdb(type, tmdbId);
  res.status(201).json({ title });
});
