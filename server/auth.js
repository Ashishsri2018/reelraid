import crypto from 'node:crypto';
import { config } from './config.js';
import { ApiError, safeEqual } from './util.js';

const CID_COOKIE = 'rr_cid';
// Server-issued ids are UUIDs; the cookie value is `${uuid}.${hmac}` so a client
// cannot squat or forge another client's identity (L8). Legacy bare UUIDs are
// accepted once and upgraded on the next response.
const CID_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CID_PATTERN = /^[0-9a-f-]{16,64}$/; // legacy accept shape (kept for upgrade path)
const ALLOWED_UPSTREAM_HEADERS = new Map([
  ['referer', 'Referer'],
  ['user-agent', 'User-Agent'],
  ['origin', 'Origin'],
  ['accept', 'Accept'],
  ['accept-language', 'Accept-Language'],
  ['sec-fetch-site', 'Sec-Fetch-Site'],
  ['sec-fetch-mode', 'Sec-Fetch-Mode'],
  ['sec-fetch-dest', 'Sec-Fetch-Dest'],
  ['sec-fetch-user', 'Sec-Fetch-User'],
]);

// Longest signed proxy token we accept. A raw upstream URL is capped at 8192
// characters and sanitized headers at 9 × 600, so the base64url payload plus
// signature comfortably fits here for ordinary values while still bounding
// verification work; unusually escape-heavy payloads fail closed as bad tokens.
export const MAX_PROXY_TOKEN_LENGTH = 24576;

export function sanitizeUpstreamHeaders(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [key, value] of Object.entries(input)) {
    const canonical = ALLOWED_UPSTREAM_HEADERS.get(String(key).toLowerCase());
    if (!canonical) continue;
    if (typeof value !== 'string') continue;
    // Collapse C0 controls (not just CR/LF) so signed token payload size and
    // header safety stay bounded for every control character.
    const clean = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 600);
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

function signCid(cid) {
  return `${cid}.${hmac(`rr_cid:${cid}`)}`;
}

function verifySignedCid(raw) {
  if (typeof raw !== 'string') return null;
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return null;
  const cid = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!CID_UUID_RE.test(cid)) return null;
  return safeEqual(sig, hmac(`rr_cid:${cid}`)) ? cid : null;
}

function isHttpsRequest(req) {
  if (req.secure) return true;
  const proto = req.headers?.['x-forwarded-proto'];
  return typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https';
}

/**
 * Signs an upstream stream URL (+ optional provider headers) into a short-lived proxy token.
 * `options.crossHost` marks a token allowed to rewrite nested HLS URIs hosted off-site
 * (used for browser-fetched Stremio streams whose manifests reference external CDNs).
 * `options.manifestOnly` marks a token restricted to manifest-only proxying: it may fetch a
 * manifest server-side and rewrite its references to direct URLs, but never proxies segments
 * or file bytes and is rejected on the DASH path-proxy route.
 */
export function signProxyToken(url, headers = {}, ttlMs = config.proxyTokenTtlMs, options = {}) {
  const payload = { u: url, h: sanitizeUpstreamHeaders(headers), exp: Date.now() + ttlMs };
  if (options && options.crossHost === true) payload.x = 1;
  if (options && options.manifestOnly === true) payload.m = 1;
  if (options && options.subtitleOnly === true) payload.s = 1;
  // Directory-scoped path-proxy token (DASH BaseURL/template refs only). Exact
  // file tokens must not be transplantable to sibling paths on the path route.
  if (options && options.baseDir === true) payload.b = 1;
  const body = b64url(JSON.stringify(payload));
  return `${body}.${hmac(body)}`;
}

