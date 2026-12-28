import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { seedProviders } from './providers.js';
import { seedDemoCatalog } from './catalog.js';
import { ApiError } from './util.js';
import { TmdbError } from './tmdb.js';
import { api } from './routes/api.js';
import { adminApi } from './routes/admin.js';

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  // Stremio addons run in the browser: posters, streams and JSON fetches come from addon hosts.
  "img-src 'self' data: https:",
  "media-src 'self' blob: https:",
  "connect-src 'self' https:",
  'frame-src https:',
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

export function createApp({ seed = true } = {}) {
  if (seed) seedProviders();
  if (seed && config.seedDemo) seedDemoCatalog();

  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Content-Security-Policy', CSP);
    next();
  });

  app.use('/api', express.json({ limit: '128kb' }));

  const hlsFile = path.join(config.root, 'node_modules', 'hls.js', 'dist', 'hls.min.js');
  if (fs.existsSync(hlsFile)) {
    app.get('/vendor/hls.min.js', (_req, res) => {
      res.set('Cache-Control', 'public, max-age=86400');
      res.type('application/javascript');
      res.sendFile(hlsFile);
    });
  }

  app.use('/api/admin', adminApi);
  app.use('/api', api);

  app.use('/api', (_req, _res, next) => next(new ApiError(404, 'not_found', 'API route not found.')));

  const publicDir = path.join(config.root, 'public');
  app.use(express.static(publicDir, { index: 'index.html', etag: true }));

  // SPA fallback: anything that is not an API call or a real file serves index.html.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api/') || req.path === '/api') return next();
    if (path.extname(req.path)) return next();
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  app.use((req, res) => {
    if (req.path.startsWith('/api/') || req.path === '/api') {
      return res.status(404).json({ error: { code: 'not_found', message: 'Not found.' } });
    }
    return res.status(404).type('text/plain; charset=utf-8').send('Not found');
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (res.headersSent) return;
    if (err instanceof ApiError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.extra || {}) } });
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'bad_json', message: 'Request body is not valid JSON.' } });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: { code: 'too_large', message: 'Request body is too large.' } });
    }
    if (err instanceof TmdbError) {
      const status = err.status >= 400 && err.status < 600 ? err.status : 502;
      return res.status(status).json({ error: { code: 'tmdb_error', message: err.message || 'TMDB request failed.' } });
    }
    if (err?.status === 404) {
      return res.status(404).json({ error: { code: 'not_found', message: 'Not found.' } });
    }
    console.error('[error]', err?.stack || err);
    return res.status(500).json({ error: { code: 'internal', message: 'Something broke on the server.' } });
  });

  return app;
}
