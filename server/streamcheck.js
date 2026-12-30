import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from './config.js';
import { get, run } from './db.js';
import { detectWaf, readBodyLimited } from './waf.js';
import { sanitizeUpstreamHeaders } from './auth.js';
import { DashError, inspectDashManifest } from './dash.js';

// proxy.js imports DEFAULT_UA from here, so import lazily to avoid a cycle at module init.
let proxyModulePromise = null;
function loadProxyModule() {
  if (!proxyModulePromise) proxyModulePromise = import('./proxy.js');
  return proxyModulePromise;
}
async function fetchPublicUrl(url, opts) {
  const mod = await loadProxyModule();
  return mod.fetchPublic(url, opts);
}

export const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// "Browser-possible" codecs: decodable by at least one current browser (the
// player applies a stricter per-browser capability gate from the probed
// metadata). Anything outside these sets is refused server-side so a source
// that no browser can decode never reaches the list and wastes a failover
// cycle. Multi-track files are accepted when at least one possible video
// track exists and, when audio tracks are present, at least one possible
// audio track exists — the browser capability gate selects a decodable one.
// Attached pictures are ignored.
const BROWSER_VIDEO = new Set(['h264', 'hevc', 'vp8', 'vp9', 'av1']);
const BROWSER_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac', 'ac3', 'eac3', 'alac', 'pcm_s16le', 'pcm_s24le']);
const DIRECT_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv']);
const KIND_BY_EXT = new Map([
  ['.mp4', 'mp4'],
  ['.m4v', 'mp4'],
  ['.mov', 'mov'],
  ['.webm', 'webm'],
  ['.mkv', 'mkv'],
]);
const KIND_BY_CONTENT_TYPE = new Map([
  ['video/mp4', 'mp4'],
  ['video/x-m4v', 'mp4'],
  ['video/webm', 'webm'],
  ['video/quicktime', 'mov'],
  ['video/x-matroska', 'mkv'],
  ['video/matroska', 'mkv'],
]);

const FFPROBE_PROBE_TTL_MS = 5 * 60 * 1000;
let ffprobeProbe = null;
let ffprobeProbedAt = 0;

export function ffprobeAvailable() {
  if (!ffprobeProbe || Date.now() - ffprobeProbedAt > FFPROBE_PROBE_TTL_MS) {
    ffprobeProbedAt = Date.now();
    ffprobeProbe = new Promise((resolve) => {
      execFile(config.ffprobePath, ['-version'], { timeout: 5000 }, (err) => resolve(!err));
    });
  }
  return ffprobeProbe;
}

function execFfprobe(args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      config.ffprobePath,
      args,
      { timeout: timeoutMs, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL' },
      (err, stdout) => resolve(err ? null : String(stdout).trim()),
    );
  });
}

/* ------------------------------------------------------------------ */
/* Local authenticated proxy for ffprobe (SSRF guard)                   */
/* ------------------------------------------------------------------ */

// ffprobe resolves redirects and HLS child playlists/segments on its own, which
// would bypass the proxy module's SSRF guard. Each probe therefore runs behind
// a short-lived loopback HTTP proxy that authenticates with a random
// credential and forwards every request/tunnel through the guarded resolution
// paths (`fetchPublic` for HTTP, pinned public addresses for CONNECT).
const PROXY_REQUEST_SKIP_HEADERS = new Set([
  'proxy-authorization',
  'proxy-connection',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'host',
  'content-length',
]);
const PROXY_RESPONSE_SKIP_HEADERS = new Set([
  'proxy-authenticate',
  'proxy-authorization',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'content-encoding',
  'content-length',
]);

function proxyCredentialsValid(header, expected) {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(String(header || '').trim());
  if (!m) return false;
  const got = crypto.createHash('sha256').update(m[1]).digest();
  const want = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(got, want);
}

function parseConnectAuthority(raw) {
  const text = String(raw || '');
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(text) || /^([^:]+):(\d+)$/.exec(text);
  if (!m) return null;
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { hostname: m[1], port };
}

