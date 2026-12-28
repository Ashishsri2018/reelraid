import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { Readable } from 'node:stream';
import { config } from './config.js';
import { signProxyToken, verifyProxyToken } from './auth.js';
import { DEFAULT_UA } from './streamcheck.js';

/* ------------------------------------------------------------------ */
/* Bounded byte cache: HLS segments/small files and MP4 tail windows   */
/* ------------------------------------------------------------------ */

// Keeps repeat seeks and segment replays off slow CDNs without letting cached segments grow past
// config.proxyCacheBytes (PROXY_CACHE_MB, default 32 MiB; 0 disables both caches). Tail windows
// are bounded separately at TAIL_CACHE_MAX_ENTRIES × TAIL_WINDOW_BYTES (8 MiB max).
const SEGMENT_CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const SEGMENT_CACHE_MAX_ENTRIES = 2048;
const BYTE_CACHE_TTL_MS = 10 * 60 * 1000;
// Non-faststart MP4s keep their moov atom at the end; the browser probes the last bytes before
// it can start playback. Prefetching that window turns the probe into a memory hit.
const TAIL_WINDOW_BYTES = 512 * 1024;
const TAIL_CACHE_MAX_ENTRIES = 16;
const TAIL_RETRY_AFTER_MS = 5 * 60 * 1000;

const segmentCache = new Map(); // cache key -> { buf, contentType, expiresAt }
let segmentCacheBytes = 0;
const tailCache = new Map(); // cache key -> { buf, start, end, total, contentType, expiresAt }
const tailInFlight = new Set();
const tailFailedAt = new Map();

function cacheBudgetBytes() {
  return Math.max(0, Number(config.proxyCacheBytes) || 0);
}

/** Test/debug hook: current cache occupancy. */
export function proxyCacheStats() {
  return { bytes: segmentCacheBytes, segments: segmentCache.size, tails: tailCache.size };
}

/** Drops every cached segment and tail window (used by teardown/tests). */
export function clearProxyCache() {
  segmentCache.clear();
  segmentCacheBytes = 0;
  tailCache.clear();
  tailInFlight.clear();
  tailFailedAt.clear();
}

function cacheKeyFor(payload) {
  const headers = Object.entries(payload.h || {}).sort(([a], [b]) => a.localeCompare(b));
  return crypto.createHash('sha256').update(`${payload.u}\n${JSON.stringify(headers)}`).digest('hex');
}

function lookupSegment(key) {
  const entry = segmentCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now() || entry.buf.length > cacheBudgetBytes()) {
    segmentCache.delete(key);
    segmentCacheBytes -= entry.buf.length;
    return null;
  }
  // Re-insert to mark most-recently-used.
  segmentCache.delete(key);
  segmentCache.set(key, entry);
  return entry;
}

function storeSegment(key, entry) {
  const budget = cacheBudgetBytes();
  if (budget <= 0 || entry.buf.length > budget || entry.buf.length > SEGMENT_CACHE_MAX_ENTRY_BYTES) return;
  const prior = segmentCache.get(key);
  if (prior) {
    segmentCache.delete(key);
    segmentCacheBytes -= prior.buf.length;
  }
  while (
    segmentCache.size > 0 &&
    (segmentCacheBytes + entry.buf.length > budget || segmentCache.size >= SEGMENT_CACHE_MAX_ENTRIES)
  ) {
    const [oldKey, oldEntry] = segmentCache.entries().next().value;
    segmentCache.delete(oldKey);
    segmentCacheBytes -= oldEntry.buf.length;
  }
  segmentCache.set(key, entry);
  segmentCacheBytes += entry.buf.length;
}

function lookupTail(key, rangeStart) {
  if (cacheBudgetBytes() <= 0) return null;
  const entry = tailCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    tailCache.delete(key);
    return null;
  }
  if (rangeStart < entry.start || rangeStart > entry.end) return null;
  return entry;
}

