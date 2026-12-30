/**
 * Server-side link preparation for browser-fetched Stremio streams.
 *
 * The browser still fetches every addon manifest/catalog/stream payload. This module only
 * signs media URLs into `/api/proxy` tokens and resolves known redirect/file pages
 * (PenguPlay `/play/`, HubCloud/HubDrive pages, PixelDrain file API) through the same
 * SSRF-guarded upstream fetch the proxy uses.
 */
import { config } from './config.js';
import { sanitizeUpstreamHeaders, signProxyToken } from './auth.js';
import { fetchUpstream, ProxyError, headersForHost, registrableDomain } from './proxy.js';

export const STREMIO_PROXY_MAX_ITEMS = 20;
export const STREMIO_RESOLVE_TIMEOUT_MS = 9000;
export const STREMIO_RESOLVE_CONCURRENCY = 4;
export const STREMIO_MAX_ITEM_SUBTITLES = 8;

const SUBTITLE_EXTENSIONS = new Map([
  ['.vtt', 'vtt'],
  ['.srt', 'srt'],
  ['.m3u8', 'hls'],
]);
const SUBTITLE_LANG_RE = /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i;

/** Sanitizes one client-supplied subtitle entry; returns null for anything unusable. */
export function sanitizeStremioSubtitleItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const parsed = parseHttpUrl(typeof raw.url === 'string' ? raw.url.trim() : '');
  if (!parsed) return null;
  const segment = parsed.pathname.toLowerCase().slice(parsed.pathname.lastIndexOf('/') + 1);
  const dot = segment.lastIndexOf('.');
  const format = dot >= 0 ? SUBTITLE_EXTENSIONS.get(segment.slice(dot)) : null;
  if (!format) return null;
  const langRaw = String(raw.lang ?? raw.language ?? '').trim().toLowerCase();
  const lang = SUBTITLE_LANG_RE.test(langRaw) ? langRaw.replaceAll('_', '-') : '';
  const label = typeof raw.label === 'string' ? raw.label.trim().replace(/\s+/g, ' ').slice(0, 60) : '';
  return { url: parsed.href, lang, ...(label ? { label } : {}), format };
}

