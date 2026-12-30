import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { Readable } from 'node:stream';
import { config } from './config.js';
import { signProxyToken, verifyProxyToken } from './auth.js';
import { DEFAULT_UA } from './streamcheck.js';
import {
  DashError,
  inspectDashManifest,
  matchTemplatePath,
  restoreTemplateTokens,
  rewriteDashManifest,
  sentinelizeTemplate,
  substituteSentinelValues,
  templateIdentifiersIn,
} from './dash.js';

// undici is only needed to pin the validated DNS answer into the connection (H2). Its
// pinned `lookup` receives the exact addresses `resolvePublic` validated, so a rebinding
// hostname cannot serve "public" to the check and "private" to the connect. Imported
// dynamically so a missing/broken install degrades to the pre-fix behaviour (check, then
// fetch) instead of taking the server down at startup.
let undiciModule = null;
let undiciModulePromise = null;
function loadUndici() {
  if (!undiciModulePromise) {
    undiciModulePromise = import('undici')
      .then((mod) => {
        undiciModule = mod;
        return mod;
      })
      .catch(() => null);
  }
  return undiciModulePromise;
}
export async function loadUndiciAgent() {
  if (undiciModule?.Agent) return undiciModule.Agent;
  const mod = await loadUndici();
  return mod?.Agent || null;
}

// Node's global fetch and the npm `undici` package can be different majors (Node 22
// ships undici 6, Node 26 ships undici 8). A dispatcher built by one major is rejected
// by the other's fetch with `UND_ERR_INVALID_ARG: invalid onError method`, so whenever
// we attach a pinned dispatcher we must call that same package's fetch. Tests replace
// `globalThis.fetch` with stubs; keep calling those so proxy behaviour stays testable.
const ORIGINAL_FETCH = globalThis.fetch;
function globalFetchIsRuntime() {
  const current = globalThis.fetch;
  if (current === ORIGINAL_FETCH) return true;
  // Some suites restore the original as `globalThis.fetch.bind(globalThis)`.
  if (typeof current !== 'function') return false;
  try {
    return Function.prototype.toString.call(current).includes('[native code]');
  } catch {
    return false;
  }
}
export async function fetchWithDispatcher(url, init) {
  if (init?.dispatcher && globalFetchIsRuntime()) {
    const mod = await loadUndici();
    if (mod?.fetch) return mod.fetch(url, init);
  }
  return globalThis.fetch(url, init);
}

// One dispatcher per validated hostname set; keyed by the sorted address list so a
// re-resolution never silently reuses a stale pin for a changed answer.
const pinnedAgents = new Map();
// agent -> last-use timestamp. Eviction prefers idle agents; an agent evicted
// while a long stream still uses it is destroyed only once idle (deferred),
// never mid-stream.
const pinnedAgentLastUsed = new Map();
const deferredAgentDestroy = new Set();
const PINNED_AGENT_IDLE_MS = 60_000;
function sweepDeferredAgents() {
  const now = Date.now();
  for (const agent of deferredAgentDestroy) {
    if (now - (pinnedAgentLastUsed.get(agent) || 0) >= PINNED_AGENT_IDLE_MS) {
      deferredAgentDestroy.delete(agent);
      pinnedAgentLastUsed.delete(agent);
      destroyAgent(agent);
    }
  }
}

function destroyAgent(agent) {
  if (!agent) return;
  try {
    if (typeof agent.destroy === 'function') agent.destroy();
    else if (typeof agent.close === 'function') agent.close();
  } catch {
    /* already gone */
  }
}

/** Destroys every pinned dispatcher (shutdown/tests). */
export function closePinnedAgents() {
  for (const agent of pinnedAgents.values()) destroyAgent(agent);
  for (const agent of deferredAgentDestroy) destroyAgent(agent);
  pinnedAgents.clear();
  pinnedAgentLastUsed.clear();
  deferredAgentDestroy.clear();
}
export async function pinnedDispatcherFor(addresses) {
  const Agent = await loadUndiciAgent();
  if (!Agent) return undefined;
  const list = (addresses || []).filter((a) => a && net.isIP(a));
  if (!list.length) return undefined;
  sweepDeferredAgents();
  const key = [...list].sort().join(',');
  let agent = pinnedAgents.get(key);
  if (!agent) {
    // undici calls lookup with { all: true } on current Node; handle both shapes.
    const lookup = (_hostname, options, callback) => {
      const wantsAll = options && options.all === true;
      if (wantsAll) {
        callback(null, list.map((address) => ({ address, family: net.isIPv6(address) ? 6 : 4 })));
      } else {
        const first = list[0];
        callback(null, first, net.isIPv6(first) ? 6 : 4);
      }
    };
    agent = new Agent({ connect: { lookup } });
    pinnedAgents.set(key, agent);
    // Evict oldest-first. Idle agents are destroyed; a still-active agent
    // (long stream in flight) is removed from the map but destruction is
    // deferred until it goes idle, so eviction never aborts live playback.
    // Clearing the map alone would leak their sockets/pools unreachable.
    while (pinnedAgents.size > 64) {
      const now = Date.now();
      let victimKey = null;
      for (const k of pinnedAgents.keys()) {
        if (k === key) continue;
        const a = pinnedAgents.get(k);
        if (now - (pinnedAgentLastUsed.get(a) || 0) >= PINNED_AGENT_IDLE_MS) { victimKey = k; break; }
      }
      if (victimKey === null) {
        for (const k of pinnedAgents.keys()) { if (k !== key) { victimKey = k; break; } }
      }
      if (victimKey === null) break;
      const evicted = pinnedAgents.get(victimKey);
      pinnedAgents.delete(victimKey);
      if (Date.now() - (pinnedAgentLastUsed.get(evicted) || 0) >= PINNED_AGENT_IDLE_MS) {
        pinnedAgentLastUsed.delete(evicted);
        destroyAgent(evicted);
      } else {
        deferredAgentDestroy.add(evicted);
      }
    }
  }
  pinnedAgentLastUsed.set(agent, Date.now());
  return agent;
}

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
  // Path-proxy requests target the same signed base URL with a concrete suffix;
  // the cache key must include the resolved target (cacheTargetOf) so distinct
  // segments never share a cached body.
  const target = payload.cacheTarget || payload.u;
  return crypto.createHash('sha256').update(`${target}\n${JSON.stringify(headers)}`).digest('hex');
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