function storeTail(key, entry) {
  if (cacheBudgetBytes() <= 0) return;
  tailCache.delete(key);
  while (tailCache.size >= TAIL_CACHE_MAX_ENTRIES) {
    tailCache.delete(tailCache.keys().next().value);
  }
  tailCache.set(key, entry);
}

function openRangeStart(rangeHeader) {
  const m = /^bytes=(\d+)-$/i.exec(String(rangeHeader || '').trim());
  return m ? Number(m[1]) : null;
}

function parseContentRange(header) {
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(String(header || '').trim());
  return m ? { start: Number(m[1]), end: Number(m[2]), total: Number(m[3]) } : null;
}

function sendCachedSegment(req, res, entry) {
  res.status(200);
  res.set({
    'Content-Type': entry.contentType,
    'Content-Length': String(entry.buf.length),
    'Cache-Control': 'public, max-age=3600',
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
  });
  if (req.method === 'HEAD') return res.end();
  return res.end(entry.buf);
}

function scheduleTailPrefetch(key, finalUrl, providerHeaders, total, contentType) {
  if (cacheBudgetBytes() <= 0 || !Number.isFinite(total) || total <= TAIL_WINDOW_BYTES) return;
  if (tailCache.has(key) || tailInFlight.has(key)) return;
  const failedAt = tailFailedAt.get(key);
  if (failedAt && Date.now() - failedAt < TAIL_RETRY_AFTER_MS) return;
  if (tailFailedAt.size > 512) tailFailedAt.clear();
  tailInFlight.add(key);
  const start = total - TAIL_WINDOW_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(config.proxyConnectTimeoutMs, 15000));
  (async () => {
    let fetched = null;
    try {
      fetched = await fetchUpstream(finalUrl, {
        method: 'GET',
        range: `bytes=${start}-`,
        providerHeaders,
        clientSignal: controller.signal,
      });
      const { upstream } = fetched;
      const span = parseContentRange(upstream.headers.get('content-range'));
      // Only accept an exact partial of the expected tail; a 200 (Range ignored) or a shifted
      // range would mean buffering the whole file — cancel it and back off.
      if (upstream.status !== 206 || !span || span.start !== start || span.end !== total - 1 || span.total !== total) {
        upstream.body?.cancel().catch(() => {});
        tailFailedAt.set(key, Date.now());
        return;
      }
      if (!upstream.body) {
        tailFailedAt.set(key, Date.now());
        return;
      }
      const reader = upstream.body.getReader();
      const chunks = [];
      let received = 0;
      let overflow = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        received += value.byteLength;
        if (received > TAIL_WINDOW_BYTES) {
          overflow = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(Buffer.from(value));
      }
      if (overflow || received !== TAIL_WINDOW_BYTES) {
        tailFailedAt.set(key, Date.now());
        return;
      }
      storeTail(key, {
        buf: Buffer.concat(chunks, received),
        start,
        end: total - 1,
        total,
        contentType,
        expiresAt: Date.now() + BYTE_CACHE_TTL_MS,
      });
    } catch {
      tailFailedAt.set(key, Date.now());
    } finally {
      clearTimeout(timer);
      try {
        fetched?.release?.();
      } catch {
        /* ignore */
      }
      tailInFlight.delete(key);
    }
  })();
}

/* ------------------------------------------------------------------ */
/* SSRF guard: never let the proxy touch loopback / private networks   */
/* ------------------------------------------------------------------ */

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

const BLOCKED_V4 = [
  ['0.0.0.0', '0.255.255.255'],
  ['10.0.0.0', '10.255.255.255'],
  ['100.64.0.0', '100.127.255.255'],
  ['127.0.0.0', '127.255.255.255'],
  ['169.254.0.0', '169.255.255.255'],
  ['172.16.0.0', '172.31.255.255'],
  ['192.0.0.0', '192.0.2.255'],
  ['192.168.0.0', '192.168.255.255'],
  ['198.18.0.0', '198.19.255.255'],
  ['198.51.100.0', '198.51.100.255'],
  ['203.0.113.0', '203.0.113.255'],
  ['224.0.0.0', '255.255.255.255'],
].map(([a, b]) => [ipv4ToInt(a), ipv4ToInt(b)]);

