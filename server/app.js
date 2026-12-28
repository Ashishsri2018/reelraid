import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { config } from './config.js';
import { seedProviders } from './providers.js';
import { seedDemoCatalog } from './catalog.js';
import { ApiError } from './util.js';
import { TmdbError } from './tmdb.js';
import { api } from './routes/api.js';
import { adminApi } from './routes/admin.js';
import { criticalCssFrom, stampCriticalCss, CRITICAL_CSS_PLACEHOLDER } from '../scripts/critical-css.mjs';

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

/** Built assets (dist/public) win when present; PUBLIC_DIR forces a choice. */
export function resolvePublicDir(root = config.root) {
  const forced = (process.env.PUBLIC_DIR || '').trim();
  if (forced) return path.resolve(root, forced);
  const dist = path.join(root, 'dist', 'public');
  if (fs.existsSync(path.join(dist, 'index.html')) && fs.existsSync(path.join(dist, 'css', 'app.css'))) {
    return dist;
  }
  return path.join(root, 'public');
}

// Dev shell cache: template + critical CSS, invalidated by css mtime.
let shellCache = null;
function loadShellTemplate(publicDir) {
  const templatePath = path.join(publicDir, 'index.html');
  const cssPath = path.join(publicDir, 'css', 'app.css');
  let templateMtime = 0;
  let cssMtime = 0;
  try {
    templateMtime = fs.statSync(templatePath).mtimeMs;
  } catch {
    /* missing template surfaces as a 500 below */
  }
  try {
    cssMtime = fs.statSync(cssPath).mtimeMs;
  } catch {
    /* missing css likewise */
  }
  if (shellCache && shellCache.dir === publicDir && shellCache.templateMtime === templateMtime && shellCache.cssMtime === cssMtime) {
    return shellCache.html;
  }
  const template = fs.readFileSync(templatePath, 'utf8');
  let html = template;
  if (template.includes(CRITICAL_CSS_PLACEHOLDER)) {
    html = stampCriticalCss(template, criticalCssFrom(fs.readFileSync(cssPath, 'utf8')).trimEnd());
  }
  shellCache = { dir: publicDir, templateMtime, cssMtime, html };
  return html;
}

/** Serves index.html; dev templates get their inline critical CSS generated. */
function serveSpaShell(req, res, publicDir) {
  try {
    const html = loadShellTemplate(publicDir);
    res.type('text/html; charset=utf-8');
    return res.end(req.method === 'HEAD' ? undefined : html);
  } catch (err) {
    console.error('[spa] failed to serve shell:', err?.stack || err);
    return res.status(500).type('text/plain; charset=utf-8').send('Failed to load the app shell.');
  }
}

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

  /* Static-asset serving with in-memory gzip + long cache headers.
   * The SPA shell (index.html) stays no-cache. Versioned assets under
   * /js, /css and /vendor/: `public, max-age=604800` + gzip (a ~3-7x wire
   * saving on text clients, computed once at boot, not per request).
   * Stale deployments are bounded by the 7-day max-age; bump the version
   * query (?v=) on asset URLs when a breaking cache-bust is needed. */
  const gzipCache = new Map(); // absolute path -> compressed Buffer
  function gzipped(file) {
    let buf = gzipCache.get(file);
    if (!buf) {
      buf = zlib.gzipSync(fs.readFileSync(file));
      gzipCache.set(file, buf);
    }
    return buf;
  }
  const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.mjs', '.json', '.svg', '.txt']);
  function serveStaticFile(req, res, file, { immutable = false } = {}) {
    const ext = path.extname(file).toLowerCase();
    res.set('Cache-Control', immutable ? 'public, max-age=604800' : 'no-cache');
    if (ext === '.js' || ext === '.mjs') res.type('application/javascript');
    else if (ext === '.css') res.type('text/css');
    const acceptsGzip = /(?:^|,)\s*gzip\s*(?:;|$)/.test(String(req.headers['accept-encoding'] || ''));
    if (acceptsGzip && COMPRESSIBLE.has(ext) && fs.existsSync(file)) {
      try {
        const buf = gzipped(file);
        res.set('Content-Encoding', 'gzip');
        res.set('Vary', 'Accept-Encoding');
        res.set('Content-Length', String(buf.length));
        return res.end(req.method === 'HEAD' ? undefined : buf);
      } catch {
        /* fall through to sendFile */
      }
    }
    return res.sendFile(file);
  }

  const hlsFile = path.join(config.root, 'node_modules', 'hls.js', 'dist', 'hls.min.js');
  if (fs.existsSync(hlsFile)) {
    app.get('/vendor/hls.min.js', (req, res) => {
      serveStaticFile(req, res, hlsFile, { immutable: true });
    });
  }

  app.use('/api/admin', adminApi);
  app.use('/api', api);

  app.use('/api', (_req, _res, next) => next(new ApiError(404, 'not_found', 'API route not found.')));

  /* Public dir: built (minified) assets win when present — `npm run build`
   * writes dist/public; otherwise readable sources serve. PUBLIC_DIR forces
   * a choice (tests pin it to `public` so a stale local build never leaks
   * into the suite). The SPA shell's inline critical CSS is generated from
   * css/app.css on every request in dev (mtime-cached), pre-stamped at
   * build time in dist — either way app.css is the only CSS source. */
  const publicDir = resolvePublicDir();

  // Versioned text assets get the gzip + long-cache treatment; everything
  // else (index.html shell, favicon) keeps the default express.static
  // behavior (etag, no-cache shell via the fallback below).
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (!req.path.startsWith('/js/') && !req.path.startsWith('/css/')) return next();
    const file = path.join(publicDir, req.path);
    if (!file.startsWith(`${publicDir}/`) || !fs.existsSync(file)) return next();
    return serveStaticFile(req, res, file, { immutable: true });
  });
  app.use(
    express.static(publicDir, {
      index: false,
      etag: true,
      setHeaders(res, filePath) {
        // Static images (favicon) are stable per deploy: cache a week.
        // The HTML shell is served by the fallback below (generated inline
        // critical CSS in dev; pre-stamped file in dist builds).
        if (/\.(svg|png|jpg|jpeg|gif|webp|ico)$/i.test(filePath)) {
          res.set('Cache-Control', 'public, max-age=604800');
        }
      },
    }),
  );

  // SPA fallback: anything that is not an API call or a real file serves index.html.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api/') || req.path === '/api') return next();
    if (path.extname(req.path)) return next();
    res.set('Cache-Control', 'no-cache');
    serveSpaShell(req, res, publicDir);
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