// No Access-Control-Allow-Origin on token-gated media: playback is same-origin
// <video>/hls.js; a leaked token must not become cross-origin readable (L12).
function sendCachedSegment(req, res, entry) {
  res.status(200);
  res.set({
    'Content-Type': entry.contentType,
    'Content-Length': String(entry.buf.length),
    'Cache-Control': 'private, max-age=3600',
    'Accept-Ranges': 'bytes',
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
  const v4Of = () => `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  const allZeroPrefix = g.slice(0, 5).every((x) => x === 0);
  if (allZeroPrefix && g[5] === 0) {
    // ::, ::1, and IPv4-compatible ::a.b.c.d
    if (g[6] === 0 && g[7] <= 1) return true;
    return isBlockedIpv4(v4Of());
  }
  if (allZeroPrefix && g[5] === 0xffff) {
    // IPv4-mapped ::ffff:a.b.c.d
    return isBlockedIpv4(v4Of());
  }
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    // IPv4-translated ::ffff:0:a.b.c.d — same embedded-v4 treatment as mapped.
    return isBlockedIpv4(v4Of());
  }
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    // NAT64 well-known prefix 64:ff9b::/96
    return isBlockedIpv4(v4Of());
  }
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) {
    // NAT64 local-use 64:ff9b:1::/48 embeds an IPv4 in a non-public prefix.
    return true;
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if ((g[0] & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard-only 100::/64
  if (g[0] === 0x2001 && g[1] === 0x0002) return true; // benchmarking 2001:2::/48
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0010) return true; // ORCHIDv1 2001:10::/28
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0020) return true; // ORCHIDv2 2001:20::/28
  if (g[0] === 0x2001 && g[1] === 0x0000) return true; // Teredo 2001::/32 (embeds an IPv4)
  if (g[0] === 0x2002) return true; // 6to4 2002::/16 (embeds an IPv4)
  if (g[0] === 0x3fff && (g[1] & 0xfff0) === 0x0000) return true; // documentation 3fff::/20
  if (g[0] === 0x5f00) return true; // SRv6 SIDs 5f00::/16
  return false;
}

export function isBlockedAddress(address) {
  if (net.isIPv4(address)) return isBlockedIpv4(address);
  if (net.isIPv6(address)) return isBlockedIpv6(address);
  return true;
}

const dnsCache = new Map();
const dnsInFlight = new Map(); // host -> Promise<string[]|null> (coalesced lookups)

/** Resolves and validates a hostname; returns the validated address list for pinning. */
export async function resolvePublic(hostname) {
  // WHATWG URL keeps the brackets on IPv6 literals (e.g. "[::1]"); net.isIP needs them stripped.
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new ProxyError(403, 'Host is not allowed.');
  }
  if (net.isIP(host)) {
    if (isBlockedAddress(host)) throw new ProxyError(403, 'Refusing to fetch a private or loopback address.');
    return [host];
  }
  const cached = dnsCache.get(host);
  let addresses;
  if (cached && Date.now() - cached.at < 30_000) {
    addresses = cached.addresses;
  } else {
    // Coalesce concurrent misses for one host and bound the wait: a hanging
    // resolver must not stall the request (or leak tail-prefetch state) forever.
    let pending = dnsInFlight.get(host);
    if (!pending) {
      pending = (async () => {
        const timeout = AbortSignal.timeout(5000);
        const list = await dns.lookup(host, { all: true, verbatim: true, signal: timeout });
        // Cap retained addresses: every retained address joins the pinned-agent
        // key, and undici happily tries dozens of dead IPs per connect.
        return list.slice(0, 16).map((a) => a.address);
      })()
        .catch(() => null)
        .finally(() => dnsInFlight.delete(host));
      dnsInFlight.set(host, pending);
    }
    addresses = await pending;
    if (!addresses || !addresses.length) throw new ProxyError(502, `Could not resolve host ${host}.`);
    // Evict oldest instead of clearing all buckets on overflow.
    if (!dnsCache.has(host) && dnsCache.size > 500) {
      dnsCache.delete(dnsCache.keys().next().value);
    }
    dnsCache.set(host, { addresses, at: Date.now() });
  }
  if (!addresses.length) throw new ProxyError(502, `Could not resolve host ${host}.`);
  for (const addr of addresses) {
    if (isBlockedAddress(addr)) throw new ProxyError(403, 'Refusing to fetch a private or loopback address.');
  }
  return addresses;
}

export class ProxyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Resolves a hostname for the local ffprobe probe proxy to validated, pinnable
 * addresses. Honors the same test/dev loopback carve-out as fetchPublic (only
 * for explicit loopback literals when REELRAID_ALLOW_PRIVATE_FETCH=1).
 */
export async function resolveProbeAddresses(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) throw new ProxyError(403, 'Host is not allowed.');
  if (allowPrivateFetch() && isLoopbackLiteral(host)) {
    return [net.isIP(host) ? host : '127.0.0.1'];
  }
  return resolvePublic(host);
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
  u.addresses = await resolvePublic(u.hostname);
  return u;
}

/**
 * Shared guarded fetch for probes/checks (H1): validates the start URL and every
 * redirect hop against the same SSRF guard as the proxy, pins validated DNS, and
 * follows redirects manually (bounded) so `res.url` is a validated URL.
 * Returns a Response-like object via the global fetch (honors `{dispatcher}`).
 */
// Test/dev loopback carve-out: when the operator explicitly allows it AND the target is a
// literal loopback address, skip the public-address validation/pinning. Production never
// sets this (default off); the proxy handler itself NEVER uses the carve-out — only the
// probe/check fetches, against URLs the tests point at a local mock server.
const allowPrivateFetch = () => process.env.REELRAID_ALLOW_PRIVATE_FETCH === '1';

function isLoopbackLiteral(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1') return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return Boolean(m);
}

export async function fetchPublic(startUrl, { method = 'GET', headers = {}, signal, maxRedirects = 5 } = {}) {
  let current = startUrl;
  let hopHeaders = { ...(headers || {}) };
  let prevHost = '';
  try {
    prevHost = new URL(startUrl).hostname;
  } catch {
    /* validated per hop below */
  }
  for (let hop = 0; hop <= maxRedirects; hop++) {
    let validated = null;
    let dispatcher;
    let probeHost;
    try {
      probeHost = new URL(current).hostname;
    } catch {
      probeHost = '';
    }
    if (allowPrivateFetch() && isLoopbackLiteral(probeHost)) {
      // Deliberately unguarded: local mock/dev target only (see note above).
    } else {
      validated = await assertPublicUrl(current);
      dispatcher = await pinnedDispatcherFor(validated.addresses);
      if (!dispatcher) {
        // Fail closed: without a pinned dispatcher the connect-time DNS answer
        // is unchecked (rebinding TOCTOU). Only the loopback test carve-out
        // above may fetch unpinned.
        const err = new Error('Pinned upstream dispatcher unavailable.');
        err.code = 'dispatcher_unavailable';
        throw err;
      }
    }
    // Hop-scoping (L11): Referer/Origin must not follow a redirect to a host
    // on a different registrable domain.
    if (prevHost && hop > 0) hopHeaders = headersForHost(hopHeaders, prevHost, probeHost);
    const res = await fetchWithDispatcher(current, {
      method,
      headers: hopHeaders,
      redirect: 'manual',
      signal,
      ...(dispatcher ? { dispatcher } : {}),
    });
    if (!REDIRECT_STATUSES.has(res.status)) return res;
    const location = res.headers.get('location');
    res.body?.cancel?.().catch(() => {});
    if (!location) {
      const err = new Error('Upstream redirect had no Location header.');
      err.code = 'bad_redirect';
      throw err;
    }
    if (hop === maxRedirects) {
      const err = new Error('Too many upstream redirects.');
      err.code = 'too_many_redirects';
      throw err;
    }
    prevHost = probeHost;
    current = new URL(location, current).href;
  }
  const err = new Error('Too many upstream redirects.');
  err.code = 'too_many_redirects';
  throw err;
}

/**
 * Reads a Response body up to `maxBytes`; throws `too_large` past the cap,
 * `timeout` when the optional idle/overall limits expire, and propagates
 * client aborts. `options.onTimeout` lets the caller abort the upstream fetch
 * so a stalled socket is closed in addition to cancelling the reader.
 */
export async function readBodyCapped(res, maxBytes, options = {}) {
  const idleTimeoutMs = Math.max(0, Number(options?.idleTimeoutMs) || 0);
  const overallTimeoutMs = Math.max(0, Number(options?.overallTimeoutMs) || 0);
  const onTimeout = typeof options?.onTimeout === 'function' ? options.onTimeout : null;
  const chunks = [];
  let total = 0;
  const body = res?.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    let idleTimer = null;
    let overallTimer = null;
    let timedOut = false;
    let rejectTimeout;
    const timeoutPromise = new Promise((_, reject) => {
      rejectTimeout = reject;
    });
    // Avoid an unhandled rejection when the body finishes before any timeout.
    timeoutPromise.catch(() => {});
    const clearTimer = (timer) => timer && clearTimeout(timer);
    const triggerTimeout = (kind) => {
      if (timedOut) return;
      timedOut = true;
      const err = new Error(`Response body ${kind} timeout.`);
      err.code = 'timeout';
      if (rejectTimeout) rejectTimeout(err);
      try {
        onTimeout?.(err);
      } catch {
        /* caller cleanup must not mask the timeout */
      }
      Promise.resolve(reader.cancel()).catch(() => {});
    };
    try {
      if (overallTimeoutMs > 0) {
        overallTimer = setTimeout(() => triggerTimeout('overall'), overallTimeoutMs);
      }
      for (;;) {
        if (idleTimeoutMs > 0) {
          idleTimer = setTimeout(() => triggerTimeout('idle'), idleTimeoutMs);
        }
        const readPromise = reader.read();
        let result;
        try {
          result = await Promise.race([readPromise, timeoutPromise]);
        } catch (err) {
          readPromise.catch(() => {});
          throw err;
        } finally {
          clearTimer(idleTimer);
          idleTimer = null;
        }
        const { done, value } = result;
        if (done) break;
        if (!value) continue;
        total += value.byteLength ?? value.length ?? 0;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            /* closed */
          }
          const err = new Error('Response body too large.');
          err.code = 'too_large';
          throw err;
        }
        chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(value));
      }
    } finally {
      clearTimer(idleTimer);
      clearTimer(overallTimer);
      try {
        reader.releaseLock();
      } catch {
        /* released */
      }
    }
    return Buffer.concat(chunks, total);
  }
  const textPromise = res.text();
  let buf;
  const positive = [idleTimeoutMs, overallTimeoutMs].filter((ms) => ms > 0);
  if (positive.length) {
    let timer = null;
    const timeout = Math.min(...positive);
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('Response body timeout.');
        err.code = 'timeout';
        try {
          onTimeout?.(err);
        } catch {
          /* caller cleanup must not mask the timeout */
        }
        reject(err);
      }, timeout);
    });
    textPromise.catch(() => {});
    try {
      buf = Buffer.from(await Promise.race([textPromise, timeoutPromise]));
    } finally {
      clearTimeout(timer);
    }
  } else {
    buf = Buffer.from(await textPromise);
  }
  if (buf.length > maxBytes) {
    const err = new Error('Response body too large.');
    err.code = 'too_large';
    throw err;
  }
  return buf;
}

/* ------------------------------------------------------------------ */
/* Nested HLS URLs: same site (or allowlisted) + public host only      */
/* ------------------------------------------------------------------ */

const MULTI_LABEL_SUFFIXES = new Set([
  'ac.uk', 'co.uk', 'gov.uk', 'me.uk', 'net.uk', 'org.uk', 'police.uk', 'sch.uk',
  'asn.au', 'com.au', 'edu.au', 'gov.au', 'id.au', 'net.au', 'org.au',
  'br.com', 'cn.com', 'co.br', 'com.br', 'dev.br', 'eco.br', 'emp.br', 'eng.br',
  'ind.br', 'net.br', 'org.br', 'pro.br', 'com.cn', 'net.cn', 'org.cn', 'gov.cn',
  'edu.cn', 'ac.cn', 'co.in', 'com.in', 'co.jp', 'com.tw', 'co.kr', 'co.nz',
  'com.sg', 'com.hk', 'co.za', 'com.mx', 'com.ar', 'com.pl', 'co.il', 'com.tr',
  'github.io', 'gitlab.io', 'herokuapp.com', 'workers.dev', 'pages.dev',
  'amazonaws.com', 's3.amazonaws.com', 'cloudfront.net', 'azurewebsites.net',
  'blob.core.windows.net', 'firebaseapp.com', 'web.app', 'vercel.app',
  'netlify.app', 'fly.dev', 'onrender.com', 'railway.app', 'deno.net',
  'archive.org', 'web.archive.org',
]);

/** Registrable-domain approximation: longest known multi-label suffix plus one
 *  tenant label (e.g. a.s3.amazonaws.com -> a.s3.amazonaws.com, not the shared
 *  s3.amazonaws.com suffix every tenant would collapse into). */
export function registrableDomain(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (net.isIP(h)) return h;
  const parts = h.split('.').filter(Boolean);
  if (parts.length <= 2) return h;
  for (let len = Math.min(4, parts.length - 1); len >= 2; len--) {
    const suffix = parts.slice(-len).join('.');
    if (MULTI_LABEL_SUFFIXES.has(suffix)) return parts.slice(-(len + 1)).join('.');
  }
  return parts.slice(-2).join('.');
}

function nestedHostAllowed(targetHost, parentHost) {
  const t = targetHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const p = parentHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (net.isIP(t) || net.isIP(p)) return t === p;
  if (t === p) return true;
  if (t.endsWith(`.${p}`) || p.endsWith(`.${t}`)) return true;
  if (registrableDomain(t) === registrableDomain(p)) return true;
  return config.proxyAllowHosts.some((allowed) => t === allowed || t.endsWith(`.${allowed}`));
}

function rejectLiteralPrivateHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (net.isIP(h) && isBlockedAddress(h)) return true;
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal');
}

/** Headers that must never follow a redirect/nested fetch to a different host.
 *  Auth/cookie headers are dropped on ANY host change; Referer/Origin ride
 *  along only within the same host (hop-scoping callers compare registrable
 *  domains where cross-subdomain CDN Referer is legitimately needed). */
const HOST_SCOPED_HEADERS = new Set([
  'referer', 'origin', 'authorization', 'cookie', 'proxy-authorization', 'x-api-key', 'api-key',
]);

export function headersForHost(providerHeaders, fromHost, toHost) {
  const out = { ...(providerHeaders || {}) };
  const norm = (h) => String(h || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (norm(fromHost) !== norm(toHost)) {
    for (const key of Object.keys(out)) {
      if (HOST_SCOPED_HEADERS.has(key.toLowerCase())) delete out[key];
    }
  }
  return out;
}

function rewriteNestedUri(ref, baseUrl, providerHeaders, { crossHost = false, parentExp = null } = {}) {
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
  let parentHost = '';
  try {
    parentHost = new URL(baseUrl).hostname;
  } catch {
    return null;
  }
  if (!crossHost && !nestedHostAllowed(abs.hostname, parentHost)) return null;
  // Hop-scoping (L11): Referer/Origin follow the request to nested hosts on the same
  // registrable domain (CDN key/segment CDNs need the provider Referer), but are
  // dropped when the nested URI crosses to a different registrable domain.
  const sameRegistrable = registrableDomain(abs.hostname) === registrableDomain(parentHost);
  const scoped = sameRegistrable ? { ...(providerHeaders || {}) } : headersForHost(providerHeaders, parentHost, abs.hostname);
  // Nested tokens must not outlive (or renew) the parent token's TTL.
  const now = Date.now();
  let ttlMs = config.proxyTokenTtlMs;
  if (Number.isFinite(parentExp)) ttlMs = Math.min(ttlMs, parentExp - now);
  if (ttlMs <= 0) return null;
  const token = signProxyToken(abs.href, scoped, ttlMs, { crossHost });
  return `/api/proxy?t=${token}`;
}

/**
 * Signs a resolved DASH reference for the proxy. Plain references become
 * `/api/proxy?t=…` tokens; template references become the path wrapper
 * `/api/proxy/p/<token>/<sentinel path>` where the token signs the sentinel
 * form and `<sentinel path>` keeps `$Identifier$` tokens for dash.js.
 * `baseUrl` references always use the path wrapper so nested relative refs
 * resolve against the signed base. Returns null when the host policy rejects
 * the target (same rule as HLS nested URIs).
 */
function signDashRef(ref, { template = false, baseUrl = false, parentUrl, providerHeaders, crossHost, parentExp }) {
  let abs;
  try {
    abs = new URL(ref);
  } catch {
    return null;
  }
  if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return null;
  if (abs.username || abs.password) return null;
  if (rejectLiteralPrivateHost(abs.hostname)) return null;
  let parentHost = '';
  try {
    parentHost = new URL(parentUrl).hostname;
  } catch {
    return null;
  }
  if (!crossHost && !nestedHostAllowed(abs.hostname, parentHost)) return null;
  const sameRegistrable = registrableDomain(abs.hostname) === registrableDomain(parentHost);
  const scoped = sameRegistrable ? { ...(providerHeaders || {}) } : headersForHost(providerHeaders, parentHost, abs.hostname);
  const now = Date.now();
  let ttlMs = config.proxyTokenTtlMs;
  if (Number.isFinite(parentExp)) ttlMs = Math.min(ttlMs, parentExp - now);
  if (ttlMs <= 0) return null;

  if (!template && !baseUrl && !templateIdentifiersIn(abs.pathname + abs.search).length) {
    const token = signProxyToken(abs.href, scoped, ttlMs, { crossHost });
    return `/api/proxy?t=${token}`;
  }
  // Sentinel form (signed) and display form (with $Identifier$ tokens).
  // Use the raw pathname/search (no URL re-parse) so `$…$` tokens survive;
  // `abs` only contributes the host AND protocol for the signed URL.
  const combined = abs.pathname + abs.search;
  const { templated } = sentinelizeTemplate(combined);
  const signedUrl = `${abs.protocol}//${abs.host}${templated}`;
  const token = signProxyToken(signedUrl, scoped, ttlMs, { crossHost, baseDir: true });
  return `/api/proxy/p/${token}${combined}`;
}

export class HlsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'HlsError';
    this.code = code; // 'hls_unsupported'
  }
}