function connectProbeUpstream(addresses, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    let index = 0;
    let lastError = new Error('Could not connect to upstream.');
    const tryNext = () => {
      if (index >= addresses.length) {
        reject(lastError);
        return;
      }
      const address = addresses[index];
      index += 1;
      const socket = net.connect({
        host: address,
        port,
        family: net.isIPv6(address) ? 6 : 4,
      });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        lastError = new Error('Upstream connection timed out.');
        socket.destroy();
        tryNext();
      }, timeoutMs);
      socket.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        lastError = err;
        socket.destroy();
        tryNext();
      });
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(socket);
      });
    };
    tryNext();
  });
}

async function handleProbeHttp(req, res, mod, expected, abortControllers) {
  if (!proxyCredentialsValid(req.headers['proxy-authorization'], expected)) {
    res.writeHead(407, {
      'Proxy-Authenticate': 'Basic realm="reelraid-probe"',
      'Content-Type': 'text/plain',
    });
    res.end('Proxy authentication required');
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('Method not allowed');
    return;
  }
  let target;
  try {
    target = new URL(req.url || '');
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad proxy request');
    return;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Only http(s) requests are allowed');
    return;
  }
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (PROXY_REQUEST_SKIP_HEADERS.has(key)) continue;
    if (typeof value === 'string') headers[key] = value;
    else if (Array.isArray(value)) headers[key] = value.join(', ');
  }
  const controller = new AbortController();
  abortControllers.add(controller);
  const abort = () => {
    if (!res.writableEnded) controller.abort(new Error('probe request closed'));
  };
  res.on('close', abort);
  try {
    const upstream = await mod.fetchPublic(target.href, {
      method: req.method,
      headers,
      signal: controller.signal,
    });
    const outHeaders = {};
    for (const [key, value] of upstream.headers) {
      if (!PROXY_RESPONSE_SKIP_HEADERS.has(key.toLowerCase())) outHeaders[key] = value;
    }
    res.writeHead(upstream.status, outHeaders);
    if (req.method === 'HEAD' || !upstream.body) {
      res.end();
      if (upstream.body) await upstream.body.cancel().catch(() => {});
      return;
    }
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (err) {
    if (!res.headersSent && !res.destroyed) {
      const status = err?.status === 403 ? 403 : err?.status === 400 ? 400 : 502;
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end(status === 403 ? 'Forbidden' : status === 400 ? 'Bad request' : 'Bad gateway');
    } else if (!res.destroyed) {
      res.destroy();
    }
  } finally {
    res.off('close', abort);
    abortControllers.delete(controller);
  }
}

function handleProbeConnect(req, clientSocket, head, mod, expected, sockets) {
  clientSocket.on('error', () => clientSocket.destroy());
  if (!proxyCredentialsValid(req.headers['proxy-authorization'], expected)) {
    clientSocket.end(
      'HTTP/1.1 407 Proxy Authentication Required\r\n' +
        'Proxy-Authenticate: Basic realm="reelraid-probe"\r\nConnection: close\r\n\r\n',
    );
    return;
  }
  const target = parseConnectAuthority(req.url);
  if (!target) {
    clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return;
  }
  const connectTimeoutMs = Math.min(
    Math.max(1000, Number(config.proxyConnectTimeoutMs) || 15000),
    15000,
  );
  (async () => {
    try {
      const addresses = await mod.resolveProbeAddresses(target.hostname);
      const upstream = await connectProbeUpstream(addresses, target.port, connectTimeoutMs);
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      sockets.add(upstream);
      upstream.on('close', () => sockets.delete(upstream));
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      const teardown = () => {
        clientSocket.destroy();
        upstream.destroy();
      };
      clientSocket.on('error', teardown);
      upstream.on('error', teardown);
      clientSocket.on('close', () => upstream.destroy());
      upstream.on('close', () => clientSocket.destroy());
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    } catch (err) {
      const status =
        err?.status === 403
          ? '403 Forbidden'
          : err?.status === 400
            ? '400 Bad Request'
            : '502 Bad Gateway';
      if (!clientSocket.destroyed) {
        clientSocket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      }
    }
  })();
}