/** Returns the decoded payload for a valid, unexpired token; null otherwise. */
export function verifyProxyToken(token) {
  if (typeof token !== 'string' || token.length > MAX_PROXY_TOKEN_LENGTH) return null;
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
  return {
    u: payload.u,
    h: sanitizeUpstreamHeaders(payload.h),
    exp: payload.exp,
    x: payload.x === 1,
    m: payload.m === 1,
    s: payload.s === 1,
    b: payload.b === 1,
  };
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
  const raw = cookies[CID_COOKIE];
  let cid = verifySignedCid(raw);
  let needsSet = !cid;
  if (!cid && raw && CID_UUID_RE.test(String(raw).trim())) {
    // Legacy unsigned UUID: accept once, then upgrade to the signed form.
    cid = String(raw).trim();
    needsSet = true;
  }
  if (!cid) cid = crypto.randomUUID();
  if (needsSet || !raw || !raw.startsWith(`${cid}.`)) {
    const secure = isHttpsRequest(req) ? '; Secure' : '';
    res.append(
      'Set-Cookie',
      `${CID_COOKIE}=${signCid(cid)}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${secure}`,
    );
  }
  req.clientId = cid;
  next();
}

/* ------------------------------------------------------------------ */
/* Admin brute-force backoff (shared by /auth and every bearer route).  */
/* Recording failures only in POST /auth let an attacker guess against  */
/* e.g. GET /overview at full speed, bypassing the delay entirely.      */
/* ------------------------------------------------------------------ */

const AUTH_WINDOW_MS = 10 * 60 * 1000;
const authAttempts = new Map(); // ip -> { failures, blockedUntil, firstAt }

function clientIp(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function authEntry(req) {
  const ip = clientIp(req);
  const entry = authAttempts.get(ip);
  if (!entry) return null;
  if (Date.now() - entry.firstAt > AUTH_WINDOW_MS) {
    authAttempts.delete(ip);
    return null;
  }
  return entry;
}

/** Remaining hard-block time (10+ failures inside the window), or 0. */
export function authBlockedMs(req) {
  const entry = authEntry(req);
  if (!entry?.blockedUntil) return 0;
  return Math.max(0, entry.blockedUntil - Date.now());
}

/** Exponential delay owed by the next *wrong* guess, or 0. A correct token is
 *  never delayed by this (it clears the slate); only wrong guesses queue behind it. */
export function authBackoffMs(req) {
  const entry = authEntry(req);
  if (!entry || entry.failures <= 2) return 0;
  return Math.min(2000 * 2 ** Math.min(entry.failures - 3, 6), 120_000);
}

export function recordAuthSuccess(req) {
  authAttempts.delete(clientIp(req));
}

export function recordAuthFailure(req) {
  const ip = clientIp(req);
  let entry = authAttempts.get(ip);
  if (!entry || Date.now() - entry.firstAt > AUTH_WINDOW_MS) {
    entry = { failures: 0, blockedUntil: 0, firstAt: Date.now() };
  }
  entry.failures += 1;
  if (entry.failures >= 10) entry.blockedUntil = Date.now() + AUTH_WINDOW_MS;
  // Evict the oldest entry instead of clearing every bucket (a flood of source
  // IPs must not reset the backoff state of everyone else).
  if (!authAttempts.has(ip) && authAttempts.size > 512) {
    authAttempts.delete(authAttempts.keys().next().value);
  }
  authAttempts.set(ip, entry);
}

export function requireAdmin(req, res, next) {
  const blocked = authBlockedMs(req);
  if (blocked > 0) {
    res.set('Retry-After', String(Math.ceil(blocked / 1000)));
    return next(new ApiError(429, 'too_many_requests', 'Too many failed attempts. Try again later.'));
  }
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token || !safeEqual(token, config.adminToken)) {
    const wait = authBackoffMs(req);
    if (wait > 0) {
      res.set('Retry-After', String(Math.ceil(wait / 1000)));
      return next(new ApiError(429, 'too_many_requests', 'Too many failed attempts. Try again later.'));
    }
    recordAuthFailure(req);
    return next(new ApiError(401, 'unauthorized', 'Admin token required.'));
  }
  recordAuthSuccess(req);
  next();
}

export function checkAdminToken(token) {
  return typeof token === 'string' && token.length > 0 && safeEqual(token, config.adminToken);
}