const DIRECT_MANIFEST_LEAVE = /^(data|blob|skd):/i;

/**
 * Resolves a manifest reference to an absolute direct http(s) URL. Returns null
 * for non-http(s), credentialed or literal private/local targets; callers decide
 * whether that means "leave untouched" (data/blob/skd) or reject the manifest.
 */
function directManifestReference(ref, baseUrl) {
  let abs;
  try {
    abs = new URL(ref, baseUrl);
  } catch {
    return null;
  }
  if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return null;
  if (abs.username || abs.password) return null;
  if (rejectLiteralPrivateHost(abs.hostname)) return null;
  return abs.href;
}

function rewriteDirectManifestUri(ref, baseUrl) {
  if (!ref || DIRECT_MANIFEST_LEAVE.test(ref)) return null;
  const abs = directManifestReference(ref, baseUrl);
  if (!abs) {
    throw new HlsError('hls_unsupported', 'HLS manifest contains a reference that cannot be played directly.');
  }
  return abs;
}

/**
 * Rewrites every URI in an HLS playlist (variant streams, segments, keys, maps) to signed proxy URLs.
 * `options.crossHost` allows public off-site URIs and propagates the capability to nested tokens;
 * the SSRF guard still runs for every fetch.
 * `options.manifestOnly` instead rewrites every reference to its absolute direct upstream URL so
 * the browser fetches manifests/segments straight from the provider (data/blob/skd refs stay as-is;
 * private, credentialed or non-http refs fail the manifest with HlsError('hls_unsupported')).
 */
