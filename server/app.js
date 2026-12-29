import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { config } from './config.js';
import { seedProviders } from './providers.js';
import { ApiError } from './util.js';
import { TmdbError } from './tmdb.js';
import { api } from './routes/api.js';
import { adminApi } from './routes/admin.js';
import { readInlineCss, stampInlineCss, INLINE_CSS_PLACEHOLDER } from '../scripts/shell-css.mjs';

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

function etagFor(body) {
  return `"${crypto.createHash('sha1').update(body).digest('base64url')}"`;
}

function wantsGzip(req) {
  // Honor q-values: `gzip;q=0` explicitly refuses gzip.
  const header = String(req.headers['accept-encoding'] || '');
  return header.split(',').some((part) => {
    const [token, ...params] = part.trim().split(';').map((s) => s.trim());
    if (!/^gzip$/i.test(token)) return false;
    const q = params.find((p) => /^q=/i.test(p));
    if (!q) return true;
    const value = Number(q.slice(2));
    return Number.isFinite(value) ? value > 0 : true;
  });
}

function etagMatches(headerValue, etag) {
  if (!headerValue) return false;
  const raw = String(headerValue).trim();
  if (raw === '*') return true;
  const want = etag.replace(/^W\//, '');
  return raw.split(',').some((part) => part.trim().replace(/^W\//, '') === want);
}

const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.mjs', '.json', '.svg', '.txt']);

// Shell cache: template + inlined full CSS (dev), or the pre-stamped built
// shell, with gzip and ETags computed once per change.
let shellCache = null;
function loadShell(publicDir) {
  const templatePath = path.join(publicDir, 'index.html');
  const templateStat = fs.statSync(templatePath);
  const template = fs.readFileSync(templatePath, 'utf8');
  const needsCss = template.includes(INLINE_CSS_PLACEHOLDER);
  const cssPath = path.join(publicDir, 'css', 'app.css');
  const cssStat = needsCss ? fs.statSync(cssPath) : null;
  if (
    shellCache &&
    shellCache.dir === publicDir &&
    shellCache.templateMtime === templateStat.mtimeMs &&
    shellCache.templateSize === templateStat.size &&
    shellCache.cssMtime === (cssStat?.mtimeMs ?? 0) &&
    shellCache.cssSize === (cssStat?.size ?? 0)
  ) {
    return shellCache;
  }
  const html = needsCss ? stampInlineCss(template, readInlineCss(cssPath)) : template;
  const body = Buffer.from(html, 'utf8');
  const gzip = zlib.gzipSync(body);
  shellCache = {
    dir: publicDir,
    templateMtime: templateStat.mtimeMs,
    templateSize: templateStat.size,
    cssMtime: cssStat?.mtimeMs ?? 0,
    cssSize: cssStat?.size ?? 0,
    html,
    body,
    gzip,
    etag: etagFor(body),
    gzipEtag: etagFor(gzip),
  };
  return shellCache;
}

/** Serves index.html with gzip + ETag; dev templates get the inlined app CSS generated. */
function serveSpaShell(req, res, publicDir) {
  try {
    const shell = loadShell(publicDir);
    const useGzip = wantsGzip(req);
    const etag = useGzip ? shell.gzipEtag : shell.etag;
    res.set('Cache-Control', 'no-cache');
    res.set('Vary', 'Accept-Encoding');
    res.set('ETag', etag);
    if (etagMatches(req.headers['if-none-match'], etag)) return res.status(304).end();
    const body = useGzip ? shell.gzip : shell.body;
    res.type('text/html; charset=utf-8');
    if (useGzip) res.set('Content-Encoding', 'gzip');
    res.set('Content-Length', String(body.length));
    return res.end(req.method === 'HEAD' ? undefined : body);
  } catch (err) {
    console.error('[spa] failed to serve shell:', err?.stack || err);
    return res.status(500).type('text/plain; charset=utf-8').send('Failed to load the app shell.');
  }
}

export function createApp({ seed = true } = {}) {
  if (seed) seedProviders();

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

  /* Static-asset serving with in-memory gzip + ETag revalidation.
   * Unhashed `/js`, `/css` and `/vendor` URLs change between deploys, and
   * ES module imports cannot be cache-busted per file, so they use
   * `no-cache` + strong ETag/304 instead of a long max-age (browsers keep
   * the bytes and revalidate cheaply, never mixing old and new modules).
   * Bytes + gzip are cached in memory per path and invalidated by size/mtime. */
  const fileCache = new Map(); // absolute path -> { mtimeMs, size, body, gzip, etag, gzipEtag }
  function loadFileAsset(file) {
    const stat = fs.statSync(file);
    const cached = fileCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
    const body = fs.readFileSync(file);
    const gzip = zlib.gzipSync(body);
    const entry = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      body,
      gzip,
      etag: etagFor(body),
      gzipEtag: etagFor(gzip),
    };
    fileCache.set(file, entry);
    return entry;
  }
  function serveStaticFile(req, res, file, { cacheControl = 'no-cache' } = {}) {
    let asset;
    try {
      asset = loadFileAsset(file);
    } catch {
      return false;
    }
    const ext = path.extname(file).toLowerCase();
    const compressible = COMPRESSIBLE.has(ext);
    const useGzip = compressible && wantsGzip(req);
    const etag = useGzip ? asset.gzipEtag : asset.etag;
    res.set('Cache-Control', cacheControl);
    if (compressible) res.set('Vary', 'Accept-Encoding');
    res.set('ETag', etag);
    if (etagMatches(req.headers['if-none-match'], etag)) {
      res.status(304).end();
      return true;
    }
    if (ext === '.js' || ext === '.mjs') res.type('application/javascript');
    else if (ext === '.css') res.type('text/css');
    const body = useGzip ? asset.gzip : asset.body;
    if (useGzip) res.set('Content-Encoding', 'gzip');
    res.set('Content-Length', String(body.length));
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }

  const hlsFile = path.join(config.root, 'node_modules', 'hls.js', 'dist', 'hls.min.js');
  if (fs.existsSync(hlsFile)) {
    app.get('/vendor/hls.min.js', (req, res, next) => {
      if (!serveStaticFile(req, res, hlsFile, { cacheControl: 'no-cache' })) return next();
    });
  }
  // dash.js for DASH playback, lazily loaded only when a DASH source is
  // selected (mirrors the hls.js vendor route; CSP script-src 'self').
  const dashFile = path.join(config.root, 'node_modules', 'dashjs', 'dist', 'modern', 'umd', 'dash.all.min.js');
  if (fs.existsSync(dashFile)) {
    app.get('/vendor/dashjs.min.js', (req, res, next) => {
      if (!serveStaticFile(req, res, dashFile, { cacheControl: 'no-cache' })) return next();
    });
  }

  app.use('/api/admin', adminApi);
  app.use('/api', api);

  app.use('/api', (_req, _res, next) => next(new ApiError(404, 'not_found', 'API route not found.')));

  /* Public dir: built (minified) assets win when present — `npm run build`
   * writes dist/public; otherwise readable sources serve. PUBLIC_DIR forces
   * a choice (tests pin it to `public` so a stale local build never leaks
   * into the suite). The SPA shell's inline full CSS is generated from
   * css/app.css on every request in dev (mtime-cached), pre-stamped at
   * build time in dist — either way app.css is the only CSS source. */
  const publicDir = resolvePublicDir();

  // Explicit `/index.html` must go through the shell stamping too, not raw express.static.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path !== '/index.html') return next();
    serveSpaShell(req, res, publicDir);
  });

  // JS/CSS modules: gzip + ETag/304 revalidation, no long max-age.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (!req.path.startsWith('/js/') && !req.path.startsWith('/css/')) return next();
    const file = path.join(publicDir, req.path);
    if (!file.startsWith(`${publicDir}${path.sep}`)) return next();
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return next();
    }
    if (!stat.isFile()) return next();
    if (!serveStaticFile(req, res, file, { cacheControl: 'no-cache' })) return next();
  });
  app.use(
    express.static(publicDir, {
      index: false,
      etag: true,
      setHeaders(res, filePath) {
        // Static images (favicon) are stable per deploy: cache a week.
        // The HTML shell is served by the fallback below (inlined full CSS
        // generated in dev; pre-stamped file in dist builds).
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
    if (res.headersSent) {
      // Headers already went out, so an error response cannot replace them;
      // destroy the connection instead of leaving the client hanging.
      if (!res.writableEnded && !res.destroyed) res.destroy();
      return;
    }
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