/** Sanitizes a client subtitle list (bounded, deduped by URL+lang). */
export function sanitizeStremioSubtitles(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    if (out.length >= STREMIO_MAX_ITEM_SUBTITLES) break;
    const clean = sanitizeStremioSubtitleItem(entry);
    if (!clean) continue;
    const key = `${clean.url}|${clean.lang}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

const MAX_URL_LENGTH = 8192; // aligned with the browser classifier cap (L38)
const RESOLVE_BODY_LIMIT = 384 * 1024;
const RESOLVE_CACHE_TTL_MS = 60_000;
const RESOLVE_CACHE_MAX = 256;
const DIRECT_CANDIDATE_LIMIT = 4;
const INTERMEDIATE_LIMIT = 2;

const MEDIA_EXTENSIONS = new Map([
  ['.m3u8', 'hls'],
  ['.mpd', 'dash'],
  ['.mp4', 'mp4'],
  ['.m4v', 'mp4'],
  ['.mov', 'mov'],
  ['.webm', 'webm'],
  ['.mkv', 'mkv'],
]);
// Known non-playable extensions rejected before probing. Unknown extensions and
// extensionless URLs are allowed through so the bounded probe can inspect them.
const UNSUPPORTED_EXTENSIONS = new Set([
  '.flv', '.avi', '.wmv', '.asf', '.mpg', '.mpeg', '.m2v', '.ts', '.mts', '.m2ts',
  '.vob', '.ogv', '.rm', '.rmvb', '.3gp', '.3g2', '.divx', '.f4v', '.mxf', '.swf',
  '.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.tgz', '.iso', '.img', '.bin',
  '.exe', '.msi', '.apk', '.dmg', '.pkg', '.deb', '.rpm',
  '.torrent', '.nfo', '.txt', '.srt', '.vtt', '.ass', '.ssa', '.sub',
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg', '.pdf',
  '.html', '.htm', '.json', '.xml',
]);
const UNSUPPORTED_CONTENT_TYPES = new Set([
  'video/x-flv',
  'video/x-msvideo',
  'video/x-ms-wmv',
  'video/mpeg',
  'video/mp2t',
  'application/zip',
  'application/x-zip-compressed',
  'application/x-rar-compressed',
  'application/x-7z-compressed',
  'application/x-tar',
  'application/gzip',
  'application/pdf',
  'text/html',
  'application/json',
]);
const HLS_PATH_HINT = /\/(?:proxy\/manifest|manifest|master|playlist)$/i;
const DIRECT_HOST_PATTERNS = [
  /\.workers\.dev$/i,
  /\.r2\.cloudflarestorage\.com$/i,
  /(^|\.)pixeldrain\.(?:dev|com)$/i,
  /(^|\.)googleusercontent\.com$/i,
];
const INTERMEDIATE_HUB_PATTERNS = [
  /(^|\.)hubcloud\.[a-z]+$/i,
  /(^|\.)hubdrive\.[a-z]+$/i,
];

const resolutionCache = new Map(); // cache key -> { value, expiresAt }

class ResolutionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ResolutionError';
  }
}

export function clearStremioResolveCache() {
  resolutionCache.clear();
}

function parseHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > MAX_URL_LENGTH) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
  if (url.protocol === 'http:') {
    // Plain http only for loopback development, matching the browser-side filter.
    const host = url.hostname.toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]' && host !== '::1') return null;
  }
  return url;
}

function extensionKind(pathname, { pathHints = true } = {}) {
  const path = String(pathname || '').toLowerCase();
  const segment = path.slice(path.lastIndexOf('/') + 1);
  const dot = segment.lastIndexOf('.');
  if (dot >= 0) return MEDIA_EXTENSIONS.get(segment.slice(dot)) || null;
  if (pathHints && HLS_PATH_HINT.test(path)) return 'hls';
  return null;
}

function extensionOfName(value) {
  const name = String(value || '').trim().replace(/^[\s"']+|[\s"']+$/g, '');
  const segment = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1);
  const dot = segment.lastIndexOf('.');
  return dot >= 0 ? segment.slice(dot).toLowerCase() : '';
}

/** True for URLs explicitly naming a known non-playable file type. */
export function isUnsupportedStremioUrl(raw) {
  const url = raw instanceof URL ? raw : parseHttpUrl(raw);
  if (!url) return false;
  const pathExt = extensionOfName(url.pathname);
  if (pathExt) {
    if (UNSUPPORTED_EXTENSIONS.has(pathExt)) return true;
    if (MEDIA_EXTENSIONS.has(pathExt)) return false;
  }
  for (const [key, value] of url.searchParams) {
    const lower = key.toLowerCase();
    if (lower === 'response-content-disposition') {
      const filenameMatch = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(value);
      let name = filenameMatch ? filenameMatch[1] : value;
      try {
        name = decodeURIComponent(name);
      } catch {
        /* keep raw filename */
      }
      const ext = extensionOfName(name);
      if (ext && UNSUPPORTED_EXTENSIONS.has(ext)) return true;
    } else if (lower === 'response-content-type') {
      const ct = value.split(';')[0].trim().toLowerCase();
      if (UNSUPPORTED_CONTENT_TYPES.has(ct)) return true;
    }
  }
  return false;
}

function pathExtensionKind(pathname) {
  const path = String(pathname || '').toLowerCase();
  const segment = path.slice(path.lastIndexOf('/') + 1);
  const dot = segment.lastIndexOf('.');
  return dot >= 0 ? MEDIA_EXTENSIONS.get(segment.slice(dot)) || null : null;
}

function kindFromContentType(raw) {
  const ct = String(raw || '').split(';')[0].trim().toLowerCase();
  if (!ct) return null;
  if (
    ct === 'application/vnd.apple.mpegurl' ||
    ct === 'application/x-mpegurl' ||
    ct === 'audio/mpegurl' ||
    ct === 'audio/x-mpegurl'
  ) {
    return 'hls';
  }
  if (ct === 'video/mp4') return 'mp4';
  if (ct === 'video/webm') return 'webm';
  if (ct === 'video/x-matroska' || ct === 'video/matroska') return 'mkv';
  if (ct === 'video/quicktime') return 'mov';
  if (ct === 'application/dash+xml') return 'dash';
  return null;
}

function kindFromDisposition(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  // Accept both `attachment; filename="Film.mkv"` and the bare filename form S3
  // presigned URLs sometimes use for `response-content-disposition`.
  const m = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(value);
  let name = (m ? m[1] : value).trim();
  try {
    name = decodeURIComponent(name);
  } catch {
    /* keep raw filename */
  }
  name = name.replace(/^[\s"']+|[\s"']+$/g, '');
  if (!name) return null;
  return extensionKind(`/${name}`, { pathHints: false });
}

function queryMediaKind(url) {
  let disposition = '';
  let contentType = '';
  for (const [key, value] of url.searchParams) {
    const lower = key.toLowerCase();
    if (!disposition && lower === 'response-content-disposition') disposition = value;
    else if (!contentType && lower === 'response-content-type') contentType = value;
  }
  if (disposition) {
    const kind = kindFromDisposition(disposition);
    if (kind) return kind;
  }
  if (contentType) {
    const kind = kindFromContentType(contentType);
    if (kind) return kind;
  }
  return null;
}

/**
 * Recognizes direct media URLs by extension, explicit S3 response-content-* query
 * metadata, or manifest-like path. Known resolvable pages disable the path hint so
 * e.g. a `/play/.../manifest` page is not mistaken for a direct HLS URL; explicit
 * media extensions/query metadata still win.
 */
export function classifyStremioMedia(raw, options = {}) {
  const url = parseHttpUrl(raw);
  if (!url) return null;
  const { pathHints = true } = options || {};
  const explicit = pathExtensionKind(url.pathname);
  if (explicit) return { url: url.href, kind: explicit };
  const queryKind = queryMediaKind(url);
  if (queryKind) return { url: url.href, kind: queryKind };
  const path = url.pathname.toLowerCase();
  const segment = path.slice(path.lastIndexOf('/') + 1);
  if (segment.lastIndexOf('.') >= 0) return null;
  if (pathHints && HLS_PATH_HINT.test(path)) return { url: url.href, kind: 'hls' };
  return null;
}

/** Recognizes known page/file hosts that need a server-side redirect or HTML probe. */
export function classifyResolvablePage(raw) {
  const url = parseHttpUrl(raw);
  if (!url) return null;
  const host = url.hostname.toLowerCase();
  const path = url.pathname;
  if ((host === 'pengu.uk' || host.endsWith('.pengu.uk')) && /^\/play\/[^/]+/i.test(path)) {
    return { url: url.href, resolver: 'pengu' };
  }
  if (/(^|\.)pixeldrain\.(?:dev|com)$/i.test(host) && /^\/api\/file\/[A-Za-z0-9]+/i.test(path)) {
    return { url: url.href, resolver: 'pixeldrain' };
  }
  if (/(^|\.)hubcloud\.[a-z]+$/i.test(host) && /^\/(?:drive|file)\/(?!admin(?:\/|$))/i.test(path)) {
    return { url: url.href, resolver: 'hubcloud' };
  }
  if (/(^|\.)hubdrive\.[a-z]+$/i.test(host) && /^\/file\//i.test(path)) {
    return { url: url.href, resolver: 'hubdrive' };
  }
  if (/(^|\.)fsharetv\.co$/i.test(host) && /^\/api\/media\/[^/]+/i.test(path)) {
    return { url: url.href, resolver: 'fsharetv' };
  }
  if (/(^|\.)cno\.to$/i.test(host) && /^\/api\/s\/[^/]+\/(?:movie|series)\/[^/]+/i.test(path)) {
    return { url: url.href, resolver: 'cno' };
  }
  if (host.endsWith('.workers.dev') && /^\/d\/[^/]+/i.test(path)) {
    return { url: url.href, resolver: 'workers' };
  }
  return null;
}

function signedProxyUrl(target, headers, { manifestOnly = false, subtitleOnly = false } = {}) {
  const token = signProxyToken(target, headers, config.proxyTokenTtlMs, {
    crossHost: true,
    ...(manifestOnly ? { manifestOnly: true } : {}),
    ...(subtitleOnly ? { subtitleOnly: true } : {}),
  });
  return `/api/proxy?t=${token}`;
}

/**
 * Signs the proxy URL and exposes the raw target as directUrl only when no headers are needed.
 * HLS/DASH also get a manifest-only proxy URL so the browser can fetch just the manifest
 * through Reelraid and its segments directly from the provider. Sanitized external
 * subtitles are signed as subtitle-only tokens (the proxy serves sanitized/converted
 * WebVTT text only, never media bytes).
 */
function signedMediaResult(target, kind, headers, subtitles = []) {
  const result = { ok: true, url: signedProxyUrl(target, headers), kind };
  if (kind === 'hls' || kind === 'dash') {
    result.manifestProxyUrl = signedProxyUrl(target, headers, { manifestOnly: true });
  }
  if (Object.keys(headers).length === 0) result.directUrl = target;
  let targetHost = '';
  try { targetHost = new URL(target).hostname.toLowerCase(); } catch { /* ignore */ }
  const signedSubtitles = sanitizeStremioSubtitles(subtitles)
    .map((sub) => ({
      // Scope provider headers to the subtitle host's registrable domain.
      url: signedProxyUrl(sub.url, scopedProbeHeaders(headers, targetHost, new URL(sub.url).hostname.toLowerCase()), { subtitleOnly: true }),
      ...(sub.lang ? { lang: sub.lang } : {}),
      ...(sub.label ? { label: sub.label } : {}),
      format: sub.format,
    }));
  if (signedSubtitles.length) result.subtitles = signedSubtitles;
  return result;
}

/* ------------------------------------------------------------------ */
/* Bounded upstream probes                                             */
/* ------------------------------------------------------------------ */

async function readTextLimited(upstream, limit) {
  if (!upstream.body) return '';
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value));
      total += chunk.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        break;
      }
      text += decoder.decode(chunk, { stream: true });
    }
    text += decoder.decode();
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* lock already released */
    }
  }
  return text;
}

async function probeOnce(url, headers, signal, { wantHtml = false } = {}) {
  let fetched = null;
  try {
    fetched = await fetchUpstream(url, { method: 'GET', providerHeaders: headers, clientSignal: signal });
    const { upstream, finalUrl } = fetched;
    if (upstream.status < 200 || upstream.status >= 300) {
      upstream.body?.cancel().catch(() => {});
      throw new ResolutionError(`Upstream responded ${upstream.status}.`);
    }
    const contentType = String(upstream.headers.get('content-type') || '');
    const page = classifyResolvablePage(finalUrl);
    const kind =
      kindFromContentType(contentType) ||
      classifyStremioMedia(finalUrl, { pathHints: !page })?.kind ||
      kindFromDisposition(upstream.headers.get('content-disposition'));
    const isHtml = /^(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType.trim());
    // An HTML body is a page/interstitial even at a media-looking extension
    // (.../fake.mp4): never report it playable by extension/hint alone.
    if (wantHtml && isHtml) {
      const html = await readTextLimited(upstream, RESOLVE_BODY_LIMIT);
      return { kind: null, finalUrl, contentType, html };
    }
    if (isHtml) {
      upstream.body?.cancel().catch(() => {});
      return { kind: null, finalUrl, contentType, html: null };
    }
    upstream.body?.cancel().catch(() => {});
    return { kind, finalUrl, contentType, html: null };
  } finally {
    fetched?.release?.();
  }
}

/* ------------------------------------------------------------------ */
/* Known page resolution                                               */
/* ------------------------------------------------------------------ */

function decodeEntities(text) {
  return String(text)
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]+);/gi, (whole, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/&#(\d+);/g, (whole, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    });
}

function collectUrls(html, baseUrl) {
  const found = [];
  const add = (raw) => {
    if (!raw) return;
    const cleaned = decodeEntities(raw).trim().replace(/[),.;]+$/, '');
    if (!cleaned) return;
    let abs;
    try {
      abs = new URL(cleaned, baseUrl);
    } catch {
      return;
    }
    if ((abs.protocol !== 'http:' && abs.protocol !== 'https:') || abs.username || abs.password) return;
    found.push(abs);
  };
  const text = String(html || '');
  for (const m of text.matchAll(/href\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
    add(m[1] || m[2]);
  }
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>\\]+/gi)) {
    add(m[0]);
  }
  return found;
}

function isHubPage(url) {
  const host = url.hostname.toLowerCase();
  if (!INTERMEDIATE_HUB_PATTERNS.some((re) => re.test(host))) return false;
  if (/^\/drive\/admin\/?$/i.test(url.pathname)) return false;
  return /^\/(?:drive|file)\//i.test(url.pathname);
}

function candidateLists(html, pageUrl) {
  const selfKey = new URL(pageUrl).href;
  const seen = new Set();
  const direct = [];
  const intermediate = [];
  for (const url of collectUrls(html, pageUrl)) {
    const href = url.href;
    if (seen.has(href) || href === selfKey) continue;
    seen.add(href);
    const host = url.hostname.toLowerCase();
    const page = classifyResolvablePage(href);
    const media = classifyStremioMedia(href, { pathHints: !page });
    if (media || page?.resolver === 'pixeldrain' || DIRECT_HOST_PATTERNS.some((re) => re.test(host))) {
      direct.push(url);
    } else if (url.pathname.toLowerCase().endsWith('/hubcloud.php') || isHubPage(url)) {
      intermediate.push(url);
    }
  }
  return { direct, intermediate };
}

function prioritizeIntermediates(list) {
  return [...list].sort(
    (a, b) => Number(!/\/hubcloud\.php$/i.test(a.pathname)) - Number(!/\/hubcloud\.php$/i.test(b.pathname)),
  );
}

/** Provider headers (Referer/Origin/auth) must not leak to decoy candidate
 *  hosts scraped from untrusted hub HTML: scope like proxy hop-scoping. */
function scopedProbeHeaders(headers, fromHost, toHost) {
  if (!fromHost || !toHost || fromHost === toHost) return headers;
  if (registrableDomain(fromHost) === registrableDomain(toHost)) return headers;
  return headersForHost(headers, fromHost, toHost);
}

async function firstPlayable(candidates, headers, signal, fromHost = '') {
  for (const candidate of candidates.slice(0, DIRECT_CANDIDATE_LIMIT)) {
    if (signal?.aborted) throw new ResolutionError('Cancelled.');
    try {
      const probe = await probeOnce(candidate.href, scopedProbeHeaders(headers, fromHost, candidate.hostname.toLowerCase()), signal, { wantHtml: false });
      if (probe.kind) return { url: probe.finalUrl, kind: probe.kind };
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err instanceof ResolutionError || err instanceof ProxyError) continue;
      throw err;
    }
  }
  return null;
}

async function resolveHtmlChain(startUrl, headers, signal) {
  let root;
  try {
    root = await probeOnce(startUrl, headers, signal, { wantHtml: true });
  } catch (err) {
    if (signal?.aborted) throw err;
    if (err instanceof ResolutionError || err instanceof ProxyError) throw err;
    throw new ResolutionError('Could not load the stream link.');
  }
  if (root.kind) return { url: root.finalUrl, kind: root.kind };
  if (!root.html) return null;

  const lists = candidateLists(root.html, root.finalUrl);
  const direct = await firstPlayable(lists.direct, headers, signal, new URL(root.finalUrl).hostname.toLowerCase());
  if (direct) return direct;

  // One bounded hop through `hubcloud.php` / hosted HubCloud/HubDrive pages.
  for (const pageUrl of prioritizeIntermediates(lists.intermediate).slice(0, INTERMEDIATE_LIMIT)) {
    if (signal?.aborted) throw new ResolutionError('Cancelled.');
    let page;
    try {
      page = await probeOnce(pageUrl.href, scopedProbeHeaders(headers, new URL(root.finalUrl).hostname.toLowerCase(), pageUrl.hostname.toLowerCase()), signal, { wantHtml: true });
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err instanceof ResolutionError || err instanceof ProxyError) continue;
      throw err;
    }
    if (page.kind) return { url: page.finalUrl, kind: page.kind };
    if (!page.html) continue;
    const nested = candidateLists(page.html, page.finalUrl);
    const hit = await firstPlayable(nested.direct, headers, signal, new URL(page.finalUrl).hostname.toLowerCase());
    if (hit) return hit;
  }
  return null;
}

function cacheKeyFor(page, headers) {
  const entries = Object.entries(headers).sort(([a], [b]) => a.localeCompare(b));
  return `${page.resolver}|${page.url}|${JSON.stringify(entries)}`;
}

async function resolveKnownPage(page, headers, signal) {
  const key = cacheKeyFor(page, headers);
  const cached = resolutionCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    // LRU promotion (expiry unchanged): hot resolved links survive eviction.
    resolutionCache.delete(key);
    resolutionCache.set(key, cached);
    return cached.value;
  }
  if (cached) resolutionCache.delete(key);

  const value = await resolveHtmlChain(page.url, headers, signal);
  if (value) {
    if (resolutionCache.size >= RESOLVE_CACHE_MAX) resolutionCache.delete(resolutionCache.keys().next().value);
    resolutionCache.set(key, { value, expiresAt: Date.now() + RESOLVE_CACHE_TTL_MS });
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* Public entry points                                                 */
/* ------------------------------------------------------------------ */

/** Prepares one stream item: direct media URLs are signed, known pages are resolved first. */
export async function resolveStremioItem(item, { signal } = {}) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return { ok: false, error: 'Invalid stream link.' };
  }
  const rawUrl = typeof item.url === 'string' ? item.url.trim() : '';
  const parsed = parseHttpUrl(rawUrl);
  if (!parsed) return { ok: false, error: 'Invalid stream link.' };

  const headers = sanitizeUpstreamHeaders(item.headers);
  const subtitles = sanitizeStremioSubtitles(item.subtitles);
  if (isUnsupportedStremioUrl(parsed)) {
    return { ok: false, error: 'Unsupported stream link.' };
  }
  const knownPage = classifyResolvablePage(parsed.href);
  const media = classifyStremioMedia(parsed.href, { pathHints: !knownPage });
  if (media) {
    return signedMediaResult(media.url, media.kind, headers, subtitles);
  }

  if (item.resolve === false) {
    return { ok: false, error: 'Unsupported stream link.' };
  }
  // Known pages and unknown/extensionless links are probed with the same bounded
  // resolver; the probe determines the real media type from headers/redirects.
  const page = knownPage || { url: parsed.href, resolver: 'probe' };

  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort('stremio-resolve-timeout'), STREMIO_RESOLVE_TIMEOUT_MS);
  try {
    const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    const resolved = await resolveKnownPage(page, headers, combined);
    if (timeout.signal.aborted) return { ok: false, error: 'Timed out resolving the stream link.' };
    if (signal?.aborted) return { ok: false, error: 'Cancelled.' };
    if (!resolved) return { ok: false, error: 'No playable media found at that link.' };
    return signedMediaResult(resolved.url, resolved.kind, headers, subtitles);
  } catch (err) {
    if (timeout.signal.aborted) return { ok: false, error: 'Timed out resolving the stream link.' };
    if (signal?.aborted) return { ok: false, error: 'Cancelled.' };
    if (err instanceof ResolutionError || err instanceof ProxyError) {
      return { ok: false, error: err.message };
    }
    return { ok: false, error: 'Could not resolve the stream link.' };
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves a batch with bounded concurrency; failures stay per-item and never reject. */
export async function resolveStremioItems(items, { signal } = {}) {
  if (!Array.isArray(items)) return [];
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      if (signal?.aborted) {
        results[index] = { ok: false, error: 'Cancelled.' };
        continue;
      }
      try {
        results[index] = await resolveStremioItem(items[index], { signal });
      } catch {
        results[index] = { ok: false, error: 'Could not resolve the stream link.' };
      }
    }
  };
  const workers = Math.min(STREMIO_RESOLVE_CONCURRENCY, items.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}
