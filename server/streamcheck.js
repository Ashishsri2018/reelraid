import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { config } from './config.js';
import { get, run } from './db.js';
import { detectWaf, readBodyLimited } from './waf.js';
import { DashError, inspectDashManifest } from './dash.js';

// proxy.js imports DEFAULT_UA from here, so import lazily to avoid a cycle at module init.
let fetchPublicFn = null;
async function fetchPublicUrl(url, opts) {
  if (!fetchPublicFn) {
    const mod = await import('./proxy.js');
    fetchPublicFn = mod.fetchPublic;
  }
  return fetchPublicFn(url, opts);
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
  args.push('-show_entries', 'stream=codec_type,codec_name,codec_tag_string:stream_disposition=attached_pic', '-of', 'json', url);
  const out = await execFfprobe(args, 25000);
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
export async function checkStream(url, headers = {}, { useCache = true } = {}) {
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
        const { isBlockedAddress } = await import('./proxy.js');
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
  writeCache(key, result);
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