function isBlockedIpv4(ip) {
  const n = ipv4ToInt(ip);
  if (n === null) return true;
  return BLOCKED_V4.some(([lo, hi]) => n >= lo && n <= hi);
}

function expandIpv6(ip) {
  let addr = ip.toLowerCase().split('%')[0];
  if (addr.includes('.')) {
    // Embedded dotted-quad tail (e.g. ::ffff:127.0.0.1) → convert to two hextets.
    const lastColon = addr.lastIndexOf(':');
    const v4 = ipv4ToInt(addr.slice(lastColon + 1));
    if (v4 === null) return null;
    addr = `${addr.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 && head.length !== 8) return null;
  if (missing < 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail].map((g) => Number.parseInt(g, 16));
  if (groups.length !== 8 || groups.some((g) => !Number.isFinite(g) || g < 0 || g > 0xffff)) return null;
  return groups;
}

function isBlockedIpv6(ip) {
  const g = expandIpv6(ip);
  if (!g) return true;
  const allZeroPrefix = g.slice(0, 5).every((x) => x === 0);
  if (allZeroPrefix && g[5] === 0) {
    // ::, ::1, and IPv4-compatible ::a.b.c.d
    if (g[6] === 0 && g[7] <= 1) return true;
    return isBlockedIpv4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  if (allZeroPrefix && g[5] === 0xffff) {
    // IPv4-mapped ::ffff:a.b.c.d
    return isBlockedIpv4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  if (g[0] === 0x64 && g[1] === 0xff9b) {
    // NAT64 64:ff9b::/96
    return isBlockedIpv4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard-only 100::/64
  return false;
}

export function isBlockedAddress(address) {
  if (net.isIPv4(address)) return isBlockedIpv4(address);
  if (net.isIPv6(address)) return isBlockedIpv6(address);
  return true;
}

const dnsCache = new Map();

async function resolvePublic(hostname) {
  // WHATWG URL keeps the brackets on IPv6 literals (e.g. "[::1]"); net.isIP needs them stripped.
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new ProxyError(403, 'Host is not allowed.');
  }
  if (net.isIP(host)) {
    if (isBlockedAddress(host)) throw new ProxyError(403, 'Refusing to fetch a private or loopback address.');
    return;
  }
  const cached = dnsCache.get(host);
  let addresses;
  if (cached && Date.now() - cached.at < 30_000) {
    addresses = cached.addresses;
  } else {
    try {
      const list = await dns.lookup(host, { all: true, verbatim: true });
      addresses = list.map((a) => a.address);
    } catch {
      throw new ProxyError(502, `Could not resolve host ${host}.`);
    }
    if (dnsCache.size > 500) dnsCache.clear();
    dnsCache.set(host, { addresses, at: Date.now() });
  }
  if (!addresses.length) throw new ProxyError(502, `Could not resolve host ${host}.`);
  for (const addr of addresses) {
    if (isBlockedAddress(addr)) throw new ProxyError(403, 'Refusing to fetch a private or loopback address.');
  }
}

export class ProxyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function assertPublicUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new ProxyError(400, 'Invalid upstream URL.');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new ProxyError(400, 'Only http(s) URLs can be proxied.');
  }
  if (u.username || u.password) throw new ProxyError(400, 'Credentials in upstream URLs are not allowed.');
  await resolvePublic(u.hostname);
  return u;
}

/* ------------------------------------------------------------------ */
/* Nested HLS URLs: same site (or allowlisted) + public host only      */
/* ------------------------------------------------------------------ */

function coarseDomain(host) {
  const parts = host.split('.');
  return parts.length <= 2 ? host : parts.slice(-2).join('.');
}

function nestedHostAllowed(targetHost, parentHost) {
  const t = targetHost.toLowerCase().replace(/\.$/, '');
  const p = parentHost.toLowerCase().replace(/\.$/, '');
  if (t === p) return true;
  if (t.endsWith(`.${p}`) || p.endsWith(`.${t}`)) return true;
  // Two-label suffix match covers CDN subdomains (e.g. archive.org → dn600.us.archive.org).
  if (coarseDomain(t) === coarseDomain(p)) return true;
  return config.proxyAllowHosts.some((allowed) => t === allowed || t.endsWith(`.${allowed}`));
}

function rejectLiteralPrivateHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(h) && isBlockedAddress(h)) return true;
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal');
}

function rewriteNestedUri(ref, baseUrl, providerHeaders, { crossHost = false } = {}) {
  if (!ref || /^(data|blob|skd):/i.test(ref)) return null;
  let abs;
  try {
    abs = new URL(ref, baseUrl);
  } catch {
    return null;
  }
  if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return null;
  if (abs.username || abs.password) return null;
  if (rejectLiteralPrivateHost(abs.hostname)) return null;
  if (!crossHost && !nestedHostAllowed(abs.hostname, new URL(baseUrl).hostname)) return null;
  const token = signProxyToken(abs.href, providerHeaders, config.proxyTokenTtlMs, { crossHost });
  return `/api/proxy?t=${token}`;
}

/**
 * Rewrites every URI in an HLS playlist (variant streams, segments, keys, maps) to signed proxy URLs.
 * `options.crossHost` allows public off-site URIs and propagates the capability to nested tokens;
 * the SSRF guard still runs for every fetch.
 */
export function rewriteManifest(text, baseUrl, providerHeaders = {}, options = {}) {
  const crossHost = options?.crossHost === true;
  const lines = text.split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      out.push(line);
      continue;
    }
    if (trimmed.startsWith('#')) {
      out.push(
        line.replace(/URI="([^"]+)"/g, (whole, uri) => {
          const next = rewriteNestedUri(uri, baseUrl, providerHeaders, { crossHost });
          return next ? `URI="${next}"` : whole;
        }),
      );
    } else {
      out.push(rewriteNestedUri(trimmed, baseUrl, providerHeaders, { crossHost }) || trimmed);
    }
  }
  return out.join('\n');
}

/* ------------------------------------------------------------------ */
/* Upstream fetch with manual redirects, connect timeout, abort wiring */
/* ------------------------------------------------------------------ */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function fetchUpstream(startUrl, { method, range, providerHeaders, clientSignal }) {
  let current = startUrl;
  const maxHops = 5;

  for (let hop = 0; hop <= maxHops; hop++) {
    await assertPublicUrl(current);

    const controller = new AbortController();
    let abortReason = 'client closed';
    const onClientAbort = () => controller.abort(new Error(abortReason));
    if (clientSignal.aborted) throw new ProxyError(499, 'Client closed the connection.');
    clientSignal.addEventListener('abort', onClientAbort, { once: true });
    const timer = setTimeout(() => {
      abortReason = 'upstream timed out';
      controller.abort(new Error(abortReason));
    }, config.proxyConnectTimeoutMs);

    let upstream;
    try {
      upstream = await fetch(current, {
        method: method === 'HEAD' ? 'HEAD' : 'GET',
        headers: {
          'User-Agent': DEFAULT_UA,
          Accept: '*/*',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept-Encoding': 'identity',
          ...(range ? { Range: range } : {}),
          ...providerHeaders,
        },
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      clientSignal.removeEventListener('abort', onClientAbort);
      if (clientSignal.aborted) throw new ProxyError(499, 'Client closed the connection.');
      const msg = String(err?.message || err);
      if (msg.includes('timed out')) throw new ProxyError(504, 'Upstream timed out.');
      throw new ProxyError(502, `Upstream fetch failed: ${err?.cause?.code || err?.name || 'network error'}`);
    }
    clearTimeout(timer);

    if (REDIRECT_STATUSES.has(upstream.status)) {
      const location = upstream.headers.get('location');
      upstream.body?.cancel().catch(() => {});
      clientSignal.removeEventListener('abort', onClientAbort);
      if (!location) throw new ProxyError(502, 'Upstream redirect had no Location header.');
      if (hop === maxHops) throw new ProxyError(502, 'Too many upstream redirects.');
      current = new URL(location, current).href;
      continue;
    }

    // Headers are in; keep the abort listener attached so a client disconnect cancels the body.
    return { upstream, finalUrl: upstream.url || current, release: () => clientSignal.removeEventListener('abort', onClientAbort) };
  }
  throw new ProxyError(502, 'Too many upstream redirects.');
}

/* ------------------------------------------------------------------ */
/* Route handler                                                       */
/* ------------------------------------------------------------------ */

function guessContentType(pathname) {
  const ext = (pathname.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
  if (ext === '.mp4' || ext === '.m4v') return 'video/mp4';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mkv') return 'video/x-matroska';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.m3u8') return 'application/vnd.apple.mpegurl';
  if (ext === '.ts') return 'video/mp2t';
  if (ext === '.m4s') return 'video/iso.segment';
  return 'application/octet-stream';
}

function looksLikeManifest(upstream, finalUrl) {
  const ct = String(upstream.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('mpegurl')) return true;
  const path = new URL(finalUrl).pathname;
  if (/\.m3u8$/i.test(path)) return true;
  return false;
}

export async function proxyHandler(req, res) {
  const token = typeof req.query.t === 'string' ? req.query.t : '';
  const payload = verifyProxyToken(token);
  if (!payload) {
    return res.status(403).json({ error: { code: 'bad_token', message: 'Stream link is invalid or expired. Reload the page.' } });
  }

  const clientAbort = new AbortController();
  let finished = false;
  res.on('close', () => {
    if (!finished && !res.writableEnded) clientAbort.abort();
  });

  const requestRange = typeof req.headers.range === 'string' ? req.headers.range : undefined;
  const cacheKey = cacheKeyFor(payload);

  // Repeat HLS segment / small file request: answer from the bounded byte cache.
  if (!requestRange && (req.method === 'GET' || req.method === 'HEAD')) {
    const cached = lookupSegment(cacheKey);
    if (cached) return sendCachedSegment(req, res, cached);
  }

  // MP4 tail probe (e.g. moov atom at end of a non-faststart file): serve from the prefetched tail.
  const rangeStart = openRangeStart(requestRange);
  if (rangeStart !== null) {
    const tail = lookupTail(cacheKey, rangeStart);
    if (tail) {
      const slice = tail.buf.subarray(rangeStart - tail.start);
      res.status(206);
      res.set({
        'Content-Type': tail.contentType,
        'Content-Length': String(slice.length),
        'Content-Range': `bytes ${rangeStart}-${tail.end}/${tail.total}`,
        'Cache-Control': 'public, max-age=3600',
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
      });
      if (req.method === 'HEAD') return res.end();
      return res.end(slice);
    }
  }

  let fetched = null;
  try {
    fetched = await fetchUpstream(payload.u, {
      method: req.method,
      range: requestRange,
      providerHeaders: payload.h,
      clientSignal: clientAbort.signal,
    });
    const { upstream, finalUrl } = fetched;

    if (upstream.status >= 400 || ![200, 206, 416].includes(upstream.status)) {
      upstream.body?.cancel().catch(() => {});
      return res.status(502).json({
        error: { code: 'upstream_error', message: `Upstream responded ${upstream.status}.` },
      });
    }

    // --- HLS manifest: rewrite every URI to a signed proxy URL ---
    if (looksLikeManifest(upstream, finalUrl)) {
      const ct = String(upstream.headers.get('content-type') || '').toLowerCase();
      const len = Number(upstream.headers.get('content-length') || 0);
      if (len > 8 * 1024 * 1024) {
        upstream.body?.cancel().catch(() => {});
        return res.status(502).json({ error: { code: 'manifest_too_large', message: 'HLS manifest is unreasonably large.' } });
      }
      let text = '';
      try {
        if (ct.startsWith('video/')) {
          upstream.body?.cancel().catch(() => {});
          return res.status(502).json({ error: { code: 'not_hls', message: 'Expected an HLS manifest but got video data.' } });
        }
        text = await upstream.text();
      } catch {
        return res.status(502).json({ error: { code: 'upstream_error', message: 'Failed to read HLS manifest.' } });
      }
      if (text.length > 4 * 1024 * 1024 || !text.trimStart().startsWith('#EXTM3U')) {
        return res.status(502).json({ error: { code: 'not_hls', message: 'Upstream did not return a valid HLS manifest.' } });
      }
      const rewritten = rewriteManifest(text, finalUrl, payload.h, { crossHost: payload.x === true });
      res.status(200);
      res.set({
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Cache-Control': 'private, max-age=10',
        'Access-Control-Allow-Origin': '*',
      });
      return res.send(rewritten);
    }

    // --- Progressive video: stream bytes through with Range support ---
    const upstreamType = String(upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const contentType = upstreamType.startsWith('video/') ? upstreamType : guessContentType(new URL(finalUrl).pathname);
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=3600',
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
    };
    const contentLength = upstream.headers.get('content-length');
    const contentRange = upstream.headers.get('content-range');
    if (contentLength) headers['Content-Length'] = contentLength;
    if (contentRange) headers['Content-Range'] = contentRange;

    if (req.method === 'HEAD' || !upstream.body) {
      upstream.body?.cancel().catch(() => {});
      res.writeHead(upstream.status, headers);
      return res.end();
    }

    // Warm the last-window cache for progressive video so the browser's tail seek is instant.
    const isSegmentType = contentType === 'video/mp2t' || contentType === 'video/iso.segment';
    const contentSpan = parseContentRange(contentRange);
    if (req.method === 'GET' && contentType.startsWith('video/') && !isSegmentType) {
      const total = contentSpan ? contentSpan.total : Number(contentLength);
      if (Number.isFinite(total) && (rangeStart === null || rangeStart === 0)) {
        scheduleTailPrefetch(cacheKey, finalUrl, payload.h, total, contentType);
      }
    }

    // Cache complete small 200 bodies (HLS segments, keys, init parts, small files) while relaying.
    const declaredLength = Number(contentLength);
    const cacheable =
      cacheBudgetBytes() > 0 &&
      req.method === 'GET' &&
      !requestRange &&
      upstream.status === 200 &&
      Number.isFinite(declaredLength) &&
      declaredLength > 0 &&
      declaredLength <= SEGMENT_CACHE_MAX_ENTRY_BYTES &&
      declaredLength <= cacheBudgetBytes();

    res.writeHead(upstream.status, headers);
    const nodeStream = Readable.fromWeb(upstream.body);
    let cacheChunks = cacheable ? [] : null;
    let cacheBytes = 0;
    if (cacheChunks) {
      nodeStream.on('data', (chunk) => {
        if (!cacheChunks) return;
        cacheBytes += chunk.length;
        if (cacheBytes > declaredLength) {
          cacheChunks = null;
          return;
        }
        cacheChunks.push(chunk);
      });
      nodeStream.on('end', () => {
        if (!cacheChunks || cacheBytes !== declaredLength) return;
        storeSegment(cacheKey, {
          buf: Buffer.concat(cacheChunks, cacheBytes),
          contentType,
          expiresAt: Date.now() + BYTE_CACHE_TTL_MS,
        });
        cacheChunks = null;
      });
    }
    nodeStream.on('error', () => {
      finished = true;
      if (!res.writableEnded) res.destroy();
    });
    res.on('close', () => {
      finished = true;
      nodeStream.destroy();
    });
    nodeStream.pipe(res);
    res.on('finish', () => {
      finished = true;
      fetched?.release();
    });
    return undefined;
  } catch (err) {
    if (err instanceof ProxyError) {
      if (err.status === 499 || res.headersSent || res.destroyed) return undefined;
      return res.status(err.status).json({ error: { code: 'proxy_error', message: err.message } });
    }
    console.error('[proxy] unexpected error:', err?.message || err);
    if (!res.headersSent && !res.destroyed) {
      return res.status(502).json({ error: { code: 'proxy_error', message: 'Proxy request failed.' } });
    }
    return undefined;
  }
}