async function startProbeProxy() {
  const mod = await loadProxyModule();
  const secret = crypto.randomBytes(24).toString('hex');
  const expected = Buffer.from(`rr:${secret}`).toString('base64');
  const sockets = new Set();
  const abortControllers = new Set();
  const server = http.createServer((req, res) => {
    handleProbeHttp(req, res, mod, expected, abortControllers).catch((err) => {
      console.error(`[streamcheck] probe proxy request failed: ${err?.message || err}`);
      if (!res.headersSent && !res.destroyed) res.writeHead(500, { 'Content-Type': 'text/plain' });
      if (!res.destroyed) res.end();
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('connect', (req, clientSocket, head) => {
    handleProbeConnect(req, clientSocket, head, mod, expected, sockets);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    secret,
    close() {
      for (const controller of abortControllers) controller.abort(new Error('probe finished'));
      abortControllers.clear();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.close();
    },
  };
}

async function probeCodecs(url, headers) {
  if (!(await ffprobeAvailable())) return { available: false, ok: false };
  // Cap analysis effort: stream codec checks must not pull/parse megabytes of
  // media or spawn long-lived ffprobe sessions per candidate source.
  const args = [
    '-v', 'error',
    '-rw_timeout', '15000000',
    '-probesize', '2000000',
    '-analyzeduration', '3000000',
  ];
  const ua = headers['User-Agent'] || DEFAULT_UA;
  args.push('-user_agent', ua);
  if (headers.Referer) args.push('-referer', headers.Referer);
  let proxy;
  try {
    proxy = await startProbeProxy();
  } catch (err) {
    console.error(`[streamcheck] probe proxy failed to start: ${err?.message || err}`);
    return { available: true, ok: false, detail: 'could not start local probe guard' };
  }
  args.push('-http_proxy', `http://rr:${proxy.secret}@127.0.0.1:${proxy.port}`);
  args.push('-show_entries', 'stream=codec_type,codec_name,codec_tag_string:stream_disposition=attached_pic', '-of', 'json', url);
  let out;
  try {
    out = await execFfprobe(args, 25000);
  } finally {
    proxy.close();
  }
  if (!out) return { available: true, ok: false, detail: 'ffprobe could not read the stream' };
  let streams;
  try {
    streams = JSON.parse(out).streams || [];
  } catch {
    return { available: true, ok: false, detail: 'ffprobe returned unreadable output' };
  }
  const isCoverArt = (s) => s.codec_type === 'video' && Number(s.disposition?.attached_pic) === 1;
  const videos = streams.filter((s) => s.codec_type === 'video' && !isCoverArt(s));
  const audios = streams.filter((s) => s.codec_type === 'audio');
  if (!videos.length) return { available: true, ok: false, detail: 'no video stream found' };
  // A file must offer at least one browser-decodable video track and, when
  // audio exists, at least one browser-decodable audio track; extra tracks in
  // other codecs are simply not selected by the browser.
  const possibleVideo = videos.filter((v) => BROWSER_VIDEO.has(v.codec_name));
  if (!possibleVideo.length) {
    return { available: true, ok: false, detail: `video codec "${videos[0].codec_name}" is not browser-playable` };
  }
  const possibleAudio = audios.filter((a) => BROWSER_AUDIO.has(a.codec_name));
  if (audios.length && !possibleAudio.length) {
    return { available: true, ok: false, detail: `audio codec "${audios[0].codec_name}" is not browser-playable` };
  }
  const toTrack = (s) => ({
    name: s.codec_name,
    tag: typeof s.codec_tag_string === 'string' && s.codec_tag_string.trim() ? s.codec_tag_string.trim() : null,
  });
  return {
    available: true,
    ok: true,
    // Report the first browser-possible tracks, matching the filtered codecs
    // metadata (a leading unsupported track is not representative).
    video: possibleVideo[0].codec_name,
    audio: possibleAudio[0]?.codec_name || null,
    // Metadata for the browser capability gate. Only possible tracks are
    // listed — the browser tests these against canPlayType/MediaSource.
    codecs: {
      video: possibleVideo.map(toTrack),
      audio: possibleAudio.map(toTrack),
    },
  };
}

function cacheKey(url, headers) {
  const entries = Object.entries(headers || {}).sort(([a], [b]) => a.localeCompare(b));
  return crypto.createHash('sha256').update(`${url}|${JSON.stringify(entries)}`).digest('hex');
}

function readCache(key) {
  const row = get('SELECT * FROM stream_checks WHERE url_hash = ?', key);
  if (!row) return null;
  if (Date.now() - row.checked_at > config.streamCheckTtlMs) return null;
  let codecs = null;
  if (row.codecs) {
    try {
      codecs = JSON.parse(row.codecs);
    } catch {
      codecs = null;
    }
  }
  return { ok: Boolean(row.ok), kind: row.kind, detail: row.detail, cached: true, ...(codecs ? { codecs } : {}) };
}

function writeCache(key, result) {
  run(
    `INSERT INTO stream_checks (url_hash, ok, kind, detail, codecs, checked_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(url_hash) DO UPDATE SET ok = excluded.ok, kind = excluded.kind, detail = excluded.detail, codecs = excluded.codecs, checked_at = excluded.checked_at`,
    key,
    result.ok ? 1 : 0,
    result.kind || null,
    result.detail || '',
    result.codecs ? JSON.stringify(result.codecs) : null,
    Date.now(),
  );
  if (Math.random() < 0.05) {
    run('DELETE FROM stream_checks WHERE checked_at < ?', Date.now() - 7 * 86400 * 1000);
  }
}

function prettyCodecs(probe) {
  if (!probe.available) return 'ffprobe not installed; container check only';
  return `${probe.video}${probe.audio ? ` / ${probe.audio}` : ''}`;
}

/**
 * Decides whether a direct stream URL will play in a browser:
 * HLS manifest must be readable (and H.264/AAC when ffprobe is present);
 * progressive files must be video/* with browser-decodable codecs.
 */
/** Transient failures (network/timeout/429/5xx/ffprobe-read) must not be
 *  cached for the full TTL: one blip would remove the source for hours. */
function isTransientCheckFailure(result) {
  if (!result || result.ok) return false;
  const detail = String(result.detail || '');
  if (detail.startsWith('Unreachable:')) return true;
  if (/(?:responded|blocked by) \d{3}/i.test(detail) && /\b(429|5\d\d)\b/.test(detail)) return true;
  if (detail.includes('ffprobe could not read') || detail.includes('could not start local probe guard') || detail.includes('ffprobe returned unreadable')) return true;
  return false;
}

export async function checkStream(url, headers = {}, { useCache = true } = {}) {
  // Defense in depth: strip non-allowlisted headers (Authorization/Cookie/…)
  // from legacy/hand-edited provider rows before any probe or redirect hop.
  headers = sanitizeUpstreamHeaders(headers);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, kind: null, detail: 'Invalid URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, kind: null, detail: 'Only http(s) streams are supported' };
  }
  // SSRF guard (H1): literal private/loopback targets are refused before any fetch,
  // unless the operator explicitly enabled loopback probing for local dev/tests.
  // Hostname targets are validated + pinned inside fetchPublicUrl per hop.
  {
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const isIpLiteral = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
    const isLoopback = host === 'localhost' || host === '::1' || /^127\./.test(host);
    if ((isIpLiteral || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))
      && !(process.env.REELRAID_ALLOW_PRIVATE_FETCH === '1' && isLoopback)) {
      try {
        const { isBlockedAddress } = await loadProxyModule();
        if (isIpLiteral ? isBlockedAddress(host) : true) {
          return { ok: false, kind: null, detail: 'Refusing to probe a private or loopback address.' };
        }
      } catch {
        /* proxy module unavailable: fetchPublicUrl still guards per hop */
      }
    }
  }

  const key = cacheKey(url, headers);
  if (useCache) {
    const hit = readCache(key);
    if (hit) return hit;
  }

  const result = await performCheck(parsed, headers);
  if (!isTransientCheckFailure(result)) writeCache(key, result);
  return result;
}

async function performCheck(parsed, headers) {
  const reqHeaders = {
    'User-Agent': DEFAULT_UA,
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    ...headers,
  };
  const looksManifest = /\.m3u8$/i.test(parsed.pathname);
  const looksDash = /\.mpd$/i.test(parsed.pathname);

  if (looksManifest) {
    return checkManifest(parsed.href, reqHeaders);
  }
  if (looksDash) {
    return checkDashManifest(parsed.href, reqHeaders);
  }

  let res;
  try {
    res = await fetchPublicUrl(parsed.href, {
      headers: { ...reqHeaders, Range: 'bytes=0-65535' },
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    return { ok: false, kind: null, detail: `Unreachable: ${err?.name === 'TimeoutError' ? 'timed out' : err.message}` };
  }

  const contentType = String(res.headers.get('content-type') || '').toLowerCase();
  const mime = contentType.split(';', 1)[0].trim();
  const finalUrl = res.url || parsed.href;
  const tooBig = res.ok || res.status === 206;

  if (!tooBig) {
    const raw = await readBodyLimited(res, 32768);
    const waf = detectWaf(res.status, res.headers, raw);
    // Some CDNs reject ranged GETs but accept a plain HEAD.
    return {
      ok: false,
      kind: null,
      detail: waf ? `Upstream blocked by ${waf.label} (HTTP ${res.status})` : `Upstream responded ${res.status}`,
    };
  }

  if (contentType.includes('mpegurl')) {
    res.body?.cancel().catch(() => {});
    return checkManifest(finalUrl, reqHeaders);
  }
  if (contentType.includes('dash+xml')) {
    // A manifest-class content type: confirm with the bounded MPD inspection.
    res.body?.cancel().catch(() => {});
    return checkDashManifest(finalUrl, reqHeaders);
  }

  if (mime.startsWith('video/') || mime === 'application/octet-stream' || mime === '') {
    res.body?.cancel().catch(() => {});
    const ext = (parsed.pathname.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
    const finalExt = (new URL(finalUrl).pathname.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
    const byType = KIND_BY_CONTENT_TYPE.get(mime);
    // Explicit video/* types must be known containers; never guess MP4 for
    // FLV/MPEG-TS/AVI (or similar) payloads. Generic/empty types fall back to
    // the URL extension.
    if (!byType && mime.startsWith('video/')) {
      return { ok: false, kind: null, detail: `Unsupported content-type "${contentType}"` };
    }
    const kind = byType || KIND_BY_EXT.get(ext) || KIND_BY_EXT.get(finalExt) || null;
    if (!kind) {
      return { ok: false, kind: null, detail: `Unexpected content-type "${contentType || 'none'}"` };
    }
    const probe = await probeCodecs(finalUrl, reqHeaders);
    if (probe.available && !probe.ok) {
      return { ok: false, kind: null, detail: probe.detail || 'Codec check failed' };
    }
    return {
      ok: true,
      kind,
      detail: `Progressive ${kind.toUpperCase()} (${contentType || 'no content-type'}; ${prettyCodecs(probe)})`,
      ...(probe.codecs ? { codecs: probe.codecs } : {}),
    };
  }

  if (contentType.startsWith('text/html') || contentType.includes('json')) {
    const raw = await readBodyLimited(res, 32768);
    const waf = detectWaf(res.status, res.headers, raw);
    if (waf) return { ok: false, kind: null, detail: `Upstream returned a ${waf.label} page, not a video stream` };
    return { ok: false, kind: null, detail: 'URL returned a web page, not a video stream' };
  }
  res.body?.cancel().catch(() => {});
  return { ok: false, kind: null, detail: `Unsupported content-type "${contentType}"` };
}

async function checkManifest(url, reqHeaders) {
  let res;
  try {
    res = await fetchPublicUrl(url, {
      headers: { ...reqHeaders, Accept: '*/*' },
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    return { ok: false, kind: 'hls', detail: `Unreachable: ${err?.name === 'TimeoutError' ? 'timed out' : err.message}` };
  }
  if (!res.ok) {
    const raw = await readBodyLimited(res, 32768);
    const waf = detectWaf(res.status, res.headers, raw);
    return { ok: false, kind: 'hls', detail: waf ? `Manifest blocked by ${waf.label} (HTTP ${res.status})` : `Manifest responded ${res.status}` };
  }
  let text;
  try {
    // Bounded read (M3/M4): never buffer past 256 KiB, and never throw out of the check.
    const rawBuf = await readBodyLimited(res, 262144, { returnBuffer: true });
    text = Buffer.isBuffer(rawBuf) ? rawBuf.toString('utf8') : String(rawBuf || '');
  } catch (err) {
    return { ok: false, kind: 'hls', detail: `Unreachable: ${err?.name === 'TimeoutError' ? 'timed out' : err.message || 'stream read failed'}` };
  }
  if (!text.trimStart().startsWith('#EXTM3U')) {
    const waf = detectWaf(res.status, res.headers, text.slice(0, 32768));
    if (waf) return { ok: false, kind: 'hls', detail: `Manifest returned a ${waf.label} page, not an HLS manifest` };
    return { ok: false, kind: 'hls', detail: 'Not an HLS manifest (missing #EXTM3U)' };
  }
  const probe = await probeCodecs(res.url || url, reqHeaders);
  if (probe.available && !probe.ok) {
    return { ok: false, kind: 'hls', detail: probe.detail || 'Codec check failed' };
  }
  return { ok: true, kind: 'hls', detail: `HLS manifest (${prettyCodecs(probe)})`, ...(probe.codecs ? { codecs: probe.codecs } : {}) };
}

/**
 * Bounded DASH gate: fetches the manifest once (256 KiB cap), validates the
 * static/single-Period/unencrypted shape, and codec-probes like HLS. The
 * network probe cost matches checkManifest — no extra requests are made on
 * the browse path beyond the one the existing gate already performs.
 */
async function checkDashManifest(url, reqHeaders) {
  let res;
  try {
    res = await fetchPublicUrl(url, {
      headers: { ...reqHeaders, Accept: '*/*' },
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    return { ok: false, kind: 'dash', detail: `Unreachable: ${err?.name === 'TimeoutError' ? 'timed out' : err.message}` };
  }
  if (!res.ok) {
    const raw = await readBodyLimited(res, 32768);
    const waf = detectWaf(res.status, res.headers, raw);
    return { ok: false, kind: 'dash', detail: waf ? `Manifest blocked by ${waf.label} (HTTP ${res.status})` : `Manifest responded ${res.status}` };
  }
  let text;
  try {
    const rawBuf = await readBodyLimited(res, 262144, { returnBuffer: true });
    text = Buffer.isBuffer(rawBuf) ? rawBuf.toString('utf8') : String(rawBuf || '');
  } catch (err) {
    return { ok: false, kind: 'dash', detail: `Unreachable: ${err?.name === 'TimeoutError' ? 'timed out' : err.message || 'stream read failed'}` };
  }
  try {
    inspectDashManifest(text);
  } catch (err) {
    if (err instanceof DashError) {
      if (err.code === 'not_dash') {
        const waf = detectWaf(res.status, res.headers, text.slice(0, 32768));
        if (waf) return { ok: false, kind: 'dash', detail: `Manifest returned a ${waf.label} page, not a DASH manifest` };
      }
      return { ok: false, kind: 'dash', detail: err.message };
    }
    return { ok: false, kind: 'dash', detail: 'Not a DASH manifest' };
  }
  const probe = await probeCodecs(res.url || url, reqHeaders);
  if (probe.available && !probe.ok) {
    return { ok: false, kind: 'dash', detail: probe.detail || 'Codec check failed' };
  }
  return { ok: true, kind: 'dash', detail: `DASH manifest (${prettyCodecs(probe)})`, ...(probe.codecs ? { codecs: probe.codecs } : {}) };
}
