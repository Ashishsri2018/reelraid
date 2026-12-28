import crypto from 'node:crypto';
import { config } from './config.js';
import { ApiError, safeEqual } from './util.js';

const CID_COOKIE = 'rr_cid';
const CID_PATTERN = /^[a-f0-9-]{16,64}$/;
const ALLOWED_UPSTREAM_HEADERS = new Map([
  ['referer', 'Referer'],
  ['user-agent', 'User-Agent'],
  ['origin', 'Origin'],
  ['accept-language', 'Accept-Language'],
]);

export function sanitizeUpstreamHeaders(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [key, value] of Object.entries(input)) {
    const canonical = ALLOWED_UPSTREAM_HEADERS.get(String(key).toLowerCase());
    if (!canonical) continue;
    if (typeof value !== 'string') continue;
    const clean = value.replace(/[\r\n]/g, ' ').trim().slice(0, 600);
    if (clean) out[canonical] = clean;
  }
  return out;
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function hmac(data) {
  return crypto.createHmac('sha256', config.secret).update(data).digest('base64url');
}

/**
 * Signs an upstream stream URL (+ optional provider headers) into a short-lived proxy token.
 * `options.crossHost` marks a token allowed to rewrite nested HLS URIs hosted off-site
 * (used for browser-fetched Stremio streams whose manifests reference external CDNs).
 */
export function signProxyToken(url, headers = {}, ttlMs = config.proxyTokenTtlMs, options = {}) {
  const payload = { u: url, h: sanitizeUpstreamHeaders(headers), exp: Date.now() + ttlMs };
  if (options && options.crossHost === true) payload.x = 1;
  const body = b64url(JSON.stringify(payload));
  return `${body}.${hmac(body)}`;
}

/** Returns the decoded payload for a valid, unexpired token; null otherwise. */
export function verifyProxyToken(token) {
  if (typeof token !== 'string' || token.length > 8192) return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!safeEqual(sig, hmac(body))) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload.u !== 'string' || typeof payload.exp !== 'number') return null;
  if (payload.exp < Date.now()) return null;
  return { u: payload.u, h: sanitizeUpstreamHeaders(payload.h), exp: payload.exp, x: payload.x === 1 };
}

export function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

/** Anonymous client identity for watchlist/progress — a long-lived random cookie, nothing else. */
export function clientId(req, res, next) {
  const cookies = parseCookies(req);
  let cid = cookies[CID_COOKIE];
  if (!cid || !CID_PATTERN.test(cid)) {
    cid = crypto.randomUUID();
    res.append(
      'Set-Cookie',
      `${CID_COOKIE}=${cid}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`,
    );
  }
  req.clientId = cid;
  next();
}

export function requireAdmin(req, _res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token || !safeEqual(token, config.adminToken)) {
    return next(new ApiError(401, 'unauthorized', 'Admin token required.'));
  }
  next();
}

export function checkAdminToken(token) {
  return typeof token === 'string' && token.length > 0 && safeEqual(token, config.adminToken);
}
