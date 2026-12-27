import dns from 'node:dns/promises';
import net from 'node:net';
import { Readable } from 'node:stream';
import { config } from './config.js';
import { signProxyToken, verifyProxyToken } from './auth.js';
import { DEFAULT_UA } from './streamcheck.js';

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

function rewriteNestedUri(ref, baseUrl, providerHeaders) {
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
  if (!nestedHostAllowed(abs.hostname, new URL(baseUrl).hostname)) return null;
  return `/api/proxy?t=${signProxyToken(abs.href, providerHeaders)}`;
}

/** Rewrites every URI in an HLS playlist (variant streams, segments, keys, maps) to signed proxy URLs. */
export function rewriteManifest(text, baseUrl, providerHeaders = {}) {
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
          const next = rewriteNestedUri(uri, baseUrl, providerHeaders);
          return next ? `URI="${next}"` : whole;
        }),
      );
    } else {
      out.push(rewriteNestedUri(trimmed, baseUrl, providerHeaders) || trimmed);
    }
  }
  return out.join('\n');
}

/* ------------------------------------------------------------------ */
/* Upstream fetch with manual redirects, connect timeout, abort wiring */
/* ------------------------------------------------------------------ */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function fetchUpstream(startUrl, { method, range, providerHeaders, clientSignal }) {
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

  let fetched = null;
  try {
    fetched = await fetchUpstream(payload.u, {
      method: req.method,
      range: typeof req.headers.range === 'string' ? req.headers.range : undefined,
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
      const rewritten = rewriteManifest(text, finalUrl, payload.h);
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

    res.writeHead(upstream.status, headers);
    const nodeStream = Readable.fromWeb(upstream.body);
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