export function rewriteManifest(text, baseUrl, providerHeaders = {}, options = {}) {
  const manifestOnly = options?.manifestOnly === true;
  const crossHost = options?.crossHost === true;
  const parentExp = Number.isFinite(options?.parentExp) ? options.parentExp : null;
  const rewriteRef = manifestOnly
    ? (uri) => rewriteDirectManifestUri(uri, baseUrl)
    : (uri) => {
        const next = rewriteNestedUri(uri, baseUrl, providerHeaders, { crossHost, parentExp });
        if (next) return next;
        // Fail closed like manifest-only/DASH: a literal-private, credentialed
        // or non-http(s) ref must never pass through for the browser to fetch
        // directly (e.g. http://127.0.0.1/... segment injection). Cross-host
        // public refs rewriteNestedUri declines stay untouched (direct CDN).
        if (uri && !DIRECT_MANIFEST_LEAVE.test(uri) && !directManifestReference(uri, baseUrl)) {
          throw new HlsError('hls_unsupported', 'HLS manifest contains a reference that cannot be played through the proxy.');
        }
        return null;
      };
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
          const next = rewriteRef(uri);
          return next ? `URI="${next}"` : whole;
        }),
      );
    } else {
      out.push(rewriteRef(trimmed) || trimmed);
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
  let hopHeaders = { ...(providerHeaders || {}) };
  let prevHost = '';
  try {
    prevHost = new URL(startUrl).hostname;
  } catch {
    /* validated per hop below */
  }

  for (let hop = 0; hop <= maxHops; hop++) {
    const validated = await assertPublicUrl(current);
    // Hop-scoping (L11): Referer/Origin are dropped when a redirect crosses
    // to a host on a different registrable domain. Same-registrable hops keep
    // them (CDN key/segment CDNs need the provider Referer), matching nested.
    let nextHost = '';
    try {
      nextHost = new URL(current).hostname;
    } catch {
      /* validated above */
    }
    if (hop > 0 && prevHost && nextHost && registrableDomain(nextHost) !== registrableDomain(prevHost)) {
      hopHeaders = headersForHost(hopHeaders, prevHost, nextHost);
    }
    prevHost = nextHost;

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
      const dispatcher = await pinnedDispatcherFor(validated.addresses);
      if (!dispatcher) throw new ProxyError(502, 'Pinned upstream dispatcher unavailable.');
      upstream = await fetchWithDispatcher(current, {
        method: method === 'HEAD' ? 'HEAD' : 'GET',
        headers: {
          'User-Agent': DEFAULT_UA,
          Accept: '*/*',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept-Encoding': 'identity',
          ...(range ? { Range: range } : {}),
          ...hopHeaders,
        },
        redirect: 'manual',
        signal: controller.signal,
        ...(dispatcher ? { dispatcher } : {}),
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
    return {
      upstream,
      finalUrl: upstream.url || current,
      abort: (reason) => {
        try {
          controller.abort(reason || new Error('upstream aborted'));
        } catch {
          /* already aborted */
        }
      },
      release: () => clientSignal.removeEventListener('abort', onClientAbort),
    };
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
  if (ext === '.mpd') return 'application/dash+xml';
  if (ext === '.ts') return 'video/mp2t';
  if (ext === '.m4s') return 'video/iso.segment';
  if (ext === '.vtt') return 'text/vtt';
  if (ext === '.srt') return 'application/x-subrip';
  return 'application/octet-stream';
}

const SUBTITLE_ONLY_BODY_LIMIT = 2 * 1024 * 1024;

/**
 * Converts an SRT body to WebVTT. Only used for subtitle-only proxy tokens:
 * the text is parsed into cues and re-emitted as plain escaped WebVTT, so no
 * upstream markup/script can reach the browser as a <track>. Returns null
 * when the body has no recognizable cues.
 */
export function srtToVtt(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const cues = [];
  const timeLineRe = /^\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/;
  const fmt = (h, m, s, ms) =>
    `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padEnd(3, '0')}`;
  let i = 0;
  while (i < lines.length) {
    const m = timeLineRe.exec(lines[i]);
    if (!m) {
      i += 1;
      continue;
    }
    const start = fmt(m[1], m[2], m[3], m[4]);
    const end = fmt(m[5], m[6], m[7], m[8]);
    i += 1;
    const body = [];
    while (i < lines.length && lines[i].trim() !== '' && !timeLineRe.test(lines[i])) {
      body.push(lines[i].replace(/<[^>]*>/g, ''));
      i += 1;
    }
    if (body.length) cues.push(`${start} --> ${end}\n${body.join('\n')}`);
  }
  if (!cues.length) return null;
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}

/** Sanitizes a WebVTT body for subtitle-only delivery (strips tags, forces the header). */
export function sanitizeVtt(text) {
  const cleaned = String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => (/^WEBVTT/i.test(line) ? line : line.replace(/<[^>]*>/g, '')))
    .join('\n');
  return cleaned.trimStart().toUpperCase().startsWith('WEBVTT') ? cleaned : `WEBVTT\n\n${cleaned}`;
}

function looksLikeManifest(upstream, finalUrl) {
  const ct = String(upstream.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('mpegurl')) return true;
  const path = new URL(finalUrl).pathname;
  if (/\.m3u8$/i.test(path)) return true;
  return false;
}

function looksLikeDash(upstream, finalUrl) {
  const ct = String(upstream.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('dash+xml')) return true;
  try {
    return /\.mpd$/i.test(new URL(finalUrl).pathname);
  } catch {
    return false;
  }
}

/**
 * Validates and rewrites an MPD body: every media reference (SegmentTemplate
 * media/initialization, SegmentURL, Initialization/RepresentationIndex
 * sourceURL) and every <BaseURL> becomes a signed proxy URL under the same
 * host policy as HLS nested URIs. Throws DashError for unsupported shapes.
 */
export function rewriteDash(text, baseUrl, providerHeaders = {}, options = {}) {
  const { tokens } = inspectDashManifest(text);
  const manifestOnly = options?.manifestOnly === true;
  const crossHost = options?.crossHost === true;
  const parentExp = Number.isFinite(options?.parentExp) ? options.parentExp : null;
  return rewriteDashManifest(text, tokens, baseUrl, (ref, { template = false, baseUrl: isBase = false, parentUrl } = {}) => {
    if (manifestOnly) {
      let abs;
      try {
        abs = new URL(ref);
      } catch {
        return null;
      }
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return null;
      if (abs.username || abs.password) return null;
      if (rejectLiteralPrivateHost(abs.hostname)) return null;
      return abs.href;
    }
    return signDashRef(ref, {
      template,
      baseUrl: isBase,
      parentUrl: parentUrl || baseUrl,
      providerHeaders,
      crossHost,
      parentExp,
    });
  });
}

/** Strips path separators, control characters and header-injection characters from a filename. */
function cleanDownloadName(raw) {
  return String(raw || '')
    .replace(/[\u0000-\u001f\u007f"\\/:*?<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, 120);
}

/** Extension for the downloaded body, taken from the relayed content type first. */
function downloadExtension(url, contentType) {
  if (contentType === 'video/webm') return 'webm';
  if (contentType === 'video/x-matroska') return 'mkv';
  if (contentType === 'video/quicktime') return 'mov';
  if (contentType === 'video/mp4') return 'mp4';
  let pathExt = '';
  try {
    pathExt = ((new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/i) || [])[1] || '').toLowerCase();
  } catch {
    /* bad URL: fall through */
  }
  return ['mp4', 'webm', 'mkv', 'mov'].includes(pathExt) ? pathExt : 'mp4';
}

/** Attachment header for `?dl=1`; prefers the viewer's `fn`, then the upstream path name. */
function attachmentDisposition(url, contentType, requested = '') {
  const ext = downloadExtension(url, contentType);
  let name = '';
  const wantedBase = cleanDownloadName(requested).replace(/\.[a-z0-9]{2,5}$/i, '');
  if (wantedBase) {
    name = `${wantedBase}.${ext}`;
  } else {
    try {
      const last = new URL(url).pathname.split('/').pop() || '';
      name = cleanDownloadName(decodeURIComponent(last));
    } catch {
      name = '';
    }
    if (!name || !/\.[a-z0-9]{2,5}$/i.test(name)) name = `download.${ext}`;
  }
  const ascii = name.replace(/[^\x20-\x7e]/g, '_');
  // RFC 5987 attr-char: encodeURIComponent leaves ' ( ) * bare, which some parsers reject.
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function mergeSearches(...searches) {
  const seen = new Set();
  const parts = [];
  for (const search of searches) {
    if (!search || search === '?') continue;
    for (const part of String(search).replace(/^\?/, '').split('&')) {
      if (!part || seen.has(part)) continue;
      seen.add(part);
      parts.push(part);
    }
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

function manifestBodyError(res, err, label, clientAborted) {
  if (err?.code === 'too_large') {
    return res.status(502).json({
      error: { code: 'manifest_too_large', message: `${label} manifest is unreasonably large.` },
    });
  }
  if (clientAborted) return undefined;
  if (err?.code === 'timeout') {
    return res.status(504).json({
      error: { code: 'proxy_error', message: 'Upstream timed out.' },
    });
  }
  return res.status(502).json({
    error: { code: 'upstream_error', message: `Failed to read ${label} manifest.` },
  });
}

/**
 * Resolves a path-proxy request (`/api/proxy/p/<token><suffix>`) to a concrete
 * upstream URL. The suffix may include a query string. When the signed URL
 * carries `__rrpN__` sentinels (in pathname and/or query), the suffix (with
 * dash.js-substituted identifier values) is matched against the full sentinel
 * template and the values substituted; otherwise the suffix is appended to
 * the signed directory, carrying any signed BaseURL query into child requests.
 * Returns null when the request does not match the signed shape (the handler
 * then answers bad_token).
 */
export function resolvePathProxyTarget(payload, suffix) {
  if (!payload || payload.m === true) return null;
  let signed;
  try {
    signed = new URL(payload.u);
  } catch {
    return null;
  }
  const suffixText = String(suffix || '');
  if (!suffixText || suffixText.includes('\\') || /[\u0000-\u001f\u007f]/.test(suffixText)) return null;
  const qAt = suffixText.indexOf('?');
  const requestPath = qAt >= 0 ? suffixText.slice(0, qAt) : suffixText;
  const requestQuery = qAt >= 0 ? suffixText.slice(qAt) : '';
  // The suffix stays percent-encoded for URL resolution (decoding twice would
  // let `%255C` become a path separator and escape the signed host). Decode
  // once only for validation of characters that must never reach upstream.
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  // Reject double-encoded traversal/separator/control sequences as defense in
  // depth: resolution still uses the raw suffix, so they could never escape
  // the signed origin, but there is no legitimate DASH segment name needing
  // them.
  if (
    decodedPath.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(decodedPath) ||
    decodedPath.startsWith('//') ||
    /%(?:2e|2f|5c|00|0[0-9a-f]|1[0-9a-f]|7f)/i.test(decodedPath)
  ) {
    return null;
  }
  if (templateIdentifiersIn(signed.pathname + signed.search).length) return null;

  const signedPath = signed.pathname;
  const signedFull = signedPath + signed.search;
  const sentinelIdx = signedFull.indexOf('__rrp');
  if (sentinelIdx >= 0) {
    const requestFull = (requestPath.startsWith('/') ? requestPath : `/${requestPath}`) + requestQuery;
    const values = matchTemplatePath(signedFull, requestFull);
    if (!values) return null;
    const substituted = substituteSentinelValues(signedFull, values);
    if (!substituted) return null;
    let target;
    try {
      target = new URL(substituted, signed.origin);
    } catch {
      return null;
    }
    if (target.origin !== signed.origin || target.username || target.password) return null;
    // Defense in depth: even with safe template values, the resolved pathname
    // must stay under the fixed directory prefix preceding the first template
    // segment (never normalized out of the signed template's directory).
    const pathSentinelAt = signedPath.indexOf('__rrp');
    const fixedDir =
      pathSentinelAt === -1
        ? signedPath.slice(0, signedPath.lastIndexOf('/') + 1)
        : signedPath.slice(0, signedPath.lastIndexOf('/', pathSentinelAt - 1) + 1);
    if (!target.pathname.startsWith(fixedDir)) return null;
    return target.href;
  }
  // A path request against a plain (non-sentinel) token must target the
  // signed URL itself (empty suffix) or a path under its directory.
  if (requestPath === '/') {
    if (!requestQuery) return signed.href;
    const target = new URL(signed.href);
    target.search = mergeSearches(signed.search, requestQuery);
    return target.href;
  }

  // Sibling paths under the signed directory are only for tokens minted as
  // directory/BaseURL wrappers (b:1). An exact file token transplanted onto
  // the path route must not reach siblings (signed query + provider headers).
  if (!payload.b) return null;
  // BaseURL wrapper: suffix relative to the signed URL's directory. Resolve the
  // still-encoded path once so WHATWG URL dot-segment normalization is checked
  // against the signed directory, then pin the result to the signed origin.
  if (requestPath.startsWith('//')) return null;
  const baseDir = signedPath.slice(0, signedPath.lastIndexOf('/') + 1);
  let target;
  try {
    target = new URL(requestPath, `${signed.protocol}//${signed.host}${baseDir}`);
  } catch {
    return null;
  }
  if (target.origin !== signed.origin || target.username || target.password) return null;
  if (!target.pathname.startsWith(baseDir)) return null;
  target.search = mergeSearches(signed.search, target.search, requestQuery);
  return target.href;
}

// Global cap on simultaneously-open upstream media streams: a leaked/public
// token must not open unlimited parallel upstream sockets. Released on res close.
const MAX_ACTIVE_PROXY_STREAMS = 64;
let activeProxyStreams = 0;

export async function proxyHandler(req, res) {
  // Path-proxy route: /api/proxy/p/<token><suffix> (DASH BaseURL/template refs).
  const pathToken = req.params && typeof req.params.token === 'string' ? req.params.token : '';
  let payload = null;
  if (pathToken) {
    const verified = verifyProxyToken(pathToken);
    // Manifest-only and subtitle-only tokens can never serve the DASH path proxy:
    // they would proxy media segments, so reject them outright.
    if (!verified || verified.m === true || verified.s === true) {
      return res.status(403).json({ error: { code: 'bad_token', message: 'Stream link is invalid or expired. Reload the page.' } });
    }
    const rawUrl = String(req.originalUrl || req.url || '');
    const marker = `/api/proxy/p/${pathToken}`;
    const markerAt = rawUrl.indexOf(marker);
    if (markerAt === -1) {
      return res.status(403).json({ error: { code: 'bad_token', message: 'Stream link is invalid or expired. Reload the page.' } });
    }
    const suffix = rawUrl.slice(markerAt + marker.length);
    // Keep the raw percent-encoded suffix: the resolver validates one decode
    // but resolves URLs from the encoded form, so encoded separators cannot
    // be double-decoded into a host escape, and encoded fixed template paths
    // match the signed sentinel form.
    const target = resolvePathProxyTarget(verified, suffix);
    if (!target) {
      return res.status(403).json({ error: { code: 'bad_token', message: 'Stream link is invalid or expired. Reload the page.' } });
    }
    payload = { ...verified, cacheTarget: target };
    payload.u = target;
  } else {
    const token = typeof req.query.t === 'string' ? req.query.t : '';
    payload = verifyProxyToken(token);
    if (!payload) {
      return res.status(403).json({ error: { code: 'bad_token', message: 'Stream link is invalid or expired. Reload the page.' } });
    }
  }

  const manifestOnly = payload.m === true;
  const subtitleOnly = payload.s === true;
  const asAttachment = !manifestOnly && !subtitleOnly && req.query.dl === '1';
  const clientAbort = new AbortController();
  let finished = false;
  res.on('close', () => {
    if (!finished && !res.writableEnded) clientAbort.abort();
  });

  // Manifest-only tokens always fetch the full manifest body with GET; Range
  // headers and download flags from the client are ignored.
  const requestRange =
    !manifestOnly && typeof req.headers.range === 'string' ? req.headers.range : undefined;
  const cacheKey = cacheKeyFor(payload);

  // Repeat HLS segment / small file request: answer from the bounded byte cache.
  // Downloads and manifest-only tokens skip the cache (manifest-only proxies no media bytes).
  if (!manifestOnly && !subtitleOnly && !asAttachment && !requestRange && (req.method === 'GET' || req.method === 'HEAD')) {
    const cached = lookupSegment(cacheKey);
    if (cached) return sendCachedSegment(req, res, cached);
  }

  // MP4 tail probe (e.g. moov atom at end of a non-faststart file): serve from the prefetched tail.
  const rangeStart = manifestOnly || subtitleOnly || asAttachment ? null : openRangeStart(requestRange);
  if (!manifestOnly && rangeStart !== null) {
    const tail = lookupTail(cacheKey, rangeStart);
    if (tail) {
      const slice = tail.buf.subarray(rangeStart - tail.start);
      res.status(206);
      res.set({
        'Content-Type': tail.contentType,
        'Content-Length': String(slice.length),
        'Content-Range': `bytes ${rangeStart}-${tail.end}/${tail.total}`,
        'Cache-Control': 'private, max-age=3600',
        'Accept-Ranges': 'bytes',
      });
      if (req.method === 'HEAD') return res.end();
      return res.end(slice);
    }
  }

  let fetched = null;
  let keepAbortListener = false;
  if (activeProxyStreams >= MAX_ACTIVE_PROXY_STREAMS) {
    return res.status(502).json({ error: { code: 'upstream_error', message: 'Too many concurrent streams. Try again shortly.' } });
  }
  activeProxyStreams++;
  let streamSlotReleased = false;
  res.once('close', () => {
    if (!streamSlotReleased) {
      streamSlotReleased = true;
      activeProxyStreams = Math.max(0, activeProxyStreams - 1);
    }
  });
  try {
    fetched = await fetchUpstream(payload.u, {
      method: manifestOnly || subtitleOnly ? 'GET' : req.method,
      range: manifestOnly || subtitleOnly ? undefined : requestRange,
      providerHeaders: payload.h,
      clientSignal: clientAbort.signal,
    });
    const { upstream, finalUrl } = fetched;
    const idleTimeoutMs = Math.max(0, Number(config.proxyStreamIdleTimeoutMs) || 0);
    const connectTimeoutMs = Math.max(0, Number(config.proxyConnectTimeoutMs) || 0);
    const manifestBodyOptions = {
      idleTimeoutMs,
      overallTimeoutMs: idleTimeoutMs > 0 || connectTimeoutMs > 0
        ? Math.max(idleTimeoutMs * 2, connectTimeoutMs * 2)
        : 0,
      onTimeout: (err) => fetched?.abort?.(err),
    };

    if (upstream.status >= 400 || ![200, 206, 416].includes(upstream.status)) {
      upstream.body?.cancel().catch(() => {});
      return res.status(502).json({
        error: { code: 'upstream_error', message: `Upstream responded ${upstream.status}.` },
      });
    }

    // --- Manifest-only proxy: fetch/validate the manifest, rewrite refs to DIRECT URLs ---
    if (manifestOnly) {
      const upstreamType = String(upstream.headers.get('content-type') || '').toLowerCase();
      const dashLike = looksLikeDash(upstream, finalUrl);
      const hlsLike = !dashLike && looksLikeManifest(upstream, finalUrl);
      if (!dashLike && !hlsLike) {
        upstream.body?.cancel().catch(() => {});
        return res.status(502).json({
          error: { code: 'not_manifest', message: 'Upstream did not return an HLS or DASH manifest.' },
        });
      }
      if (dashLike) {
        const len = Number(upstream.headers.get('content-length') || 0);
        if (len > 8 * 1024 * 1024) {
          upstream.body?.cancel().catch(() => {});
          return res.status(502).json({ error: { code: 'manifest_too_large', message: 'DASH manifest is unreasonably large.' } });
        }
        if (upstreamType.startsWith('video/')) {
          upstream.body?.cancel().catch(() => {});
          return res.status(502).json({ error: { code: 'not_dash', message: 'Expected a DASH manifest but got video data.' } });
        }
        let buf;
        try {
          buf = await readBodyCapped(upstream, 4 * 1024 * 1024, manifestBodyOptions);
        } catch (err) {
          return manifestBodyError(res, err, 'DASH', clientAbort.signal.aborted);
        }
        let rewritten;
        try {
          rewritten = rewriteDash(buf.toString('utf8'), finalUrl, payload.h, {
            crossHost: payload.x === true,
            manifestOnly: true,
          });
        } catch (err) {
          if (err instanceof DashError) {
            return res.status(502).json({ error: { code: err.code, message: err.message } });
          }
          throw err;
        }
        res.status(200);
        res.set({
          'Content-Type': 'application/dash+xml; charset=utf-8',
          'Cache-Control': 'private, max-age=10',
        });
        return res.send(rewritten);
      }
      const len = Number(upstream.headers.get('content-length') || 0);
      if (len > 8 * 1024 * 1024) {
        upstream.body?.cancel().catch(() => {});
        return res.status(502).json({ error: { code: 'manifest_too_large', message: 'HLS manifest is unreasonably large.' } });
      }
      let buf;
      try {
        if (upstreamType.startsWith('video/')) {
          upstream.body?.cancel().catch(() => {});
          return res.status(502).json({ error: { code: 'not_hls', message: 'Expected an HLS manifest but got video data.' } });
        }
        buf = await readBodyCapped(upstream, 4 * 1024 * 1024, manifestBodyOptions);
      } catch (err) {
        return manifestBodyError(res, err, 'HLS', clientAbort.signal.aborted);
      }
      const text = buf.toString('utf8');
      if (!text.trimStart().startsWith('#EXTM3U')) {
        return res.status(502).json({ error: { code: 'not_hls', message: 'Upstream did not return a valid HLS manifest.' } });
      }
      let rewritten;
      try {
        rewritten = rewriteManifest(text, finalUrl, payload.h, {
          crossHost: payload.x === true,
          manifestOnly: true,
        });
      } catch (err) {
        if (err instanceof HlsError) {
          return res.status(502).json({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
      res.status(200);
      res.set({
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Cache-Control': 'private, max-age=10',
      });
      return res.send(rewritten);
    }

    // --- Subtitle-only proxy: fetch one small text body, sanitize/convert, never stream media ---
    if (subtitleOnly) {
      const len = Number(upstream.headers.get('content-length') || 0);
      if (len > SUBTITLE_ONLY_BODY_LIMIT) {
        upstream.body?.cancel().catch(() => {});
        return res.status(502).json({ error: { code: 'too_large', message: 'Subtitle file is unreasonably large.' } });
      }
      let buf;
      try {
        buf = await readBodyCapped(upstream, SUBTITLE_ONLY_BODY_LIMIT, manifestBodyOptions);
      } catch (err) {
        return manifestBodyError(res, err, 'subtitle', clientAbort.signal.aborted);
      }
      const path = new URL(finalUrl).pathname.toLowerCase();
      const ct = String(upstream.headers.get('content-type') || '').toLowerCase();
      const isSrt = path.endsWith('.srt') || ct.includes('x-subrip');
      const text = buf.toString('utf8');
      const body = isSrt ? srtToVtt(text) : sanitizeVtt(text);
      if (!body) {
        return res.status(502).json({ error: { code: 'not_subtitles', message: 'Upstream did not return readable subtitles.' } });
      }
      res.status(200);
      res.set({
        'Content-Type': 'text/vtt; charset=utf-8',
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.send(body);
    }

    // --- DASH manifest: validate shape, rewrite every ref to a signed proxy URL ---
    if (looksLikeDash(upstream, finalUrl)) {
      if (req.method === 'HEAD') {
        upstream.body?.cancel().catch(() => {});
        res.status(upstream.status);
        res.set({ 'Content-Type': String(upstream.headers.get('content-type') || 'application/dash+xml'), 'Cache-Control': 'private, max-age=10' });
        const l = upstream.headers.get('content-length');
        if (l) res.set('Content-Length', l);
        return res.end();
      }
      const ct = String(upstream.headers.get('content-type') || '').toLowerCase();
      const len = Number(upstream.headers.get('content-length') || 0);
      if (len > 8 * 1024 * 1024) {
        upstream.body?.cancel().catch(() => {});
        return res.status(502).json({ error: { code: 'manifest_too_large', message: 'DASH manifest is unreasonably large.' } });
      }
      let buf;
      try {
        if (ct.startsWith('video/')) {
          upstream.body?.cancel().catch(() => {});
          return res.status(502).json({ error: { code: 'not_dash', message: 'Expected a DASH manifest but got video data.' } });
        }
        buf = await readBodyCapped(upstream, 4 * 1024 * 1024, manifestBodyOptions);
      } catch (err) {
        return manifestBodyError(res, err, 'DASH', clientAbort.signal.aborted);
      }
      let rewritten;
      try {
        rewritten = rewriteDash(buf.toString('utf8'), finalUrl, payload.h, { crossHost: payload.x === true, parentExp: payload.exp });
      } catch (err) {
        if (err instanceof DashError) {
          return res.status(502).json({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
      res.status(200);
      res.set({
        'Content-Type': 'application/dash+xml; charset=utf-8',
        'Cache-Control': 'private, max-age=10',
      });
      return res.send(rewritten);
    }

    // --- HLS manifest: rewrite every URI to a signed proxy URL ---
    if (looksLikeManifest(upstream, finalUrl)) {
      if (req.method === 'HEAD') {
        upstream.body?.cancel().catch(() => {});
        res.status(upstream.status);
        res.set({ 'Content-Type': String(upstream.headers.get('content-type') || 'application/vnd.apple.mpegurl'), 'Cache-Control': 'private, max-age=10' });
        const l = upstream.headers.get('content-length');
        if (l) res.set('Content-Length', l);
        return res.end();
      }
      const ct = String(upstream.headers.get('content-type') || '').toLowerCase();
      const len = Number(upstream.headers.get('content-length') || 0);
      if (len > 8 * 1024 * 1024) {
        upstream.body?.cancel().catch(() => {});
        return res.status(502).json({ error: { code: 'manifest_too_large', message: 'HLS manifest is unreasonably large.' } });
      }
      let buf;
      try {
        if (ct.startsWith('video/')) {
          upstream.body?.cancel().catch(() => {});
          return res.status(502).json({ error: { code: 'not_hls', message: 'Expected an HLS manifest but got video data.' } });
        }
        buf = await readBodyCapped(upstream, 4 * 1024 * 1024, manifestBodyOptions);
      } catch (err) {
        return manifestBodyError(res, err, 'HLS', clientAbort.signal.aborted);
      }
      const text = buf.toString('utf8');
      if (!text.trimStart().startsWith('#EXTM3U')) {
        return res.status(502).json({ error: { code: 'not_hls', message: 'Upstream did not return a valid HLS manifest.' } });
      }
      let rewritten;
      try {
        rewritten = rewriteManifest(text, finalUrl, payload.h, { crossHost: payload.x === true, parentExp: payload.exp });
      } catch (err) {
        if (err instanceof HlsError) {
          return res.status(502).json({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
      res.status(200);
      res.set({
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Cache-Control': 'private, max-age=10',
      });
      return res.send(rewritten);
    }

    // --- Progressive video: stream bytes through with Range support ---
    const upstreamType = String(upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const contentType = upstreamType.startsWith('video/') ? upstreamType : guessContentType(new URL(finalUrl).pathname);
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': 'private, max-age=3600',
      'Accept-Ranges': 'bytes',
    };
    const contentLength = upstream.headers.get('content-length');
    const contentRange = upstream.headers.get('content-range');
    // Transparent decompression: undici may decode a gzip/br body while the
    // upstream Content-Length describes the compressed bytes. Relaying that
    // length would truncate/hang the response; drop length headers then.
    const contentEncoding = String(upstream.headers.get('content-encoding') || '').toLowerCase();
    const transcoded = contentEncoding !== '' && !contentEncoding.includes('identity');
    if (contentLength && !transcoded) headers['Content-Length'] = contentLength;
    if (contentRange && !transcoded) headers['Content-Range'] = contentRange;
    if (asAttachment) {
      const fn = typeof req.query.fn === 'string' ? req.query.fn : '';
      headers['Content-Disposition'] = attachmentDisposition(finalUrl || payload.u, contentType, fn);
    }

    if (req.method === 'HEAD' || !upstream.body) {
      upstream.body?.cancel().catch(() => {});
      res.writeHead(upstream.status, headers);
      return res.end();
    }

    // Warm the last-window cache for progressive video so the browser's tail seek is instant.
    const isSegmentType = contentType === 'video/mp2t' || contentType === 'video/iso.segment';
    const contentSpan = parseContentRange(contentRange);
    if (!subtitleOnly && !asAttachment && req.method === 'GET' && contentType.startsWith('video/') && !isSegmentType) {
      const total = contentSpan ? contentSpan.total : Number(contentLength);
      if (Number.isFinite(total) && (rangeStart === null || rangeStart === 0)) {
        // finalUrl is post-redirect: scope provider headers to the final host
        // so Referer/Origin/auth never leak to a cross-domain redirect target.
        let signedHost = '';
        try { signedHost = new URL(payload.u).hostname; } catch { /* ignore */ }
        let finalHost = '';
        try { finalHost = new URL(finalUrl).hostname; } catch { /* ignore */ }
        const scopedHeaders = signedHost && finalHost && registrableDomain(signedHost) !== registrableDomain(finalHost)
          ? headersForHost(payload.h, signedHost, finalHost)
          : payload.h;
        scheduleTailPrefetch(cacheKey, finalUrl, scopedHeaders, total, contentType);
      }
    }

    // Cache complete small 200 bodies (HLS segments, keys, init parts, small files) while relaying.
    const declaredLength = Number(contentLength);
    const cacheable =
      !subtitleOnly &&
      !asAttachment &&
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
    // Body inactivity watchdog: a stalled upstream must not hold sockets open
    // forever. Client backpressure (paused video / slow seek) is not a stall —
    // only kill when data stops while the response can actually accept bytes.
    let lastDataAt = Date.now();
    let pausedSince = null;
    let idleTimer = null;
    const clearIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const checkStreamIdle = () => {
      idleTimer = null;
      if (finished || res.writableEnded) return;
      if (nodeStream.isPaused() || res.writableNeedDrain) {
        // Backpressure pauses the watchdog, but a client that never reads must
        // not hold the upstream socket forever: cap continuous paused time.
        const now = Date.now();
        if (pausedSince === null) pausedSince = now;
        const pausedCapMs = Math.max(config.proxyStreamIdleTimeoutMs * 5, 60_000);
        if (now - pausedSince >= pausedCapMs) {
          finished = true;
          const err = new Error('upstream idle timeout');
          fetched?.abort?.(err);
          nodeStream.destroy(err);
          if (!res.writableEnded) res.destroy();
          return;
        }
        lastDataAt = now;
        idleTimer = setTimeout(checkStreamIdle, config.proxyStreamIdleTimeoutMs);
        return;
      }
      pausedSince = null;
      const silentFor = Date.now() - lastDataAt;
      if (silentFor >= config.proxyStreamIdleTimeoutMs) {
        finished = true;
        const err = new Error('upstream idle timeout');
        fetched?.abort?.(err);
        nodeStream.destroy(err);
        if (!res.writableEnded) res.destroy();
        return;
      }
      idleTimer = setTimeout(checkStreamIdle, Math.max(250, config.proxyStreamIdleTimeoutMs - silentFor));
    };
    const noteStreamData = () => {
      lastDataAt = Date.now();
      pausedSince = null;
    };
    if (config.proxyStreamIdleTimeoutMs > 0) {
      nodeStream.on('data', noteStreamData);
      idleTimer = setTimeout(checkStreamIdle, config.proxyStreamIdleTimeoutMs);
    }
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
      clearIdleTimer();
      finished = true;
      fetched?.release();
      if (!res.writableEnded) res.destroy();
    });
    res.on('close', () => {
      clearIdleTimer();
      finished = true;
      nodeStream.destroy();
      fetched?.release();
    });
    res.on('finish', () => {
      clearIdleTimer();
      finished = true;
      fetched?.release();
    });
    keepAbortListener = true;
    try {
      nodeStream.pipe(res);
    } catch (err) {
      keepAbortListener = false;
      throw err;
    }
    return undefined;
  } catch (err) {
    if (err instanceof ProxyError) {
      if (err.status === 499 || res.destroyed) return undefined;
      if (res.headersSent) {
        res.destroy();
        return undefined;
      }
      return res.status(err.status).json({ error: { code: 'proxy_error', message: err.message } });
    }
    console.error('[proxy] unexpected error:', err?.message || err);
    if (!res.destroyed) {
      if (res.headersSent) {
        res.destroy();
      } else {
        return res.status(502).json({ error: { code: 'proxy_error', message: 'Proxy request failed.' } });
      }
    }
    return undefined;
  } finally {
    if (fetched && !keepAbortListener) fetched.release();
  }
}
