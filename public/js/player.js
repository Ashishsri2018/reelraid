import { h, icon, fmtTime, toast, isSafeMediaUrl, downloadFileTarget, downloadFileName } from './ui.js?v=20270101-10';
import { loadPrefs, languageLabel } from './prefs.js?v=20270101-10';

// Re-exported so existing imports/tests keep working; definitions live in ui.js
// so the watch view can use them without loading this module.
export { isSafeMediaUrl, downloadFileTarget, downloadFileName };

const STALL_FAIL_MS = 20000;
const STALL_TICK_MS = 2000;
const HLS_NETWORK_ERROR_LIMIT = 4;
// Periodic progress saves: every 5 s kept the cellular radio out of idle for
// a whole film. 30 s lets the radio sleep between saves; pause, pagehide and
// tab-hide still flush immediately, so resume precision is kept.
export const PROGRESS_SAVE_MS = 30000;
const LIBRARY_LOAD_TIMEOUT_MS = 15000;

/* ------------------------- battery / data saver ------------------------- */

/**
 * Pure saver detection from a navigator-like object (unit-testable).
 * Returns the max HLS auto-level height to cap at (0 = no cap) and whether
 * autoplay should be skipped in favour of the big-play button.
 * `saveData` (browser Data Saver) is the strongest signal; slow-2g/2g next.
 */
export function saverProfile(navLike) {
  const conn = navLike && typeof navLike === 'object' ? navLike.connection : null;
  if (conn && conn.saveData) return { capHeight: 480, skipAutoplay: true, reason: 'save-data' };
  const type = conn && typeof conn.effectiveType === 'string' ? conn.effectiveType.toLowerCase() : '';
  if (type === 'slow-2g' || type === '2g') return { capHeight: 360, skipAutoplay: true, reason: type };
  if (type === '3g') return { capHeight: 720, skipAutoplay: false, reason: type };
  return { capHeight: 0, skipAutoplay: false, reason: '' };
}

let cachedSaver = null;
let cachedSaverAt = 0;
const SAVER_CACHE_TTL_MS = 30000;
function baseSaver() {
  const now = Date.now();
  // Recompute periodically: Data Saver / effectiveType changes mid-session (and
  // a draining battery) were previously ignored for the whole tab lifetime.
  if (!cachedSaver || now - cachedSaverAt > SAVER_CACHE_TTL_MS) {
    const fresh = saverProfile(typeof navigator !== 'undefined' ? navigator : undefined);
    // A low-battery upgrade is sticky only while it is stricter than the fresh profile.
    if (cachedSaver?.reason === 'low-battery' && cachedSaver.capHeight && !fresh.capHeight) {
      // keep cachedSaver as-is
    } else {
      cachedSaver = fresh;
    }
    cachedSaverAt = now;
  }
  return cachedSaver;
}

// One module-level BatteryManager handler fans out to live players only:
// previously every createPlayer() added fresh levelchange/chargingchange
// listeners that were never removed, retaining destroyed players' closures
// for the tab lifetime. refreshBatterySaver returns an unsubscribe function.
const batteryCallbacks = new Set();
let batteryHandlerBound = false;
function evaluateBattery(b) {
  if (!b) return;
  const low = !b.charging && Number(b.level) <= 0.2;
  if (low && !baseSaver().capHeight) {
    cachedSaver = { capHeight: 720, skipAutoplay: false, reason: 'low-battery' };
    cachedSaverAt = Date.now();
  } else if (!low && cachedSaver?.reason === 'low-battery') {
    cachedSaver = { capHeight: 0, skipAutoplay: false, reason: '' };
    cachedSaverAt = Date.now();
  }
}
function notifyBatteryCallbacks() {
  for (const cb of [...batteryCallbacks]) {
    try { cb(); } catch { /* one player must not break the rest */ }
  }
}
/**
 * Battery API probe (Chromium/Firefox; absent elsewhere): discharging at ≤20%
 * upgrades the saver to a 720p cap, and level/charging changes re-evaluate live
 * so plugging in relaxes it again. `onUpdate` lets a live player re-apply the
 * cap to its current HLS/DASH instance. Returns an unsubscribe function.
 */
function refreshBatterySaver(onUpdate) {
  if (typeof navigator === 'undefined' || typeof navigator.getBattery !== 'function') return () => {};
  if (typeof onUpdate === 'function') batteryCallbacks.add(onUpdate);
  if (!batteryHandlerBound) {
    batteryHandlerBound = true;
    try {
      navigator
        .getBattery()
        .then((b) => {
          evaluateBattery(b);
          notifyBatteryCallbacks();
          if (b && typeof b.addEventListener === 'function') {
            const handler = () => {
              evaluateBattery(b);
              notifyBatteryCallbacks();
            };
            b.addEventListener('levelchange', handler);
            b.addEventListener('chargingchange', handler);
          }
        })
        .catch(() => {});
    } catch {
      /* ignore */
    }
  }
  return () => {
    if (typeof onUpdate === 'function') batteryCallbacks.delete(onUpdate);
  };
}

/**
 * Pure saver level picker (unit-testable): highest level at or below `cap`,
 * else the lowest available level so a cap lower than every rendition still
 * bounds data use (the old code silently left the stream uncapped).
 */
export function saverCapLevel(levels, capHeight) {
  const cap = Number(capHeight) || 0;
  if (!cap || !Array.isArray(levels) || !levels.length) return -1;
  let best = -1;
  let bestHeight = -1;
  let lowest = -1;
  let lowestHeight = Infinity;
  let lowestBitrateIndex = -1;
  let lowestBitrate = Infinity;
  levels.forEach((level, i) => {
    const height = Number(level?.height) || 0;
    if (height > 0) {
      if (height <= cap && height > bestHeight) {
        best = i;
        bestHeight = height;
      }
      if (height < lowestHeight) {
        lowest = i;
        lowestHeight = height;
      }
    }
    const bitrate = Number(level?.bitrate);
    if (Number.isFinite(bitrate) && bitrate > 0 && bitrate < lowestBitrate) {
      lowestBitrate = bitrate;
      lowestBitrateIndex = i;
    }
  });
  if (best >= 0) return best;
  if (lowest >= 0) return lowest;
  if (lowestBitrateIndex >= 0) return lowestBitrateIndex;
  return 0;
}

/** Cap hls.js auto-level selection at the saver's height; with no saver cap,
 *  explicitly uncap (plug-in after a low-battery cap must relax the live stream). */
function applySaverCap(instance) {
  const cap = baseSaver().capHeight;
  if (!instance) return;
  if (!cap) {
    try { instance.autoLevelCapping = -1; } catch { /* stream controller not ready */ }
    try {
      if (!instance.capLevelToPlayerSize) instance.capLevelToPlayerSize = true;
    } catch { /* instance without the toggle (older hls.js) */ }
    return;
  }
  if (!Array.isArray(instance.levels) || !instance.levels.length) return;
  const level = saverCapLevel(instance.levels, cap);
  if (level < 0) return;
  // hls.js's capLevelToPlayerSize controller re-computes autoLevelCapping on
  // resize/level updates and would overwrite the saver cap. Disable it before
  // applying the explicit cap (the setter resets autoLevelCapping, so order matters).
  try {
    if (instance.capLevelToPlayerSize) instance.capLevelToPlayerSize = false;
  } catch {
    /* instance without the toggle (older hls.js) */
  }
  try {
    instance.autoLevelCapping = level;
  } catch {
    /* stream controller not ready */
  }
}

/** Height->bitrate fallback table for the dash.js saver cap before manifest
 *  bitrate info is available; refined from getBitrateInfoListFor afterwards. */
function dashHeightBitrateCap(cap) {
  const table = [[2160, 20000000], [1440, 12000000], [1080, 6000000], [720, 3000000], [480, 1500000], [360, 800000], [270, 400000]];
  for (const [h, b] of table) if (cap >= h) return b;
  return 400000;
}

/** Cap dash.js ABR at the saver height (0 = uncapped in dash.js settings).
 *  DASH previously ignored the saver resolution cap entirely. */
function applyDashSaverCap(instance) {
  if (!instance || typeof instance.updateSettings !== 'function') return;
  const cap = baseSaver().capHeight;
  let bitrate = 0;
  if (cap) {
    bitrate = dashHeightBitrateCap(cap);
    try {
      const infos = typeof instance.getBitrateInfoListFor === 'function' ? instance.getBitrateInfoListFor('video') : null;
      if (Array.isArray(infos) && infos.length) {
        const heights = infos.map((i) => ({ h: Number(i.height) || 0, b: Number(i.bitrate) || 0 })).filter((i) => i.b > 0);
        const under = heights.filter((i) => i.h > 0 && i.h <= cap);
        if (under.length) bitrate = Math.max(...under.map((i) => i.b));
        else if (heights.length) bitrate = Math.min(...heights.map((i) => i.b));
      }
    } catch { /* fall back to the height table */ }
  }
  try {
    instance.updateSettings({ streaming: { abr: { maxBitrate: { video: bitrate } } } });
  } catch { /* settings not ready */ }
}

/* --------------------- lazy hls.js / dash.js (on-demand download) --------------------- */

// Per-window in-flight promises so separate windows/tests never share a loader
// cache, and a settled load never leaves a stale resolved/rejected entry behind.
const hlsScriptPromises = new WeakMap();
const dashScriptPromises = new WeakMap();

function removeScriptElement(script) {
  if (!script) return;
  try {
    if (typeof script.remove === 'function') {
      script.remove();
      return;
    }
    if (script.parentNode && typeof script.parentNode.removeChild === 'function') {
      script.parentNode.removeChild(script);
    }
  } catch {
    /* best-effort cleanup */
  }
}

function loadVendorGlobal(win, { cache, src, read }) {
  const existing = cache.get(win);
  if (existing) return existing;
  let resolveLoad;
  const promise = new Promise((resolve) => {
    resolveLoad = resolve;
  });
  cache.set(win, promise);
  let script = null;
  let timer = null;
  let settled = false;

  function cleanup() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (script && typeof script.removeEventListener === 'function') {
      try {
        script.removeEventListener('load', onLoad);
        script.removeEventListener('error', onError);
      } catch {
        /* listener already gone */
      }
    }
  }

  function settle(value, removeScript) {
    if (settled) return;
    settled = true;
    cleanup();
    if (removeScript) removeScriptElement(script);
    if (cache.get(win) === promise) cache.delete(win);
    resolveLoad(value);
  }

  function onLoad() {
    const value = read(win);
    settle(value || null, !value);
  }

  function onError() {
    settle(null, true);
  }

  try {
    script = win.document.createElement('script');
    script.src = src;
    script.defer = true;
    script.addEventListener('load', onLoad, { once: true });
    script.addEventListener('error', onError, { once: true });
    timer = setTimeout(() => settle(null, true), LIBRARY_LOAD_TIMEOUT_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
    (win.document.head || win.document.documentElement).appendChild(script);
  } catch {
    settle(null, true);
  }
  return promise;
}

/**
 * Loads /vendor/hls.min.js only when an HLS source actually needs it (never on
 * browse pages, never for MP4 or native-HLS playback). Returns the Hls ctor or
 * null when unavailable. In-flight promises are cached per window and cleared
 * once settled (including timeout/error) so a later source switch can retry.
 */
export function loadHlsLibrary(win = typeof window !== 'undefined' ? window : undefined) {
  if (win && win.Hls) return Promise.resolve(win.Hls);
  if (!win || !win.document || typeof win.document.createElement !== 'function') {
    return Promise.resolve(null);
  }
  return loadVendorGlobal(win, {
    cache: hlsScriptPromises,
    src: '/vendor/hls.min.js',
    read: (w) => w.Hls,
  });
}

/**
 * Loads /vendor/dashjs.min.js only when a DASH source actually needs it
 * (never on browse pages, never for HLS/native playback). Returns the
 * `dashjs` namespace (`MediaPlayer()` factory + `events`) or null when
 * unavailable (including a global missing `MediaPlayer`).
 * In-flight promises are cached per window and cleared once settled.
 */
export function loadDashLibrary(win = typeof window !== 'undefined' ? window : undefined) {
  if (win && win.dashjs && win.dashjs.MediaPlayer) return Promise.resolve(win.dashjs);
  if (!win || !win.document || typeof win.document.createElement !== 'function') {
    return Promise.resolve(null);
  }
  return loadVendorGlobal(win, {
    cache: dashScriptPromises,
    src: '/vendor/dashjs.min.js',
    read: (w) => (w.dashjs && w.dashjs.MediaPlayer ? w.dashjs : null),
  });
}

/* --------------------- codec capability gate --------------------- */

/**
 * Builds MediaSource MIME candidates for a probed track. Uses the ffprobe
 * codec tag when present (e.g. `avc1.640028`, `hev1.1.6.L120.B0`,
 * `mp4a.40.2`, `ac-3`, `ec-3`) and falls back to codec-family containers
 * (`video/mp4`, `video/webm`, `audio/mp4`) when no tag was captured.
 */
function mimeCandidatesFor(track, isVideo) {
  // Candidates are FULL MIME strings (`container; codecs="..."`) — bare
  // container types would pass canPlayType for containers the browser only
  // partly supports (e.g. `video/mp4` for an HEVC-only file).
  // ffprobe's codec_tag_string is usually just a container FourCC (`avc1`,
  // `mp4a`), not an RFC 6381 codec string; browsers reject several bare FourCCs
  // (Chrome rejects `mp4a` and `av01`, and MSE rejects bare `avc1`), so expand
  // bare/unknown tags to full codec strings and keep dotted tags verbatim.
  const name = String(track?.name || '').toLowerCase();
  const tag = typeof track?.tag === 'string' ? track.tag.trim().toLowerCase() : '';
  const bareTag = tag && !/^(0x)?0+$/.test(tag) ? tag : '';
  const mp4 = (codecs) => `video/mp4; codecs="${codecs}"`;
  const webm = (codecs) => `video/webm; codecs="${codecs}"`;
  const audioMp4 = (codecs) => `audio/mp4; codecs="${codecs}"`;
  const audioOgg = (codecs) => `audio/ogg; codecs="${codecs}"`;
  const h264 = /^avc[13]\./.test(bareTag)
    ? [mp4(bareTag)]
    : ['avc1.42E01E', 'avc1.4D401F', 'avc1.640028'].map((c) => mp4(c));
  const aac = /^mp4a\./.test(bareTag) ? bareTag : 'mp4a.40.2';
  // Only dotted HEVC tags are full RFC 6381 codec strings; bare FourCCs
  // (`hvc1`/`hev1`) must expand or browsers reject the MIME.
  const hevc = /^(hev1|hvc1)\./.test(bareTag)
    ? [mp4(bareTag)]
    : bareTag.startsWith('hev')
      ? [mp4('hev1.1.6.L120.B0'), mp4('hvc1.1.6.L120.B0')]
      : [mp4('hvc1.1.6.L120.B0'), mp4('hev1.1.6.L120.B0')];
  const map = {
    h264,
    hevc,
    // Video-only WebM candidates: an audio codec in the MIME string would make
    // the video gate depend on Vorbis support too.
    vp8: [webm('vp8')],
    vp9: [webm('vp9')],
    av1: [webm('av01.0.05M.08'), mp4('av01.0.05M.08')],
    aac: [audioMp4(aac)],
    mp3: ['audio/mpeg'],
    opus: ['audio/webm; codecs="opus"', audioOgg('opus')],
    vorbis: ['audio/webm; codecs="vorbis"', audioOgg('vorbis')],
    flac: [audioOgg('flac'), audioMp4('flac')],
    ac3: [audioMp4('ac-3')],
    eac3: [audioMp4('ec-3')],
    alac: [audioMp4('alac')],
    pcm_s16le: ['audio/wav; codecs="1"', 'audio/wav'],
    pcm_s24le: ['audio/wav; codecs="1"', 'audio/wav'],
  };
  const out = map[name] || [];
  if (!out.length) out.push(isVideo ? 'video/mp4' : 'audio/mp4');
  return out;
}

function mimeSupported(candidate, { videoLike, canPlay, mediaSourceLike }) {
  // canPlayType answers yes/no for a full MIME string; MediaSource covers
  // MSE codecs. A checker that errors is treated as "unknown" (assumed OK)
  // so exotic-but-playable files are never blocked by a buggy probe.
  try {
    if (typeof canPlay === 'function' && canPlay(candidate)) return true;
  } catch {
    return true;
  }
  try {
    if (mediaSourceLike && typeof mediaSourceLike.isTypeSupported === 'function') {
      if (mediaSourceLike.isTypeSupported(candidate)) return true;
    }
  } catch {
    return true;
  }
  return false;
}

/**
 * Pure codec gate (unit-testable): decides whether a source's probed codec
 * metadata is decodable by THIS browser. Sources without metadata (no
 * ffprobe at check time, Stremio links, …) always pass — the previous
 * container-only behaviour is preserved. A single decodable video track is
 * enough; audio is optional, and if audio tracks exist at least one must be
 * decodable for the source to be accepted (the browser then selects it).
 *
 * `env` injects { canPlayType, mediaSource } for tests; defaults to the real
 * browser globals when present.
 */
export function sourceCodecsSupported(source, env = {}) {
  const codecs = source && typeof source === 'object' ? source.codecs : null;
  if (!codecs || typeof codecs !== 'object') return true;
  const videos = Array.isArray(codecs.video) ? codecs.video : [];
  const audios = Array.isArray(codecs.audio) ? codecs.audio : [];
  if (!videos.length && !audios.length) return true;

  const win = typeof window !== 'undefined' ? window : undefined;
  // In the browser, capability-check via a lazily created detached probe
  // element (created once per call site lifetime — gate runs per source load,
  // and creating one <video> node per check is cheaper than a failed fetch).
  let probeVideo = null;
  const canPlay =
    typeof env.canPlayType === 'function'
      ? env.canPlayType
      : typeof env.video?.canPlayType === 'function'
        ? env.video.canPlayType.bind(env.video)
        : win && typeof win.document?.createElement === 'function'
          ? ((mime) => {
              try {
                probeVideo = probeVideo || win.document.createElement('video');
                return typeof probeVideo.canPlayType === 'function' ? probeVideo.canPlayType(mime) : '';
              } catch {
                return '';
              }
            })
          : null;
  const mediaSourceLike =
    env.mediaSource && typeof env.mediaSource.isTypeSupported === 'function'
      ? env.mediaSource
      : typeof MediaSource !== 'undefined'
        ? MediaSource
        : win?.MediaSource;

  const anySupported = (tracks, isVideo) =>
    tracks.some((track) =>
      mimeCandidatesFor(track, isVideo).some((candidate) =>
        mimeSupported(candidate, { videoLike: isVideo, canPlay, mediaSourceLike }),
      ),
    );

  // When no capability probe exists at all (Node tests without injectables),
  // metadata alone cannot disqualify a source.
  if (!canPlay && !mediaSourceLike) return true;

  if (videos.length && !anySupported(videos, true)) return false;
  if (audios.length && !anySupported(audios, false)) return false;
  return true;
}

// dash.js 5.3 Emits Events.ERROR with `{ error: DashJSError { code, message, data } }`
// (see ErrorHandler / DashJSError). Codes are from src/core/errors/Errors.js.
const DASH_MANIFEST_ERROR_CODES = new Set([10, 11, 12, 22, 25, 29, 31, 32, 34]);
const DASH_CAPABILITY_ERROR_CODES = new Set([23, 24, 35, 36]);
const DASH_MEDIA_ERROR_CODES = new Set([15, 16, 17, 18, 19, 20, 21, 26, 27, 28]);

/**
 * Classifies a dash.js ERROR payload (unit-testable). Manifest load/parse,
 * capability/DRM, fragment and download failures fail the source immediately
 * so failover does not wait for the 3-error cutoff or the 20 s stall watchdog.
 * Other/unknown errors count toward the network-error cutoff.
 */
function stripDashUrls(message) {
  return String(message || '')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, ' ')
    .replace(/(^|\s)\/\/[^\s"'<>]+/g, '$1 ');
}

export function classifyDashError(data) {
  const payload = data && typeof data === 'object' ? data : {};
  const rawError = payload.error;
  const legacyKind = typeof rawError === 'string' ? rawError : '';
  const code = rawError && typeof rawError === 'object' ? Number(rawError.code) || 0 : 0;
  const message =
    (rawError && typeof rawError === 'object' ? String(rawError.message || '') : '') ||
    String(payload.event?.message || payload.message || '') ||
    '';
  const mediaReason = () => {
    const reason = message ? (/^dash\b/i.test(message) ? message : `DASH ${message}`) : 'DASH download failed';
    return { fail: true, reason };
  };
  // Structured DashJSError codes take precedence over message keywords: a
  // fragment URL containing `key`/`manifest`/`parse` must stay a media error.
  if (DASH_MANIFEST_ERROR_CODES.has(code)) {
    return { fail: true, reason: 'DASH manifest not supported' };
  }
  if (DASH_CAPABILITY_ERROR_CODES.has(code)) {
    return { fail: true, reason: 'DASH format not supported' };
  }
  if (DASH_MEDIA_ERROR_CODES.has(code)) return mediaReason();
  if (legacyKind === 'manifestError') {
    return { fail: true, reason: 'DASH manifest not supported' };
  }
  if (legacyKind === 'download') return mediaReason();
  const keywords = stripDashUrls(message);
  if (/manifest|parse|unsupported/i.test(keywords)) {
    return { fail: true, reason: 'DASH manifest not supported' };
  }
  if (/codec|mediasource|drm|key/i.test(keywords)) {
    return { fail: true, reason: 'DASH format not supported' };
  }
  return { fail: false, reason: message || 'DASH error' };
}

/**
 * Custom video player: MP4/WebM/MKV/MOV through <video>, HLS through hls.js
 * (or native HLS), DASH through lazily loaded dash.js, optional embed iframes,
 * automatic failover across sources, resume, progress reports, keyboard
 * shortcuts, Picture-in-Picture, fullscreen and OS media controls (MediaSession).
 */
export const DIRECT_CONSENT_KEY = 'rr_direct_consent_v1';

function parseIPv4(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function isPrivateIPv4(parts) {
  if (!parts) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

function parseIPv6Words(input) {
  let text = String(input || '').toLowerCase();
  if (!text.includes(':')) return null;
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  const expandToken = (token) => {
    if (!token) return null;
    if (token.includes('.')) {
      const v4 = parseIPv4(token);
      if (!v4) return null;
      return [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    }
    if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
    return [parseInt(token, 16)];
  };
  const double = text.indexOf('::');
  if (double !== -1) {
    if (text.indexOf('::', double + 2) !== -1) return null;
    const leftRaw = text.slice(0, double);
    const rightRaw = text.slice(double + 2);
    const left = [];
    for (const token of leftRaw ? leftRaw.split(':') : []) {
      const words = expandToken(token);
      if (!words) return null;
      left.push(...words);
    }
    const right = [];
    for (const token of rightRaw ? rightRaw.split(':') : []) {
      const words = expandToken(token);
      if (!words) return null;
      right.push(...words);
    }
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    return [...left, ...new Array(missing).fill(0), ...right];
  }
  const words = [];
  for (const token of text.split(':')) {
    const expanded = expandToken(token);
    if (!expanded) return null;
    words.push(...expanded);
  }
  return words.length === 8 ? words : null;
}

function isPrivateIPv6(host) {
  const words = parseIPv6Words(host);
  if (!words) return true; // malformed or non-IPv6 value containing ':'
  const first = words[0];
  if ((first & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((first & 0xffc0) === 0xfec0) return true; // deprecated site-local
  if ((first & 0xff00) === 0xff00) return true; // multicast
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96) addresses.
  if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0) {
    if (words[5] === 0 || words[5] === 0xffff) return true;
  }
  // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48) prefixes.
  if (words[0] === 0x0064 && words[1] === 0xff9b && (words[2] === 0 || words[2] === 1)) return true;
  // 6to4 (2002::/16) encodes an IPv4 address in the next 32 bits.
  if (first === 0x2002) {
    const embedded = [(words[1] >> 8) & 255, words[1] & 255, (words[2] >> 8) & 255, words[2] & 255];
    if (isPrivateIPv4(embedded)) return true;
  }
  return false;
}

function isPrivateOrLocalHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host.includes(':')) return isPrivateIPv6(host);
  const v4 = parseIPv4(host);
  if (v4) return isPrivateIPv4(v4);
  return false;
}

/**
 * Strict direct-playback URL policy (stricter than isSafeMediaUrl): absolute
 * https URL only (http only for literal loopback dev), no credentials, no
 * relative/protocol-relative URLs, no private/local hosts. Returns the
 * normalized href or ''.
 */
export function safeDirectUrl(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 8192) return '';
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return '';
  }
  if (url.username || url.password) return '';
  if (url.protocol === 'https:') {
    if (isPrivateOrLocalHost(url.hostname)) return '';
    return url.href;
  }
  if (url.protocol === 'http:') {
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return url.href;
    return '';
  }
  return '';
}

/** Returns the source's direct URL when it is separate from the proxy URL and safe to load. */
export function directPlaybackUrl(source) {
  if (!source || typeof source !== 'object' || source.mode === 'embed') return '';
  if (typeof source.directUrl !== 'string' || !source.directUrl) return '';
  if (source.directUrl === source.url) return '';
  return safeDirectUrl(source.directUrl);
}

/**
 * Resolves a pending consent ({ source, index, auto, manual }) against the
 * CURRENT sources array by object identity. Returns { index, source } or null
 * when the pending source was removed. Index-only pending state goes stale
 * when sources are removed/reordered while the prompt is open.
 */
export function resolvePendingConsent(pending, sources) {
  if (!pending || !Array.isArray(sources)) return null;
  if (pending.source) {
    const idx = sources.indexOf(pending.source);
    return idx >= 0 ? { index: idx, source: pending.source, auto: pending.auto, manual: pending.manual } : null;
  }
  const idx = Number(pending.index);
  return Number.isInteger(idx) && idx >= 0 && idx < sources.length
    ? { index: idx, source: sources[idx], auto: pending.auto, manual: pending.manual }
    : null;
}

/** True when a source needs the viewer's approval before any directUrl request is made. */
export function needsDirectConsent(source, consent = '') {
  return consent !== 'allow' && consent !== 'deny' && Boolean(directPlaybackUrl(source));
}

/**
 * Maps HTMLMediaElement.error.code to a user-facing failure reason. Decode
 * errors (3) are source-codec failures that proxy retries cannot fix; source
 * not supported / network errors (4/2) still allow transport fallback.
 */
export function mediaErrorMessage(code) {
  return Number(code) === 3 ? 'format not supported' : 'source unreachable';
}

/**
 * True for decode/capability failures where retrying the same source through
 * a manifest-only/full proxy cannot help (codec gate, unsupported HLS/DASH,
 * native decode error). These fail over immediately without transport retries.
 */
export function isCodecFailureReason(reason) {
  const text = String(reason || '');
  return (
    /codec/i.test(text) ||
    /format not supported/i.test(text) ||
    /(?:hls|dash)(?: format)? is not supported/i.test(text)
  );
}

/**
 * Returns a source's manifest-only proxy URL for HLS/DASH streams when it is a
 * strictly shaped signed proxy URL distinct from the full-proxy `url`.
 */
const MAX_PROXY_URL_LENGTH = 32768; // /api/proxy?t= + server token cap (24576) with headroom

export function manifestPlaybackUrl(source) {
  if (!source || typeof source !== 'object' || source.mode === 'embed') return '';
  if (source.kind !== 'hls' && source.kind !== 'dash') return '';
  const raw = source.manifestProxyUrl;
  if (typeof raw !== 'string' || raw.length > MAX_PROXY_URL_LENGTH) return '';
  if (!/^\/api\/proxy\?t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(raw)) return '';
  if (raw === source.url) return '';
  return raw;
}

/**
 * Picks the transport for a source:
 * - `proxy` wins for denied consent or once full-proxy fallback was needed;
 * - a valid directUrl requires `consent === 'allow'` (otherwise full proxy);
 * - approved direct playback falls back to manifest-only (when available) then full proxy;
 * - header-bearing HLS/DASH without a directUrl starts at manifest-only proxy.
 * Returns '' for embeds/invalid sources.
 */
export function sourceTransport(
  source,
  { consent = '', manifestFallback = false, proxyFallback = false } = {},
) {
  if (!source || typeof source !== 'object' || source.mode === 'embed') return '';
  const proxyUrl = typeof source.url === 'string' && source.url ? source.url : '';
  if (consent === 'deny' || proxyFallback) return proxyUrl ? 'proxy' : '';
  const direct = directPlaybackUrl(source);
  if (direct) {
    if (consent !== 'allow') return proxyUrl ? 'proxy' : '';
    if (manifestFallback) {
      const manifest = manifestPlaybackUrl(source);
      if (manifest) return 'manifest';
      return proxyUrl ? 'proxy' : '';
    }
    return 'direct';
  }
  const manifest = manifestPlaybackUrl(source);
  if (manifest) return 'manifest';
  return proxyUrl ? 'proxy' : '';
}

/**
 * Picks the next transport to try after `failedTransport` fails. Direct
 * failures retry manifest-only first when available, then full proxy; manifest
 * failures retry full proxy once. Returns '' when no retry is left.
 */
export function fallbackTransportAfter(source, failedTransport, state = {}) {
  if (!source || typeof source !== 'object' || source.mode === 'embed') return '';
  const { consent = '', manifestFallback = false, proxyFallback = false } = state || {};
  const proxyUrl = typeof source.url === 'string' && source.url ? source.url : '';
  if (!proxyUrl || proxyFallback || consent === 'deny') return '';
  if (failedTransport === 'direct') {
    if (!directPlaybackUrl(source) || consent !== 'allow') return '';
    const manifest = manifestPlaybackUrl(source);
    if (manifest && !manifestFallback) return 'manifest';
    return 'proxy';
  }
  if (failedTransport === 'manifest') {
    if (!manifestPlaybackUrl(source)) return '';
    return 'proxy';
  }
  return '';
}

/**
 * Picks the URL to load for a source. Direct playback is used only after explicit viewer
 * approval (`consent === 'allow'`), then manifest-only proxy for HLS/DASH, then full proxy.
 */
export function sourcePlaybackUrl(
  source,
  { consent = '', manifestFallback = false, proxyFallback = false } = {},
) {
  if (!source || typeof source !== 'object') return '';
  const transport = sourceTransport(source, { consent, manifestFallback, proxyFallback });
  if (transport === 'direct') return directPlaybackUrl(source);
  if (transport === 'manifest') return manifestPlaybackUrl(source);
  if (transport === 'proxy') return typeof source.url === 'string' ? source.url : '';
  // Embed (and unsupported direct-like) sources load their raw URL.
  return typeof source.url === 'string' ? source.url : '';
}

/**
 * Returns a source's external (Stremio sidecar) subtitles that are safe to attach
 * as <track> elements: WebVTT delivered through the signed subtitle-only proxy
 * (strict same-origin shape), bounded per source. HLS sidecars stay manifest
 * tracks (they are not attached here).
 */
export function externalSubtitleTracks(source) {
  if (!source || typeof source !== 'object' || source.mode === 'embed') return [];
  if (!Array.isArray(source.subtitles)) return [];
  const out = [];
  for (const sub of source.subtitles) {
    if (out.length >= 8) break;
    if (!sub || typeof sub !== 'object') continue;
    if (sub.format && sub.format !== 'vtt') continue;
    const url = sub.url;
    if (typeof url !== 'string' || url.length > MAX_PROXY_URL_LENGTH) continue;
    if (!/^\/api\/proxy\?t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(url)) continue;
    out.push({
      url,
      lang: typeof sub.lang === 'string' ? sub.lang.trim().slice(0, 40) : '',
      label: typeof sub.label === 'string' ? sub.label.trim().slice(0, 80) : '',
    });
  }
  return out;
}

/** True when a failed direct attempt should retry the same source through its signed proxy. */
export function shouldFallbackToProxy(source, { consent = '', proxyFallback = false } = {}) {
  return (
    consent === 'allow' &&
    !proxyFallback &&
    typeof source?.url === 'string' &&
    source.url.length > 0 &&
    Boolean(directPlaybackUrl(source))
  );
}

function readDirectConsent() {
  try {
    const value = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(DIRECT_CONSENT_KEY) : null;
    return value === 'allow' || value === 'deny' ? value : '';
  } catch {
    return '';
  }
}

function writeDirectConsent(value) {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(DIRECT_CONSENT_KEY, value);
  } catch {
    /* storage blocked — consent lasts for this player instance */
  }
}

export function createPlayer({
  mount,
  sources,
  startIndex = null,
  poster = '',
  startAt = 0,
  next = null, // { label: 'S1 E2 · Name', onPlay: fn }
  prev = null, // { label: 'S1 E0 · Name', onPlay: fn }
  media = null, // { title, artist, album, artwork: [{ src, sizes, type }] } → OS lock-screen / media keys
  embedToolsHost = null, // optional element outside the player where embed helper buttons mount
  onProgress = null, // (position, duration, {final}) => void
  onSourceChange = null, // (index, source) => void
  onAllFailed = null, // (failures) => void
  onEnded = null, // () => void
}) {
  const ac = new AbortController();
  const sig = { signal: ac.signal };

  const ms = typeof navigator !== 'undefined' && 'mediaSession' in navigator ? navigator.mediaSession : null;
  let msLastPositionAt = 0;

  let currentIndex = -1;
  let currentSource = null;
  let mode = 'video';
  let hls = null;
  let hlsStarted = false;
  let hlsNetworkRetries = 0;
  let hlsMediaRetries = 0;
  let hlsNetworkErrors = 0;
  let dash = null;
  let dashNetworkErrors = 0;
  let pendingDashError = '';
  let pendingHlsError = null; // { type, details } fatal HLS error seen while hidden
  let gestureAutoplay = false; // current load was started by a viewer gesture; bypass saver gate
  let stallCheckTimer = null;
  let stallLastProgressAt = 0;
  let stallLastTime = 0;
  // Network activity (manifest/fragment events) tracked separately from
  // playhead progress: loading stalls fail only when BOTH are stale, playing
  // stalls on playhead stagnation alone.
  let stallLastNetworkAt = 0;
  // HLS/DASH recovery-budget refill gate: budgets refill only after sustained
  // progress (>=5s playhead or >=30s since last refill), capped per load, so
  // a fragment-then-fatal loop cannot refill forever and block failover.
  let recoverRefillAt = 0;
  let recoverRefillPos = 0;
  let recoveriesThisLoad = 0;
  let autoplayTried = false;
  let resumePoint = Number(startAt) || 0;
  let loadResume = resumePoint;
  let loadSeekDone = false;
  let scrubbing = false;
  let lastSentAt = 0;
  let lastUiSecond = -1;
  let lastUiDuration = -1;
  let idleTimer = null;
  let resumeTimer = null;
  let countdownTimer = null;
  let countdownLeft = 0;
  let navigated = false;
  let destroyed = false;
  let failNextIndex = -1;
  let preferredStart = 0;
  let wasPlayingWhenHidden = false;
  let userPaused = false;
  let manualSubtitleChoice = null; // null → viewer prefs; { mode: 'off' } or { mode: 'track', lang, label }
  let openMenuName = null; // 'subtitles' | 'quality' | null
  let externalReturn = null; // { index, openedAt } — set when "Open in new tab" is clicked for a WAF check
  let externalReturnTimer = null;
  let lastFinalAt = 0;
  let lastFinalPos = -1;
  let lastPointerControlsAt = 0;
  let bannerDismissedFor = null; // source object whose WAF banner was explicitly dismissed
  const suppressedProbes = new Set(); // source objects whose probe hint should not pop again during this load
  // Providers whose probe hint the viewer already dismissed ("load frame anyway",
  // reload after solving a check elsewhere, or closing the hint) — persisted in
  // localStorage so the choice survives reloads. Keyed by provider id/name, not
  // the per-title source object, so it applies across titles.
  const EMBED_DISMISS_KEY = 'rr_embed_dismiss_v1';
  function embedProviderKey(source) {
    const id = String(source?.providerId || source?.providerName || '').trim().toLowerCase();
    if (id) return id;
    try {
      return new URL(source?.url || '').hostname.toLowerCase();
    } catch {
      return '';
    }
  }
  function loadPersistedEmbedDismissals() {
    try {
      if (typeof localStorage === 'undefined') return new Set();
      const raw = JSON.parse(localStorage.getItem(EMBED_DISMISS_KEY) || '[]');
      return new Set(Array.isArray(raw) ? raw.map((v) => String(v)) : []);
    } catch {
      return new Set();
    }
  }
  const persistedProbeDismissals = loadPersistedEmbedDismissals();
  function rememberProbeDismissal(source) {
    const key = embedProviderKey(source);
    if (!key) return;
    persistedProbeDismissals.add(key);
    try {
      localStorage.setItem(EMBED_DISMISS_KEY, JSON.stringify([...persistedProbeDismissals]));
    } catch {
      /* storage blocked/full: dismissal stays session-only */
    }
  }
  function probeDismissed(source) {
    return !!source && (suppressedProbes.has(source) || persistedProbeDismissals.has(embedProviderKey(source)));
  }
  const failed = new Set();
  const proxyFallback = new Set(); // source objects already retried via full proxy (identity-keyed)
  const manifestFallback = new Set(); // source objects already retried via manifest-only proxy (identity-keyed)
  let directConsent = readDirectConsent(); // '' (ask) | 'allow' | 'deny', remembered per tab
  let pendingConsent = null; // { source, index, auto, manual } while the direct-playback prompt is open
  let consentReturnFocus = null; // element to refocus when the prompt closes
  let pendingProxyPrompt = null; // { source, index, reason, attemptedTransport } while the full-proxy prompt is open
  let proxyPromptReturnFocus = null; // element to refocus when the full-proxy prompt closes
  let activeTransport = ''; // transport of the CURRENT load: 'direct' | 'manifest' | 'proxy' | ''
  let mediaAttempt = 0; // invalidates stale <video> error microtasks across same-source reloads

  /* ------------------------------- DOM ------------------------------- */

  const video = h('video', {
    class: 'player-video',
    playsinline: true,
    preload: 'metadata',
    poster,
    'aria-label': 'Video player',
  });
  const iframe = h('iframe', {
    class: 'player-embed hidden',
    allow: 'autoplay; fullscreen; encrypted-media; picture-in-picture',
    allowfullscreen: true,
    title: 'Embedded player',
  });

  const loadingLabel = h('span', null, 'Loading stream…');
  const loading = h('div', { class: 'player-loading hidden' }, h('span', { class: 'spinner' }), loadingLabel);

  const bigPlay = h(
    'button',
    { class: 'player-bigplay hidden', type: 'button', 'aria-label': 'Play' },
    icon('play', 44),
  );

  const resumeText = h('span', null, '');
  const resumeNotice = h(
    'div',
    { class: 'player-resume hidden' },
    resumeText,
    h('button', { class: 'pill-btn', type: 'button', onclick: startOver }, 'Start over'),
  );

  const nextLabel = h('div', { class: 'end-title' }, '');
  const nextCount = h('div', { class: 'end-sub' }, '');
  const nextOverlay = h(
    'div',
    { class: 'player-end hidden' },
    h('div', { class: 'end-card' },
      h('div', { class: 'end-kicker' }, 'Up next'),
      nextLabel,
      nextCount,
      h('div', { class: 'end-actions' },
        h('button', { class: 'btn btn-primary', type: 'button', onclick: goNext }, icon('play', 18), 'Play now'),
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: replay }, 'Replay'),
      ),
    ),
  );
  const replayOverlay = h(
    'div',
    { class: 'player-end hidden' },
    h('div', { class: 'end-card' },
      h('div', { class: 'end-kicker' }, 'Finished'),
      h('div', { class: 'end-actions' },
        h('button', { class: 'btn btn-primary', type: 'button', onclick: replay }, icon('refresh', 18), 'Watch again'),
      ),
    ),
  );

  const failText = h('p', { class: 'fail-text' }, 'None of the sources would play here.');
  const failDetails = h('div', { class: 'fail-details' });
  const failNextBtn = h(
    'button',
    { class: 'btn btn-primary hidden', type: 'button', onclick: () => tryNextFailed({ gesture: true }) },
    icon('arrowRight', 18),
    'Try next source',
  );
  const failRetryBtn = h(
    'button',
    { class: 'btn btn-primary', type: 'button', onclick: () => retryAll({ gesture: true }) },
    icon('refresh', 18),
    'Try again',
  );
  const failOverlay = h(
    'div',
    { class: 'player-fail hidden' },
    h('div', { class: 'fail-card' },
      h('div', { class: 'fail-mark' }, icon('alert', 30)),
      h('h3', null, 'Playback failed'),
      failText,
      failDetails,
      h('div', { class: 'end-actions' },
        failNextBtn,
        failRetryBtn,
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => window.dispatchEvent(new CustomEvent('rr:report-source')) }, 'Report a problem'),
      ),
    ),
  );

  /* --------------------------- direct playback consent --------------------------- */

  const consentText = h('p', { class: 'fail-text' }, '');
  const consentDirectBtn = h(
    'button',
    { class: 'btn btn-primary', type: 'button', onclick: () => chooseDirectConsent('allow') },
    icon('play', 18),
    'Play direct',
  );
  const consentProxyBtn = h(
    'button',
    { class: 'btn btn-ghost', type: 'button', onclick: () => chooseDirectConsent('deny') },
    'Use full proxy',
  );
  const consentOverlay = h(
    'div',
    { class: 'player-fail direct-consent hidden', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Direct playback' },
    h('div', { class: 'fail-card' },
      h('div', { class: 'fail-mark direct-mark' }, icon('play', 30)),
      h('h3', null, 'Play directly from the provider?'),
      consentText,
      h('div', { class: 'end-actions' },
        consentDirectBtn,
        consentProxyBtn,
      ),
    ),
  );

  /* --------------------------- full proxy fallback prompt --------------------------- */

  const proxyPromptTitle = h('h3', null, 'Use the full proxy?');
  const proxyPromptText = h('p', { class: 'fail-text' }, '');
  const proxyPromptUseBtn = h(
    'button',
    { class: 'btn btn-primary', type: 'button', onclick: () => useFullProxy() },
    icon('shield', 18),
    'Use full proxy',
  );
  const proxyPromptCancelBtn = h(
    'button',
    { class: 'btn btn-ghost', type: 'button', onclick: () => cancelProxyPrompt() },
    'Cancel',
  );
  const proxyPromptOverlay = h(
    'div',
    { class: 'player-fail proxy-prompt hidden', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Full proxy fallback' },
    h('div', { class: 'fail-card' },
      h('div', { class: 'fail-mark direct-mark' }, icon('shield', 30)),
      proxyPromptTitle,
      proxyPromptText,
      h('div', { class: 'end-actions' },
        proxyPromptUseBtn,
        proxyPromptCancelBtn,
      ),
    ),
  );

  /* ------------------------------ embed WAF helpers ------------------------------ */

  const wafBannerText = h('span', { class: 'waf-banner-text' }, '');
  const wafBanner = h(
    'div',
    { class: 'waf-banner hidden', role: 'status' },
    icon('lock', 17),
    wafBannerText,
    h('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: () => openExternal() }, icon('external', 15), 'Open in new tab'),
    h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => reloadEmbed() }, icon('refresh', 15), 'Reload'),
    h('button', { class: 'waf-close', type: 'button', 'aria-label': 'Dismiss verification notice', onclick: () => dismissWafBanner() }, icon('close', 16)),
  );

  const wafTitle = h('h3', null, 'Captcha or blank player?');
  const wafText = h('p', { class: 'fail-text' }, '');
  const wafSteps = h('div', { class: 'fail-details waf-steps' });
  const wafRetryLabel = h('span', null, 'Reload frame');
  const wafRetryBtn = h(
    'button',
    { class: 'btn btn-ghost', type: 'button', onclick: () => reloadEmbed() },
    icon('refresh', 18),
    wafRetryLabel,
  );
  const wafNextBtn = h(
    'button',
    { class: 'btn btn-ghost', type: 'button', onclick: () => tryNextFromWaf() },
    icon('arrowRight', 18),
    'Try next source',
  );
  const wafOverlay = h(
    'div',
    { class: 'player-fail waf-overlay hidden' },
    h('div', { class: 'fail-card waf-card' },
      h(
        'button',
        { class: 'waf-close waf-overlay-close', type: 'button', 'aria-label': 'Close verification help', title: 'Close', onclick: () => dismissWafOverlay() },
        icon('close', 16),
      ),
      h('div', { class: 'fail-mark waf-mark' }, icon('lock', 30)),
      wafTitle,
      wafText,
      wafSteps,
      h('div', { class: 'end-actions' },
        h('button', { class: 'btn btn-primary', type: 'button', onclick: () => openExternal() }, icon('external', 18), 'Open in new tab'),
        wafRetryBtn,
        wafNextBtn,
      ),
    ),
  );

  const embedTools = h(
    'div',
    { class: 'embed-tools hidden' },
    h('button', { class: 'embed-tool', type: 'button', title: 'Open provider in a new tab', onclick: () => openExternal() }, icon('external', 14), 'New tab'),
    h('button', { class: 'embed-tool', type: 'button', title: 'Reload the embedded player', onclick: () => reloadEmbed() }, icon('refresh', 14), 'Reload'),
    h('button', { class: 'embed-tool', type: 'button', title: 'Captcha or blank player? Get help clearing it', onclick: () => openWafHelp() }, icon('lock', 14), 'Captcha?'),
  );

  const seek = h('input', { class: 'pc-seek', type: 'range', min: '0', max: '1000', step: '1', value: '0', 'aria-label': 'Seek' });
  const curTime = h('span', { class: 'pc-cur' }, '0:00');
  const durTime = h('span', { class: 'pc-dur' }, '0:00');
  const btnPlay = h('button', { class: 'pc-btn', type: 'button', 'aria-label': 'Play', title: 'Play (Space)' }, icon('play', 24));
  const btnBack = h('button', { class: 'pc-btn pc-skip', type: 'button', 'aria-label': 'Back 10 seconds', title: 'Back 10s (←)' }, icon('back10', 22));
  const btnFwd = h('button', { class: 'pc-btn pc-skip', type: 'button', 'aria-label': 'Forward 10 seconds', title: 'Forward 10s (→)' }, icon('fwd10', 22));
  const btnMute = h('button', { class: 'pc-btn', type: 'button', 'aria-label': 'Mute', title: 'Mute (M)' }, icon('volume', 22));
  const vol = h('input', { class: 'pc-vol', type: 'range', min: '0', max: '1', step: '0.05', value: '1', 'aria-label': 'Volume' });
  const btnPip = h('button', { class: 'pc-btn pc-pip', type: 'button', 'aria-label': 'Picture in picture', title: 'Picture in picture (P)' }, icon('pip', 22));
  const btnFs = h('button', { class: 'pc-btn', type: 'button', 'aria-label': 'Fullscreen', title: 'Fullscreen (F)' }, icon('fullscreen', 22));

  const btnSubs = h(
    'button',
    {
      class: 'pc-btn pc-subs',
      type: 'button',
      'aria-label': 'Subtitles: Off',
      title: 'Subtitles: Off',
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
    },
    icon('captions', 22),
  );
  const subtitleMenu = h('div', { class: 'pc-menu hidden', role: 'menu', 'aria-label': 'Subtitles' });
  const subtitleWrap = h('div', { class: 'pc-menu-wrap' }, btnSubs, subtitleMenu);

  const btnQuality = h(
    'button',
    {
      class: 'pc-btn pc-quality',
      type: 'button',
      'aria-label': 'Quality: Auto',
      title: 'Quality: Auto',
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
    },
    icon('hd', 22),
  );
  const qualityMenu = h('div', { class: 'pc-menu hidden', role: 'menu', 'aria-label': 'Quality' });
  const qualityWrap = h('div', { class: 'pc-menu-wrap' }, btnQuality, qualityMenu);

  const controls = h(
    'div',
    { class: 'player-controls' },
    seek,
    h(
      'div',
      { class: 'pc-row' },
      btnPlay,
      btnBack,
      btnFwd,
      h('div', { class: 'pc-time' }, curTime, h('span', { class: 'pc-sep' }, ' / '), durTime),
      h('span', { class: 'pc-spacer' }),
      h('div', { class: 'pc-volume' }, btnMute, vol),
      subtitleWrap,
      qualityWrap,
      btnPip,
      btnFs,
    ),
  );

  if (embedToolsHost) embedToolsHost.replaceChildren(embedTools);

  const root = h(
    'div',
    { class: 'player', tabindex: '0', 'data-state': 'idle' },
    video,
    iframe,
    embedToolsHost ? null : embedTools,
    wafBanner,
    loading,
    bigPlay,
    resumeNotice,
    wafOverlay,
    failOverlay,
    nextOverlay,
    replayOverlay,
    consentOverlay,
    proxyPromptOverlay,
    controls,
  );
  mount.replaceChildren(root);

  if (!document.pictureInPictureEnabled) btnPip.classList.add('hidden');

  /* ------------------------------ media session ------------------------------ */

  // OS-level media controls (lock screen, notification shade, headphone keys). Only meaningful for
  // native <video> playback; embed iframes are cross-origin and keep their own controls.
  function setMediaSessionState(state) {
    if (!ms) return;
    try {
      ms.playbackState = state;
    } catch {
      /* unsupported state on this browser */
    }
  }

  function syncMediaPosition(force = false) {
    if (!ms || typeof ms.setPositionState !== 'function' || mode !== 'video' || destroyed) return;
    const duration = Number(video.duration);
    const position = Number(video.currentTime);
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position)) return;
    const now = Date.now();
    if (!force && now - msLastPositionAt < 1000) return;
    msLastPositionAt = now;
    try {
      ms.setPositionState({
        duration,
        playbackRate: Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1,
        position: Math.min(Math.max(0, position), duration),
      });
    } catch {
      /* state can be rejected mid-seek; next update retries */
    }
  }

  function setupMediaSession() {
    if (!ms) return;
    if (media && typeof MediaMetadata === 'function') {
      const artwork = (Array.isArray(media.artwork) ? media.artwork : [])
        .filter((a) => a && typeof a.src === 'string' && a.src)
        .map((a) => {
          let src = a.src;
          try {
            src = new URL(a.src, location.href).href;
          } catch {
            /* keep as-is */
          }
          return { src, sizes: a.sizes || '', type: a.type || '' };
        });
      try {
        ms.metadata = new MediaMetadata({
          title: media.title || '',
          artist: media.artist || '',
          album: media.album || '',
          artwork,
        });
      } catch {
        /* metadata unsupported */
      }
    }

    const setHandler = (action, handler) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        /* action not supported by this browser */
      }
    };
    setHandler('play', () => {
      if (mode !== 'video' || root.classList.contains('is-failed') || root.classList.contains('is-ended')) return;
      if (video.paused) {
        userPaused = false;
        togglePlay();
      }
    });
    setHandler('pause', () => {
      if (mode === 'video' && !video.paused) {
        userPaused = true;
        togglePlay();
      }
    });
    setHandler('stop', () => {
      if (mode === 'video' && !video.paused) {
        userPaused = true;
        video.pause();
      }
    });
    setHandler('seekbackward', (details) => seekBy(-(Number(details?.seekOffset) || 10)));
    setHandler('seekforward', (details) => seekBy(Number(details?.seekOffset) || 10));
    setHandler('seekto', (details) => {
      if (Number.isFinite(details?.seekTime)) seekTo(details.seekTime);
    });
    setHandler('nexttrack', next ? () => goNext() : null);
    setHandler('previoustrack', prev ? () => goPrev() : null);
  }

  function teardownMediaSession() {
    if (!ms) return;
    setMediaSessionState('none');
    for (const action of ['play', 'pause', 'stop', 'seekbackward', 'seekforward', 'seekto', 'nexttrack', 'previoustrack']) {
      try {
        ms.setActionHandler(action, null);
      } catch {
        /* ignore */
      }
    }
    if (typeof ms.setPositionState === 'function') {
      try {
        ms.setPositionState();
      } catch {
        /* ignore */
      }
    }
    try {
      ms.metadata = null;
    } catch {
      /* ignore */
    }
  }

  /* ------------------------------ helpers ------------------------------ */

  function setBtnIcon(btn, name, size = 22) {
    btn.replaceChildren(icon(name, size));
  }

  function setLoading(show, label) {
    if (label) loadingLabel.textContent = label;
    loading.classList.toggle('hidden', !show);
    syncStallWatchdog();
  }

  function showBigPlay(show) {
    bigPlay.classList.toggle('hidden', !show);
  }

  function isPageHidden() {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  }

  function stopCountdown() {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }

  // Up-next countdown ticks only while the tab is visible and playback is ended;
  // hidden tabs clear the interval and resume from `countdownLeft` on return.
  function startCountdownTicker() {
    stopCountdown();
    if (!next) {
      nextOverlay.classList.add('hidden');
      return;
    }
    if (destroyed || navigated || isPageHidden() || countdownLeft <= 0) return;
    nextLabel.textContent = next.label;
    nextCount.textContent = `Playing in ${countdownLeft}s`;
    nextOverlay.classList.remove('hidden');
    countdownTimer = setInterval(() => {
      if (isPageHidden()) {
        stopCountdown();
        return;
      }
      countdownLeft -= 1;
      if (countdownLeft <= 0) {
        stopCountdown();
        goNext();
      } else {
        nextCount.textContent = `Playing in ${countdownLeft}s`;
      }
    }, 1000);
  }

  function beginEndCountdown() {
    countdownLeft = 6;
    startCountdownTicker();
  }

  function hideEndOverlays() {
    stopCountdown();
    nextOverlay.classList.add('hidden');
    replayOverlay.classList.add('hidden');
    root.classList.remove('is-ended');
  }

  function showControls() {
    root.classList.remove('is-idle');
    clearTimeout(idleTimer);
    idleTimer = null;
    if (mode === 'video' && !video.paused && !video.ended && !root.classList.contains('is-failed')) {
      idleTimer = setTimeout(() => {
        if (
          mode === 'video' &&
          !video.paused &&
          !video.ended &&
          !scrubbing &&
          !openMenuName &&
          !root.classList.contains('is-failed')
        ) {
          root.classList.add('is-idle');
        }
      }, 4000);
    }
  }

  // pointermove can fire at 60-120 Hz; keep controls visible while throttling the
  // idle-timer reset/DOM class work to at most a few updates per second.
  function showControlsFromPointer() {
    const now = Date.now();
    if (!root.classList.contains('is-idle') && now - lastPointerControlsAt < 500) return;
    lastPointerControlsAt = now;
    showControls();
  }

  function updatePlayButton() {
    const playing = mode === 'video' && !video.paused && !video.ended;
    setBtnIcon(btnPlay, playing ? 'pause' : 'play', 24);
    btnPlay.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    btnPlay.title = playing ? 'Pause (Space)' : 'Play (Space)';
  }

  function updateVolumeUi() {
    const muted = video.muted || video.volume === 0;
    setBtnIcon(btnMute, muted ? 'mute' : 'volume', 22);
    btnMute.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    vol.value = muted ? '0' : String(video.volume);
    vol.style.setProperty('--fill', `${(muted ? 0 : video.volume) * 100}%`);
  }

  function updateProgressUi() {
    const d = Number.isFinite(video.duration) ? video.duration : 0;
    const t = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    // timeupdate fires ~4x/s; the label/bar only change per second, so skip
    // same-second DOM/style writes (scrubbing and duration changes still pass).
    if (!scrubbing && d === lastUiDuration && Math.floor(t) === lastUiSecond) return;
    lastUiSecond = Math.floor(t);
    lastUiDuration = d;
    if (!scrubbing) seek.value = d > 0 ? String(Math.round((t / d) * 1000)) : '0';
    curTime.textContent = fmtTime(t);
    durTime.textContent = d > 0 ? fmtTime(d) : '0:00';
    seek.style.setProperty('--played', d > 0 ? `${(t / d) * 100}%` : '0%');
    let bufferedEnd = 0;
    try {
      for (let i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= t + 0.5) bufferedEnd = Math.max(bufferedEnd, video.buffered.end(i));
      }
    } catch {
      /* buffered can throw before metadata */
    }
    seek.style.setProperty('--buffered', d > 0 ? `${Math.min(100, (bufferedEnd / d) * 100)}%` : '0%');
  }

  function emitProgress(force = false) {
    if (destroyed && !force) return;
    if (mode !== 'video' || !currentSource || currentSource.mode === 'embed') return;
    const d = Number(video.duration);
    const p = Number(video.currentTime);
    if (!Number.isFinite(d) || d <= 0 || !Number.isFinite(p) || p < 0) return;
    const now = Date.now();
    if (!force && now - lastSentAt < PROGRESS_SAVE_MS) return;
    // Collapse duplicate final flushes (e.g. pause + hide/pagehide in the same tick)
    // into one network beacon at the same playback position.
    if (force && lastFinalPos >= 0 && Math.abs(p - lastFinalPos) < 0.05 && now - lastFinalAt < 1000) return;
    if (force) {
      lastFinalAt = now;
      lastFinalPos = p;
    }
    lastSentAt = now;
    if (typeof onProgress === 'function') onProgress(p, d, { final: force });
  }

  function captureResumePoint() {
    if (mode === 'video' && video.readyState >= 1 && Number.isFinite(video.currentTime) && video.currentTime > 1) {
      resumePoint = video.currentTime;
    }
  }

  /* ------------------------------ embed WAF helpers ------------------------------ */

  function hideWafOverlay() {
    wafOverlay.classList.add('hidden');
    root.classList.remove('is-waf-blocked');
  }

  function hideWafBanner() {
    wafBanner.classList.add('hidden');
    root.classList.remove('has-waf-banner');
  }

  function dismissWafBanner() {
    if (currentSource) {
      bannerDismissedFor = currentSource;
      suppressedProbes.add(currentSource);
      rememberProbeDismissal(currentSource);
    }
    hideWafBanner();
  }

  function dismissWafOverlay() {
    if (currentSource) {
      suppressedProbes.add(currentSource);
      rememberProbeDismissal(currentSource);
    }
    hideWafOverlay();
    hideWafBanner();
  }

  function setWafRetryLabel(text, iconName = 'refresh') {
    wafRetryLabel.textContent = text;
    wafRetryBtn.replaceChildren(icon(iconName, 18), wafRetryLabel);
  }

  function nextOtherIndex() {
    const n = sources.length;
    if (n < 2) return -1;
    for (let step = 1; step < n; step++) {
      const i = (currentIndex + step) % n;
      if (!failed.has(i)) return i;
    }
    return (currentIndex + 1) % n;
  }

  function tryNextFromWaf() {
    const nextIndex = nextOtherIndex();
    if (nextIndex < 0) return;
    hideWafOverlay();
    hideWafBanner();
    externalReturn = null;
    loadSource(nextIndex, { auto: false, gesture: true });
  }

  function showWafOverlay(probe) {
    if (mode !== 'embed' || !currentSource) return;
    hideWafBanner();
    setLoading(false);
    wafNextBtn.classList.toggle('hidden', sources.length < 2);
    const waf = probe?.waf || null;
    const label = waf?.label || 'verification check';

    if (probe?.frameBlocked) {
      wafTitle.textContent = waf?.captcha
        ? `${currentSource.providerName} blocks the captcha in-frame`
        : `${currentSource.providerName} blocks embedding`;
      wafText.textContent = waf?.captcha
        ? `${probe.frameReason} stops the ${label} from rendering inside Reelraid. Open ${currentSource.providerName} in a new tab to solve the captcha there.`
        : `${probe.frameReason} stops this player from loading inside Reelraid. Open it in a new tab to watch it there.`;
      wafSteps.replaceChildren(
        h('div', { class: 'fail-row' }, h('strong', null, '1'), ` Open ${currentSource.providerName} in a new tab.`),
        waf?.captcha
          ? h('div', { class: 'fail-row' }, h('strong', null, '2'), ' Solve the captcha or verification check there.')
          : null,
        waf?.captcha
          ? h('div', { class: 'fail-row' }, h('strong', null, '3'), ' Come back here — the frame reloads automatically.')
          : h('div', { class: 'fail-row' }, h('strong', null, '2'), ' Or pick another source from the dropdown.'),
      );
      setWafRetryLabel('Load frame anyway');
    } else if (waf) {
      wafTitle.textContent = `${label} may appear`;
      wafText.textContent = `${currentSource.providerName} is behind ${label}. ${
        waf.captcha
          ? 'Solve the captcha directly in the frame, or open a new tab if the frame hides it.'
          : 'The server probe was blocked; your browser may still load it or ask for verification.'
      }`;
      wafSteps.replaceChildren(
        h('div', { class: 'fail-row' }, h('strong', null, 'In-frame'), ' Solve the check inside the player.'),
        h('div', { class: 'fail-row' }, h('strong', null, 'New tab'), ' Complete it there, come back, and the frame reloads.'),
        h('div', { class: 'fail-row' }, h('strong', null, 'Still stuck?'), ' Try the next source from the dropdown.'),
      );
      setWafRetryLabel('Reload frame');
    } else {
      wafTitle.textContent = 'Captcha or blank player?';
      wafText.textContent =
        'Some providers show a Cloudflare or captcha check before the video. Reelraid cannot see inside cross-origin frames, so open the provider in a new tab to clear it, then come back.';
      wafSteps.replaceChildren(
        h('div', { class: 'fail-row' }, h('strong', null, '1'), ' Open the provider in a new tab and solve its check.'),
        h('div', { class: 'fail-row' }, h('strong', null, '2'), ' Come back here — the frame reloads automatically.'),
        h('div', { class: 'fail-row' }, h('strong', null, '3'), ' If it stays blank, pick another source from Sources.'),
      );
      setWafRetryLabel('Reload frame');
    }
    root.classList.add('is-waf-blocked');
    wafOverlay.classList.remove('hidden');
  }

  function showWafBannerFor(probe) {
    if (!currentSource || !probe?.waf?.captcha) return;
    if (bannerDismissedFor === currentSource || probeDismissed(currentSource)) return;
    const label = probe.waf.label || 'verification check';
    wafBannerText.textContent = `${currentSource.providerName} may ask for a ${label}. Solve it in the frame, or open a new tab, finish it there, then reload.`;
    wafBanner.classList.remove('hidden');
    root.classList.add('has-waf-banner');
  }

  function applyProbeUi(source) {
    hideWafBanner();
    hideWafOverlay();
    const probe = source?.embedProbe;
    if (!probe || probeDismissed(source)) return;
    // A framing block on a challenge page only condemns that page: a real browser
    // may clear the check and frame the player. Hard-overlay only when the probe
    // found framing headers with no solvable check behind them.
    if (probe.frameBlocked && !probe.waf?.captcha) {
      showWafOverlay(probe);
      return;
    }
    if (bannerDismissedFor === source) return;
    if (probe.waf?.captcha) showWafBannerFor(probe);
  }

  function openWafHelp() {
    if (mode !== 'embed' || !currentSource) return;
    const p = currentSource.embedProbe;
    showWafOverlay(p && (p.frameBlocked || p.waf) ? p : null);
  }

  function openExternal() {
    if (mode !== 'embed' || !currentSource?.url) return;
    const index = currentIndex;
    const a = document.createElement('a');
    if (!isSafeMediaUrl(currentSource.url)) return;
    a.href = currentSource.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    if (externalReturnTimer) {
      clearTimeout(externalReturnTimer);
      externalReturnTimer = null;
    }
    externalReturn = { index, openedAt: Date.now() };
  }

  function maybeReloadAfterExternal() {
    if (destroyed || !externalReturn) return;
    if (document.visibilityState === 'hidden') return;
    const wait = 900 - (Date.now() - externalReturn.openedAt);
    if (wait > 0) {
      // Focus events can fire before the new tab takes over; re-check once the gesture
      // has settled. Keep one handle so focus + visibilitychange cannot stack timers.
      if (externalReturnTimer) clearTimeout(externalReturnTimer);
      externalReturnTimer = setTimeout(() => {
        externalReturnTimer = null;
        if (!destroyed) maybeReloadAfterExternal();
      }, wait + 50);
      return;
    }
    if (externalReturn.index !== currentIndex || mode !== 'embed' || !currentSource) {
      externalReturn = null;
      return;
    }
    const providerName = currentSource.providerName || 'Provider';
    externalReturn = null;
    reloadEmbed({ auto: true });
    toast(`Welcome back — reloading ${providerName} after your check.`, 'info', 3600);
  }

  function reloadEmbed({ auto = false } = {}) {
    if (destroyed || mode !== 'embed' || !currentSource) return;
    const index = currentIndex;
    const url = currentSource.url;
    if (!isSafeMediaUrl(url)) {
      failCurrent('unsafe source URL');
      return;
    }
    suppressedProbes.add(currentSource);
    rememberProbeDismissal(currentSource);
    externalReturn = null;
    hideWafOverlay();
    hideWafBanner();
    setLoading(true, auto ? 'Checking provider again…' : 'Reloading embed…');
    // Re-assigning src reloads the frame without bouncing through about:blank.
    iframe.addEventListener(
      'load',
      () => {
        if (!destroyed && mode === 'embed' && currentIndex === index) setLoading(false);
      },
      { once: true },
    );
    iframe.src = url;
  }

  /* ------------------------------ source loading ------------------------------ */

  function playbackTime() {
    return Number.isFinite(video.currentTime) ? video.currentTime : 0;
  }

  function noteStallProgress() {
    // Network activity only; playhead progress is tracked by the watchdog tick.
    if (destroyed) return;
    stallLastNetworkAt = Date.now();
  }

  function resetStallClock() {
    stallLastProgressAt = Date.now();
    stallLastNetworkAt = Date.now();
    stallLastTime = playbackTime();
  }

  /** True when recovery budgets may refill (sustained progress, under cap). */
  function refillRecoveryBudgets() {
    if (recoveriesThisLoad >= 12) return false;
    const now = Date.now();
    const t = playbackTime();
    if (Math.abs(t - recoverRefillPos) >= 5 || now - recoverRefillAt >= 30000) {
      recoverRefillAt = now;
      recoverRefillPos = t;
      recoveriesThisLoad += 1;
      return true;
    }
    return false;
  }

  function stallWatchActive() {
    if (destroyed || isPageHidden() || mode !== 'video' || !currentSource || currentSource.mode === 'embed') return false;
    if (video.ended || root.classList.contains('is-ended') || root.classList.contains('is-failed')) return false;
    const state = root.dataset.state;
    if (state === 'playing') return !video.paused;
    if (state === 'loading') {
      // Keep counting while metadata loads or a play() attempt is pending; stop once canplay
      // has arrived and autoplay was blocked waiting for the viewer's big-play click.
      if (!video.paused) return true;
      return !autoplayTried || !loading.classList.contains('hidden');
    }
    return false;
  }

  // The 2s stall interval only runs while playback/loading actually needs
  // watching; paused, ended, embed, failed, hidden and big-play-idle players
  // let the timer queue go quiet.
  function syncStallWatchdog() {
    if (destroyed || !stallWatchActive()) {
      if (stallCheckTimer) {
        clearInterval(stallCheckTimer);
        stallCheckTimer = null;
      }
      return;
    }
    if (!stallCheckTimer) stallCheckTimer = setInterval(checkStallWatchdog, STALL_TICK_MS);
  }

  function checkStallWatchdog() {
    if (destroyed) return;
    if (isPageHidden() || !stallWatchActive()) {
      resetStallClock();
      syncStallWatchdog();
      return;
    }
    const t = playbackTime();
    if (Math.abs(t - stallLastTime) > 0.05) {
      stallLastTime = t;
      stallLastProgressAt = Date.now();
      return;
    }
    if (Date.now() - stallLastProgressAt >= STALL_FAIL_MS) {
      // Loading: slow lazy-library/manifest/first-segment with recent network
      // activity is not a stall yet — fail only when network is stale too.
      // Playing: playhead stagnation alone fails (ABR buffering ahead of a
      // frozen playhead must not mask the stall forever).
      const isLoading = root.dataset.state === 'loading';
      const networkStale = Date.now() - stallLastNetworkAt >= STALL_FAIL_MS;
      if (isLoading && !networkStale) {
        stallLastProgressAt = Date.now();
        return;
      }
      stallLastProgressAt = Date.now();
      failCurrent('stream stalled');
    }
  }

  function teardownMedia({ keepResume = true, blankEmbed = true } = {}) {
    // Flush final progress before switching/failing over: the in-memory
    // resumePoint alone loses up to a save interval if the tab closes while
    // the next source is still buffering (duration resets to 0 then).
    try { emitProgress(true); } catch { /* progress callback must not break teardown */ }
    recoveriesThisLoad = 0;
    if (keepResume) captureResumePoint();
    mediaAttempt += 1;
    activeTransport = '';
    gestureAutoplay = false;
    hideDirectConsent();
    hideProxyPrompt();
    closeMenus({ quiet: true });
    clearTimeout(idleTimer);
    idleTimer = null;
    failNextIndex = -1;
    wasPlayingWhenHidden = false;
    pendingDashError = '';
    pendingHlsError = null;
    lastUiSecond = -1;
    lastUiDuration = -1;
    userPaused = false;
    externalReturn = null;
    msLastPositionAt = 0;
    setMediaSessionState('none');
    // Clear stale lock-screen position/duration from the previous source.
    try {
      if (ms && typeof ms.setPositionState === 'function') ms.setPositionState();
    } catch { /* ignore */ }
    hideWafOverlay();
    hideWafBanner();
    embedTools.classList.add('hidden');
    if (hls) {
      try {
        hls.destroy();
      } catch {
        /* already dead */
      }
      hls = null;
    }
    if (dash) {
      try {
        dash.destroy();
      } catch {
        /* already dead */
      }
      dash = null;
    }
    disableExternalSubtitles();
    try {
      video.pause();
    } catch {
      /* ignore */
    }
    video.removeAttribute('src');
    try {
      video.load();
    } catch {
      /* ignore */
    }
    if (blankEmbed) iframe.src = 'about:blank';
    iframe.classList.add('hidden');
    video.classList.remove('hidden');
    hideEndOverlays();
    failOverlay.classList.add('hidden');
    failNextBtn.classList.add('hidden');
    resumeNotice.classList.add('hidden');
    root.classList.remove('is-failed', 'is-embed', 'is-idle');
    showBigPlay(false);
    setLoading(false);
    root.dataset.state = 'idle';
    autoplayTried = false;
    hlsStarted = false;
    hlsNetworkRetries = 0;
    hlsMediaRetries = 0;
    hlsNetworkErrors = 0;
    dashNetworkErrors = 0;
    loadResume = resumePoint;
    loadSeekDone = false;
    lastFinalAt = 0;
    lastFinalPos = -1;
    if (externalReturnTimer) {
      clearTimeout(externalReturnTimer);
      externalReturnTimer = null;
    }
    resetStallClock();
    syncStallWatchdog();
  }

  // Identity-keyed: distinct sources sharing an id/URL must not leak
  // transport-fallback state into each other.
  function fallbackKeyFor(source) {
    return source && typeof source === 'object' ? source : null;
  }

  function directHostLabel(source) {
    const direct = directPlaybackUrl(source);
    if (!direct) return '';
    try {
      return new URL(direct).host || '';
    } catch {
      return '';
    }
  }

  function hideDirectConsent({ restoreFocus = true } = {}) {
    const wasOpen =
      Boolean(pendingConsent) ||
      root.dataset.state === 'consent' ||
      !consentOverlay.classList.contains('hidden');
    pendingConsent = null;
    consentOverlay.classList.add('hidden');
    root.classList.remove('is-idle');
    if (root.dataset.state === 'consent') root.dataset.state = 'idle';
    video.classList.remove('hidden');
    const target = consentReturnFocus;
    consentReturnFocus = null;
    if (
      restoreFocus &&
      wasOpen &&
      target &&
      typeof target.focus === 'function' &&
      target.isConnected !== false
    ) {
      try {
        target.focus();
      } catch {
        /* element gone */
      }
    }
  }

  function showDirectConsent(index, source, { auto = false, manual = false } = {}) {
    pendingConsent = { source, index, auto, manual };
    mode = 'video';
    root.classList.remove('is-embed', 'is-failed', 'is-playing');
    root.classList.add('is-idle');
    root.dataset.state = 'consent';
    video.classList.add('hidden');
    iframe.classList.add('hidden');
    setLoading(false);
    showBigPlay(false);
    hideEndOverlays();
    setMediaSessionState('none');
    const host = directHostLabel(source);
    const chain = manifestPlaybackUrl(source)
      ? 'if direct playback is blocked, Reelraid retries automatically with a manifest-only proxy (video segments still load straight from the provider), then asks before using the full proxy'
      : 'if direct playback is blocked, Reelraid asks before retrying through the full proxy';
    consentText.textContent = `${source.providerName || 'This source'} offers a direct link${host ? ` from ${host}` : ''}. Direct playback loads the stream straight from the provider — the provider URL becomes visible in your browser and the provider sees your IP — and saves Reelraid server bandwidth. Choose “Use full proxy” to route all media through the Reelraid server instead; ${chain}. This choice applies to all direct-capable sources in this tab and is remembered for this tab.`;
    consentOverlay.classList.remove('hidden');
    try {
      const active = document.activeElement;
      const inOverlay = Boolean(
        active &&
          (active === consentOverlay ||
            (typeof consentOverlay.contains === 'function' && consentOverlay.contains(active))),
      );
      consentReturnFocus =
        active && active !== document.body && !inOverlay ? active : root;
    } catch {
      consentReturnFocus = null;
    }
    if (!isPageHidden()) {
      try {
        consentDirectBtn.focus();
      } catch {
        /* focus unsupported */
      }
    }
  }

  function chooseDirectConsent(choice) {
    if (destroyed) return;
    const pending = pendingConsent;
    if (!pending) return;
    const resolvedPending = resolvePendingConsent(pending, sources);
    directConsent = choice === 'allow' ? 'allow' : 'deny';
    writeDirectConsent(directConsent);
    hideDirectConsent();
    if (!resolvedPending) return; // source removed while prompt open — consent stored, nothing to load
    loadSource(resolvedPending.index, {
      auto: resolvedPending.auto,
      manual: resolvedPending.manual,
      skipConsent: true,
      gesture: true,
    });
  }

  function hideProxyPrompt({ restoreFocus = true } = {}) {
    const wasOpen =
      Boolean(pendingProxyPrompt) ||
      root.dataset.state === 'proxy-prompt' ||
      !proxyPromptOverlay.classList.contains('hidden');
    pendingProxyPrompt = null;
    proxyPromptOverlay.classList.add('hidden');
    root.classList.remove('is-idle');
    if (root.dataset.state === 'proxy-prompt') root.dataset.state = 'idle';
    const target = proxyPromptReturnFocus;
    proxyPromptReturnFocus = null;
    if (
      restoreFocus &&
      wasOpen &&
      target &&
      typeof target.focus === 'function' &&
      target.isConnected !== false
    ) {
      try {
        target.focus();
      } catch {
        /* element gone */
      }
    }
  }

  function showProxyPrompt(source, index, { reason = '', attemptedTransport = '' } = {}) {
    pendingProxyPrompt = { source, index, reason, attemptedTransport };
    mode = 'video';
    root.classList.remove('is-embed', 'is-failed', 'is-playing');
    root.classList.add('is-idle');
    root.dataset.state = 'proxy-prompt';
    iframe.classList.add('hidden');
    setLoading(false);
    showBigPlay(false);
    hideEndOverlays();
    setMediaSessionState('none');
    const provider = source?.providerName || 'This source';
    const attempted = attemptedTransport === 'manifest' ? 'manifest-only proxy' : 'direct link';
    const detail = reason || 'unavailable';
    proxyPromptTitle.textContent = `Use the full proxy for ${provider}?`;
    proxyPromptText.textContent = `${provider}'s ${attempted} failed (${detail}). Reelraid can retry this source through its full proxy, which routes all video segments through the Reelraid server (using server bandwidth and hiding the provider URL from your browser).`;
    proxyPromptOverlay.classList.remove('hidden');
    try {
      const active = document.activeElement;
      const inOverlay = Boolean(
        active &&
          (active === proxyPromptOverlay ||
            (typeof proxyPromptOverlay.contains === 'function' && proxyPromptOverlay.contains(active))),
      );
      proxyPromptReturnFocus =
        active && active !== document.body && !inOverlay ? active : root;
    } catch {
      proxyPromptReturnFocus = null;
    }
    if (!isPageHidden()) {
      try {
        proxyPromptUseBtn.focus();
      } catch {
        /* focus unsupported */
      }
    }
  }

  function useFullProxy() {
    if (destroyed || !pendingProxyPrompt) return;
    const pending = pendingProxyPrompt;
    const resolved = resolvePendingConsent(pending, sources);
    hideProxyPrompt();
    if (!resolved) return;
    const key = fallbackKeyFor(resolved.source);
    if (key) proxyFallback.add(key);
    loadSource(resolved.index, { auto: false, skipConsent: true, gesture: true });
  }

  function cancelProxyPrompt() {
    if (destroyed || !pendingProxyPrompt) return;
    const pending = pendingProxyPrompt;
    const resolved = resolvePendingConsent(pending, sources);
    hideProxyPrompt();
    if (!resolved) return;
    failoverFrom(resolved.index, resolved.source, pending.reason);
  }

  function fallbackStateFor(source) {
    const key = fallbackKeyFor(source);
    return {
      consent: directConsent,
      manifestFallback: Boolean(key && manifestFallback.has(key)),
      proxyFallback: Boolean(key && proxyFallback.has(key)),
    };
  }

  function failoverFrom(index, failedSource, reason) {
    failed.add(index);
    teardownMedia({ keepResume: true });

    // Try every other untried source, starting after the current one.
    const n = sources.length;
    let nextIndex = -1;
    for (let step = 1; step < n; step++) {
      const i = (index + step) % n;
      if (!failed.has(i)) {
        nextIndex = i;
        break;
      }
    }

    if (nextIndex >= 0 && loadPrefs().autoSwitchOnFail) {
      const ns = sources[nextIndex];
      const nsKey = fallbackKeyFor(ns);
      if (nsKey) {
        proxyFallback.delete(nsKey);
        manifestFallback.delete(nsKey);
      }
      suppressedProbes.delete(ns);
      toast(`${failedSource?.providerName || 'Source'} failed (${reason || 'unavailable'}) — trying ${ns.providerName}`, 'warn', 4200);
      loadSource(nextIndex, { auto: true });
      return;
    }

    // Either every source is exhausted, or auto-switch is off and the viewer chooses.
    failNextIndex = nextIndex;
    root.classList.add('is-failed');
    root.dataset.state = 'failed';
    setLoading(false);
    showBigPlay(false);
    hideEndOverlays();
    failText.textContent =
      nextIndex >= 0
        ? `${failedSource?.providerName || 'This source'} failed (${reason || 'unavailable'}). Auto-switch is off — try the next source or pick one from Sources.`
        : 'None of the sources would play here.';
    failNextBtn.classList.toggle('hidden', nextIndex < 0);
    failNextBtn.classList.toggle('btn-primary', nextIndex >= 0);
    failNextBtn.classList.toggle('btn-ghost', nextIndex < 0);
    failRetryBtn.classList.toggle('btn-primary', nextIndex < 0);
    failRetryBtn.classList.toggle('btn-ghost', nextIndex >= 0);
    const list = [...failed].map((i) => {
      const s = sources[i];
      return h('div', { class: 'fail-row' }, h('strong', null, s?.providerName || 'Source'), ` · ${s?.label || ''}`);
    });
    failDetails.replaceChildren(...list);
    failOverlay.classList.remove('hidden');
    if (nextIndex < 0 && typeof onAllFailed === 'function') onAllFailed([...failed]);
  }

  function failCurrent(reason) {
    if (destroyed || currentIndex < 0) return;
    const failedSource = currentSource;
    // Codec rejections are transport-independent: retrying through the proxy
    // cannot make this browser decode the track, so fail over immediately.
    const codecReason = isCodecFailureReason(reason);
    const attemptedTransport = activeTransport;
    const fallbackState = fallbackStateFor(failedSource);
    const nextTransport = codecReason
      ? ''
      : fallbackTransportAfter(failedSource, attemptedTransport, fallbackState);
    if (nextTransport) {
      const key = fallbackKeyFor(failedSource);
      const provider = failedSource?.providerName || 'Source';
      const detail = reason || 'unavailable';
      // Clear the current transport before loadSource recomputes it so a
      // duplicate failCurrent from the same attempt cannot re-fire.
      activeTransport = '';
      if (nextTransport === 'manifest') {
        if (key) manifestFallback.add(key);
        toast(`${provider} direct link failed (${detail}) — retrying via manifest-only proxy`, 'warn', 3600);
        loadSource(currentIndex, { auto: true, skipConsent: true });
        return;
      }
      if (nextTransport === 'proxy') {
        // Never silently switch to the full proxy: stop and ask the viewer.
        // Do not mark the source failed or advance failover until they cancel.
        const index = currentIndex;
        teardownMedia({ keepResume: true });
        showProxyPrompt(failedSource, index, { reason: detail, attemptedTransport });
        return;
      }
    }
    failoverFrom(currentIndex, failedSource, reason);
  }

  function tryNextFailed({ gesture = false } = {}) {
    if (destroyed || failNextIndex < 0 || failNextIndex >= sources.length) return;
    const index = failNextIndex;
    failNextIndex = -1;
    const key = fallbackKeyFor(sources[index]);
    if (key) {
      proxyFallback.delete(key);
      manifestFallback.delete(key);
    }
    failOverlay.classList.add('hidden');
    root.classList.remove('is-failed');
    loadSource(index, { auto: true, gesture });
  }

  function applyResumeIfNeeded() {
    if (loadSeekDone) return;
    const d = Number(video.duration);
    const target = loadResume;
    if (!Number.isFinite(d) || d <= 0) return; // wait for a real duration; don't latch (L27)
    if (target <= 5) { loadSeekDone = true; return; } // nothing to resume
    // Provisional durations can make the target look out of range; re-evaluate
    // on later durationchange instead of latching the seek away forever.
    if (target >= d - 8) return;
    try {
      video.currentTime = target;
    } catch {
      return; // seeking not possible yet — retry on next metadata/duration event
    }
    if (Math.abs(Number(video.currentTime) - target) >= 2) return; // seek didn't take
    loadSeekDone = true;
    resumeText.textContent = `Resumed from ${fmtTime(target)}`;
    resumeNotice.classList.remove('hidden');
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => resumeNotice.classList.add('hidden'), 7000);
  }

  function startHlsLoad() {
    if (!hls || destroyed || hlsStarted) return;
    try {
      hls.startLoad();
      hlsStarted = true;
    } catch {
      /* instance gone */
    }
  }

  function stopHlsLoad() {
    if (!hls) return;
    try {
      hls.stopLoad();
    } catch {
      /* already stopped */
    }
    hlsStarted = false;
  }

  // Retries a fatal HLS error once per budget category (budgets refill on a
  // loaded fragment / actual playing event). Returns false when exhausted.
  function recoverHlsError(type) {
    if (!hls || destroyed) return false;
    if (type === 'network' && hlsNetworkRetries < 1) {
      hlsNetworkRetries += 1;
      try {
        hls.startLoad();
        hlsStarted = true;
      } catch {
        return false;
      }
      return true;
    }
    if (type === 'media' && hlsMediaRetries < 1) {
      hlsMediaRetries += 1;
      try {
        hls.recoverMediaError();
      } catch {
        return false;
      }
      return true;
    }
    return false;
  }

  function handlePlaybackRejection(err, attemptAt, attemptSource) {
    if (destroyed || mediaAttempt !== attemptAt || currentSource !== attemptSource) return;
    if (err?.name === 'NotAllowedError') {
      // Autoplay was blocked: make sure a play-event-triggered HLS load stops
      // before the viewer explicitly presses the big-play button.
      if (hls) stopHlsLoad();
      showBigPlay(true);
      updatePlayButton();
    } else if (err?.name === 'NotSupportedError') {
      failCurrent('format not supported');
    }
    // AbortError means a newer load()/pause() superseded this attempt — ignore it.
  }

  // Shared guarded video.play() path: ignores stale attempts after a source
  // reload, surfaces autoplay blocks as the big-play gate and fails codec
  // rejections immediately. HLS loading is driven by the actual `play` event.
  function attemptPlayback() {
    if (destroyed) return;
    const attemptAt = mediaAttempt;
    const attemptSource = currentSource;
    let attempt;
    try {
      attempt = video.play();
    } catch (err) {
      handlePlaybackRejection(err, attemptAt, attemptSource);
      syncStallWatchdog();
      return;
    }
    if (attempt && typeof attempt.catch === 'function') {
      attempt.catch((err) => handlePlaybackRejection(err, attemptAt, attemptSource));
    }
    syncStallWatchdog();
  }

  function tryAutoplay() {
    if (autoplayTried || destroyed) return;
    // A tab opened in the background should not start playing audio/video or
    // downloading HLS until the viewer actually returns to it.
    if (
      isPageHidden() &&
      loadPrefs().pauseWhenHidden !== false &&
      mode === 'video' &&
      currentSource?.mode !== 'embed'
    ) {
      return;
    }
    const gesture = gestureAutoplay;
    gestureAutoplay = false;
    autoplayTried = true;
    // Data-saver / slow-connection viewers get the big-play button instead of
    // an immediate stream download they may not have asked for yet — unless
    // they just picked a source themselves.
    if (!gesture && baseSaver().skipAutoplay) {
      showBigPlay(true);
      updatePlayButton();
      syncStallWatchdog();
      return;
    }
    attemptPlayback();
  }

  // Selecting/retrying a source is a viewer gesture: start playback right away
  // instead of waiting for a second Play click or a computed canplay/autoplay tick.
  function startGestureAutoplay() {
    if (!gestureAutoplay || destroyed) return;
    if (!video.getAttribute('src')) return;
    gestureAutoplay = false;
    autoplayTried = true;
    attemptPlayback();
  }

  /* --------------------------- subtitles & quality --------------------------- */

  function normalizeSubtitleLang(value) {
    return String(value ?? '').trim().toLowerCase();
  }

  function subtitleLangMatches(trackLang, wanted) {
    const lang = normalizeSubtitleLang(trackLang);
    const want = normalizeSubtitleLang(wanted);
    if (!lang || !want) return false;
    return lang === want || lang.split('-')[0] === want.split('-')[0];
  }

  function subtitleLabelFor(track, index) {
    const name = String(track?.name || track?.label || '').trim();
    const rawLang = String(track?.lang || track?.language || '').trim();
    const langLabel = rawLang ? languageLabel(rawLang) : '';
    if (name) {
      const lower = name.toLowerCase();
      if (rawLang && lower !== langLabel.toLowerCase() && !lower.includes(normalizeSubtitleLang(rawLang))) {
        return `${name} (${rawLang})`;
      }
      return name;
    }
    return langLabel || `Track ${index + 1}`;
  }

  function hlsSubtitleTracks() {
    return hls && Array.isArray(hls.subtitleTracks) ? hls.subtitleTracks : [];
  }

  function nativeSubtitleTracks() {
    const list = video.textTracks;
    if (!list || typeof list.length !== 'number') return [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const track = list[i];
      if (!track) continue;
      if (track.kind && track.kind !== 'subtitles' && track.kind !== 'captions') continue;
      out.push(track);
    }
    return out;
  }

  // External sidecar subtitles (signed WebVTT from Stremio enrichment) are merged
  // after manifest/native tracks. They carry a `src` property the native/HLS
  // track shapes do not, which is how selection tells them apart.
  function mergedSubtitleTracks() {
    const base = hls ? hlsSubtitleTracks() : nativeSubtitleTracks();
    const external = externalSubtitleTracks(currentSource).map((sub, i) => ({
      kind: 'subtitles',
      label: sub.label || '',
      lang: sub.lang || '',
      src: sub.url,
      externalIndex: i,
    }));
    // Drop an external entry that duplicates a manifest track (same lang+label).
    const seen = new Set(base.map((t) => `${normalizeSubtitleLang(t.lang ?? t.language ?? '')}|${String(t.label ?? t.name ?? '').toLowerCase()}`));
    return [...base, ...external.filter((t) => !seen.has(`${normalizeSubtitleLang(t.lang)}|${t.label.toLowerCase()}`))];
  }

  function currentSubtitleTracks() {
    return mergedSubtitleTracks();
  }

  function activeSubtitleIndex() {
    const tracks = currentSubtitleTracks();
    if (!tracks.length) return -1;
    const baseCount = (hls ? hlsSubtitleTracks() : nativeSubtitleTracks()).length;
    if (hls) {
      const index = Number(hls.subtitleTrack);
      if (hls.subtitleDisplay !== false && Number.isInteger(index) && index >= 0 && index < baseCount) return index;
      // fall through: an external track may be the showing one
    }
    return tracks.findIndex((track) => track.mode === 'showing');
  }

  function desiredSubtitleChoice() {
    if (manualSubtitleChoice) return manualSubtitleChoice;
    const wanted = normalizeSubtitleLang(loadPrefs().subtitleLanguage);
    if (wanted === 'off') return { mode: 'off' };
    if (!wanted || wanted === 'any') return { mode: 'auto' };
    return { mode: 'pref', lang: wanted };
  }

  function findSubtitleTrackIndex(tracks, choice) {
    if (!choice || !Array.isArray(tracks) || !tracks.length) return -1;
    const langOf = (track) => track?.lang ?? track?.language ?? '';
    if (choice.mode === 'track') {
      if (choice.lang) {
        const exact = tracks.findIndex((t) => normalizeSubtitleLang(langOf(t)) === normalizeSubtitleLang(choice.lang));
        if (exact >= 0) return exact;
        const loose = tracks.findIndex((t) => subtitleLangMatches(langOf(t), choice.lang));
        if (loose >= 0) return loose;
        return -1;
      }
      if (choice.label) {
        const byLabel = tracks.findIndex((t, i) => subtitleLabelFor(t, i) === choice.label);
        if (byLabel >= 0) return byLabel;
        // Label was present but unmatched: the raw index points at a different
        // track on this source — do not fall through to it (L26).
        return -1;
      }
      if (Number.isInteger(choice.index) && choice.index >= 0 && choice.index < tracks.length) return choice.index;
      return -1;
    }
    if (choice.lang) {
      const wanted = normalizeSubtitleLang(choice.lang);
      const exact = tracks.findIndex((t) => normalizeSubtitleLang(langOf(t)) === wanted);
      if (exact >= 0) return exact;
      return tracks.findIndex((t) => subtitleLangMatches(langOf(t), wanted));
    }
    return -1;
  }

  function applyHlsSubtitleState(instance = hls) {
    if (!instance) return;
    const choice = desiredSubtitleChoice();
    if (choice.mode === 'off') {
      instance.subtitleDisplay = false;
      instance.subtitleTrack = -1;
      updateSubtitleUi();
      return;
    }
    if (choice.mode === 'auto') {
      // Keep whatever the manifest marks as default.
      updateSubtitleUi();
      return;
    }
    const tracks = Array.isArray(instance.subtitleTracks) ? instance.subtitleTracks : [];
    const index = findSubtitleTrackIndex(tracks, choice);
    if (index >= 0) {
      instance.subtitleDisplay = true;
      instance.subtitleTrack = index;
    }
    updateSubtitleUi();
  }

  const externalTrackEls = new Map(); // externalIndex -> <track> element (this player)

  function disableExternalSubtitles() {
    for (const [index, el] of externalTrackEls) {
      try {
        el.remove();
      } catch {
        /* element gone */
      }
      externalTrackEls.delete(index);
    }
    // Any lingering textTracks without an element (defensive) get disabled.
    try {
      const list = video.textTracks;
      if (list) {
        for (let i = 0; i < list.length; i++) {
          const track = list[i];
          if (track && !track._reelraidNative) {
            try { track.mode = 'disabled'; } catch { /* ignore */ }
          }
        }
      }
    } catch {
      /* textTracks unavailable */
    }
  }

  /**
   * Attaches one external WebVTT sidecar as a native <track> and shows it.
   * Only crossOrigin='' (same-origin signed proxy URL) tracks are added, so
   * CORS-tainted text tracks can never break native playback.
   */
  function showExternalSubtitle(externalIndex) {
    const subs = externalSubtitleTracks(currentSource);
    const sub = subs[externalIndex];
    if (!sub) return false;
    let el = externalTrackEls.get(externalIndex);
    if (!el) {
      el = document.createElement('track');
      el.kind = 'subtitles';
      el.src = sub.url;
      el.label = sub.label || sub.lang || `Track ${externalIndex + 1}`;
      if (sub.lang) el.srclang = sub.lang;
      try { el.crossOrigin = ''; } catch { /* ignore */ }
      el.default = false;
      video.appendChild(el);
      externalTrackEls.set(externalIndex, el);
    }
    const target = el.track;
    if (!target) return false;
    try { target._reelraidNative = false; } catch { /* ignore */ }
    // Show only this external track; hls.js tracks stay owned by hls.js.
    const list = video.textTracks;
    if (list) {
      for (let i = 0; i < list.length; i++) {
        const track = list[i];
        if (!track) continue;
        if (track.kind && track.kind !== 'subtitles' && track.kind !== 'captions') continue;
        try { track.mode = track === target ? 'showing' : 'disabled'; } catch { /* ignore */ }
      }
    }
    return target.mode === 'showing' || target.mode === 'hidden';
  }

  function applyNativeSubtitleTrack(target) {
    if (target && typeof target === 'object' && 'src' in target && typeof target.externalIndex === 'number') {
      showExternalSubtitle(target.externalIndex);
      return;
    }
    const list = video.textTracks;
    if (!list || typeof list.length !== 'number') return;
    for (let i = 0; i < list.length; i++) {
      const track = list[i];
      if (!track) continue;
      if (track.kind && track.kind !== 'subtitles' && track.kind !== 'captions') continue;
      try {
        track.mode = track === target ? 'showing' : 'disabled';
      } catch {
        /* track mode not settable yet */
      }
    }
  }

  /** Attaches the preferred external sidecar when it wins over manifest tracks. */
  function attachPreferredExternalSubtitle() {
    const choice = desiredSubtitleChoice();
    if (choice.mode === 'off') {
      disableExternalSubtitles();
      return;
    }
    if (choice.mode === 'auto') return; // manifest default (or none) stands
    const tracks = mergedSubtitleTracks();
    const index = findSubtitleTrackIndex(tracks, choice);
    if (index < 0) return;
    const track = tracks[index];
    if (track && typeof track.externalIndex === 'number') {
      if (hls) {
        try {
          hls.subtitleDisplay = false;
          hls.subtitleTrack = -1;
        } catch {
          /* ignore */
        }
      }
      showExternalSubtitle(track.externalIndex);
    }
  }

  function applyNativeSubtitleState() {
    if (hls) return; // hls.js owns its subtitle tracks; externals merge in selectSubtitleTrack
    const tracks = mergedSubtitleTracks();
    if (!tracks.length) {
      updateSubtitleUi();
      return;
    }
    const choice = desiredSubtitleChoice();
    if (choice.mode === 'off') {
      disableExternalSubtitles();
      for (const track of nativeSubtitleTracks()) {
        try {
          track.mode = 'disabled';
        } catch {
          /* ignore */
        }
      }
      updateSubtitleUi();
      return;
    }
    if (choice.mode === 'auto') {
      updateSubtitleUi();
      return;
    }
    const index = findSubtitleTrackIndex(tracks, choice);
    if (index >= 0) applyNativeSubtitleTrack(tracks[index]);
    updateSubtitleUi();
  }

  function selectSubtitleOff() {
    manualSubtitleChoice = { mode: 'off' };
    disableExternalSubtitles();
    if (hls) {
      try {
        hls.subtitleDisplay = false;
        hls.subtitleTrack = -1;
      } catch {
        /* ignore */
      }
    } else {
      for (const track of nativeSubtitleTracks()) {
        try {
          track.mode = 'disabled';
        } catch {
          /* ignore */
        }
      }
    }
    updateSubtitleUi();
  }

  function selectSubtitleTrack(trackIndex) {
    const tracks = currentSubtitleTracks();
    const track = tracks[trackIndex];
    if (!track) return;
    const lang = normalizeSubtitleLang(track.lang ?? track.language ?? '');
    const label = subtitleLabelFor(track, trackIndex);
    manualSubtitleChoice = { mode: 'track', lang, label, index: trackIndex };
    const isExternal = typeof track.externalIndex === 'number' && 'src' in track;
    if (isExternal) {
      // External sidecars always go through a native <track>, even under hls.js
      // (hls.js only owns manifest subtitle tracks).
      if (hls) {
        try {
          hls.subtitleDisplay = false;
          hls.subtitleTrack = -1;
        } catch {
          /* ignore */
        }
      }
      showExternalSubtitle(track.externalIndex);
    } else if (hls) {
      disableExternalSubtitles();
      try {
        hls.subtitleDisplay = true;
        hls.subtitleTrack = trackIndex;
      } catch {
        /* ignore */
      }
    } else {
      disableExternalSubtitles();
      applyNativeSubtitleTrack(track);
    }
    updateSubtitleUi();
  }

  function updateSubtitleUi() {
    const tracks = currentSubtitleTracks();
    const active = activeSubtitleIndex();
    const activeTrack = active >= 0 ? tracks[active] : null;
    const status = activeTrack ? subtitleLabelFor(activeTrack, active) : 'Off';
    btnSubs.title = `Subtitles: ${status}`;
    btnSubs.setAttribute('aria-label', `Subtitles: ${status}`);
    btnSubs.classList.toggle('is-active', Boolean(activeTrack));
    if (openMenuName === 'subtitles') withMenuFocusPreserved(subtitleMenu, renderSubtitleMenu);
  }

  function normalizeSourceQuality(value) {
    const q = String(value ?? '').trim().toLowerCase();
    return q || 'auto';
  }

  function sourceQualityLabel(source) {
    const q = normalizeSourceQuality(source?.quality);
    if (q !== 'auto') return String(source.quality).trim() || q;
    return String(source?.label || source?.providerName || 'Auto').trim() || 'Auto';
  }

  function hlsQualityAvailable() {
    return Boolean(hls && Array.isArray(hls.levels) && hls.levels.length > 0);
  }

  function hlsLevelLabel(level, index) {
    const height = Number(level?.height);
    if (Number.isFinite(height) && height > 0) return `${height}p`;
    const bitrate = Number(level?.bitrate);
    if (Number.isFinite(bitrate) && bitrate > 0) return `${Math.round(bitrate / 1000)} kbps`;
    return `Level ${index + 1}`;
  }

  function hlsLevelsForMenu() {
    if (!hls || !Array.isArray(hls.levels)) return [];
    return hls.levels
      .map((level, index) => ({ level, index }))
      .sort(
        (a, b) =>
          (Number(b.level?.height) || 0) - (Number(a.level?.height) || 0) ||
          (Number(b.level?.bitrate) || 0) - (Number(a.level?.bitrate) || 0) ||
          a.index - b.index,
      );
  }

  function hlsAutoLevelHeight() {
    if (!hls) return 0;
    const current = Number(hls.currentLevel);
    const loadLevel = Number(hls.loadLevel);
    const activeIndex = current >= 0 ? current : loadLevel;
    const level = Array.isArray(hls.levels) && activeIndex >= 0 ? hls.levels[activeIndex] : null;
    const height = Number(level?.height);
    return Number.isFinite(height) && height > 0 ? height : 0;
  }

  function qualityButtonStatus() {
    if (hlsQualityAvailable()) {
      if (hls.autoLevelEnabled) {
        const height = hlsAutoLevelHeight();
        return `Auto${height ? ` (${height}p)` : ''}`;
      }
      const manual = Number(hls.manualLevel);
      const level = manual >= 0 ? hls.levels[manual] : null;
      return level ? hlsLevelLabel(level, manual) : 'Auto';
    }
    if (currentSource?.mode === 'direct') return sourceQualityLabel(currentSource);
    return 'Auto';
  }

  function updateQualityUi() {
    const status = qualityButtonStatus();
    btnQuality.title = `Quality: ${status}`;
    btnQuality.setAttribute('aria-label', `Quality: ${status}`);
    const manualActive = hlsQualityAvailable() && !hls.autoLevelEnabled;
    btnQuality.classList.toggle('is-active', manualActive);
    if (openMenuName === 'quality') withMenuFocusPreserved(qualityMenu, renderQualityMenu);
  }

  function sourceQualityOptions() {
    const direct = sources.filter((s) => s && s.mode === 'direct' && s.url);
    const groups = new Map();
    const other = new Map();
    const resolution = (q) => {
      const match = /^(\d{3,4})p$/.exec(q);
      return match ? Number(match[1]) : 0;
    };
    for (const src of direct) {
      const raw = String(src.quality ?? '').trim();
      const q = normalizeSourceQuality(raw);
      if (q !== 'auto') {
        if (!groups.has(q)) groups.set(q, { quality: q, label: raw || q, sources: [] });
        groups.get(q).sources.push(src);
      } else {
        const label = sourceQualityLabel(src);
        const key = label.toLowerCase();
        if (!other.has(key)) other.set(key, { label, source: src });
      }
    }
    const options = [...groups.values()]
      .sort((a, b) => resolution(b.quality) - resolution(a.quality) || a.quality.localeCompare(b.quality))
      .map((group) => ({
        label: group.label,
        active:
          currentSource?.mode === 'direct' &&
          normalizeSourceQuality(currentSource?.quality) === group.quality,
        onSelect: () => selectSourceForQuality(group.quality),
      }));
    let otherCount = 0;
    for (const entry of other.values()) {
      if (otherCount >= 12) break; // bound very long unlabeled stream lists; Sources still lists all
      otherCount += 1;
      options.push({
        label: entry.label,
        active: currentSource?.id === entry.source.id,
        onSelect: () => {
          const index = sources.indexOf(entry.source);
          if (index >= 0 && index !== currentIndex) selectSource(index, { gesture: true });
        },
      });
    }
    return options;
  }

  function selectSourceForQuality(quality) {
    const matches = [];
    for (let i = 0; i < sources.length; i++) {
      const src = sources[i];
      if (src && src.mode === 'direct' && src.url && normalizeSourceQuality(src.quality) === quality) matches.push(i);
    }
    if (!matches.length) return;
    if (currentIndex >= 0 && matches.includes(currentIndex)) return;
    const current = currentSource;
    let pick = -1;
    if (current) {
      pick = matches.find((i) => sources[i].providerId === current.providerId && sources[i].language === current.language) ?? -1;
      if (pick < 0) pick = matches.find((i) => sources[i].providerId === current.providerId) ?? -1;
      if (pick < 0 && current.language) pick = matches.find((i) => sources[i].language === current.language) ?? -1;
    }
    if (pick < 0) pick = matches[0];
    selectSource(pick, { gesture: true });
  }

  function selectHlsLevel(index) {
    if (!hls || !Array.isArray(hls.levels)) return;
    try {
      hls.currentLevel = index >= 0 && index < hls.levels.length ? index : -1;
    } catch {
      /* stream controller not ready */
    }
    updateQualityUi();
  }

  function menuItem({ label, active = false, onSelect, disabled = false, meta = '' }) {
    const main = h('span', { class: 'pc-menu-main' }, h('span', { class: 'pc-menu-text' }, label));
    if (meta) main.appendChild(h('span', { class: 'pc-menu-meta' }, meta));
    return h(
      'button',
      {
        class: `pc-menu-item ${active ? 'is-active' : ''}`,
        type: 'button',
        role: 'menuitemradio',
        'aria-checked': active ? 'true' : 'false',
        disabled,
        onclick: () => {
          if (disabled) return;
          onSelect();
          closeMenus();
        },
      },
      main,
      h('span', { class: 'pc-menu-check' }, active ? icon('check', 14) : null),
    );
  }

  // Live UI updates (LEVEL_SWITCHED etc.) rebuild an open menu; preserve the
  // focused item index so keyboard focus/clicks aren't destroyed by the rebuild.
  function withMenuFocusPreserved(menuEl, renderFn) {
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const before = menuEl && active && menuEl.contains?.(active)
      ? [...menuEl.querySelectorAll('button')].indexOf(active)
      : -1;
    renderFn();
    if (before >= 0 && menuEl) {
      const after = [...menuEl.querySelectorAll('button')];
      (after[before] || after[0])?.focus?.();
    }
  }

  function renderSubtitleMenu() {
    const tracks = currentSubtitleTracks();
    const active = activeSubtitleIndex();
    const items = [
      h('div', { class: 'pc-menu-label' }, 'Subtitles'),
      menuItem({ label: 'Off', active: active < 0, onSelect: selectSubtitleOff }),
    ];
    tracks.forEach((track, i) => {
      items.push(
        menuItem({
          label: subtitleLabelFor(track, i),
          active: active === i,
          onSelect: () => selectSubtitleTrack(i),
        }),
      );
    });
    if (!tracks.length) items.push(h('div', { class: 'pc-menu-note' }, 'No subtitle tracks in this stream'));
    subtitleMenu.replaceChildren(...items);
  }

  function renderQualityMenu() {
    const items = [h('div', { class: 'pc-menu-label' }, 'Quality')];
    if (hlsQualityAvailable()) {
      const autoHeight = hlsAutoLevelHeight();
      items.push(
        menuItem({
          label: `Auto${autoHeight ? ` (${autoHeight}p)` : ''}`,
          active: Boolean(hls.autoLevelEnabled),
          onSelect: () => selectHlsLevel(-1),
        }),
      );
      for (const { level, index } of hlsLevelsForMenu()) {
        const bitrate = Number(level?.bitrate);
        const meta = Number.isFinite(bitrate) && bitrate > 0 ? `${(bitrate / 1e6).toFixed(1)} Mbps` : '';
        items.push(
          menuItem({
            label: hlsLevelLabel(level, index),
            meta,
            active: !hls.autoLevelEnabled && Number(hls.manualLevel) === index,
            onSelect: () => selectHlsLevel(index),
          }),
        );
      }
      qualityMenu.replaceChildren(...items);
      return;
    }
    const options = sourceQualityOptions();
    if (!options.length) {
      items.push(h('div', { class: 'pc-menu-note' }, 'No alternative qualities available'));
    } else {
      for (const option of options) {
        items.push(menuItem({ label: option.label, active: option.active, onSelect: option.onSelect }));
      }
    }
    qualityMenu.replaceChildren(...items);
  }

  function closeMenus({ quiet = false } = {}) {
    const hadOpen = Boolean(openMenuName);
    openMenuName = null;
    subtitleMenu.classList.add('hidden');
    qualityMenu.classList.add('hidden');
    btnSubs.setAttribute('aria-expanded', 'false');
    btnQuality.setAttribute('aria-expanded', 'false');
    if (hadOpen && !quiet) showControls();
  }

  function toggleMenu(name) {
    if (openMenuName === name) {
      closeMenus();
      return;
    }
    closeMenus({ quiet: true });
    openMenuName = name;
    if (name === 'subtitles') {
      renderSubtitleMenu();
      subtitleMenu.classList.remove('hidden');
      btnSubs.setAttribute('aria-expanded', 'true');
    } else {
      renderQualityMenu();
      qualityMenu.classList.remove('hidden');
      btnQuality.setAttribute('aria-expanded', 'true');
    }
    root.classList.remove('is-idle');
    clearTimeout(idleTimer);
    idleTimer = null;
  }

  function loadSource(index, { auto = false, manual = false, skipConsent = false, preserveFallback = false, gesture = false } = {}) {
    if (destroyed || index < 0 || index >= sources.length) return;
    // Embed-to-embed switches navigate the iframe straight to the next URL (no intermediate about:blank).
    teardownMedia({ blankEmbed: sources[index]?.mode !== 'embed' });
    gestureAutoplay = Boolean(gesture);
    currentIndex = index;
    currentSource = sources[index];
    failed.delete(index);
    if (typeof onSourceChange === 'function') {
      onSourceChange(index, currentSource, { auto, manual });
    }
    root.classList.remove('is-idle');
    closeMenus({ quiet: true });
    updateSubtitleUi();
    updateQualityUi();

    // Codec gate: a source this browser cannot decode is rejected before any
    // network fetch or consent prompt (no wasted startup data, no proxy retry).
    if (currentSource.mode === 'direct' && !sourceCodecsSupported(currentSource)) {
      failCurrent('codec not supported by this browser');
      return;
    }

    // Direct links are never fetched before the viewer explicitly approves them.
    if (!skipConsent && needsDirectConsent(currentSource, directConsent)) {
      gestureAutoplay = false;
      showDirectConsent(index, currentSource, { auto, manual });
      return;
    }

    if (currentSource.mode === 'embed') {
      gestureAutoplay = false;
      mode = 'embed';
      setMediaSessionState('none');
      video.classList.add('hidden');
      iframe.classList.remove('hidden');
      embedTools.classList.remove('hidden');
      root.classList.add('is-embed');
      root.dataset.state = 'embed';
      bannerDismissedFor = null;
      suppressedProbes.delete(currentSource);
      setLoading(true, 'Loading embed…');
      iframe.addEventListener(
        'load',
        () => {
          if (mode === 'embed' && currentIndex === index) setLoading(false);
        },
        { once: true },
      );
      if (!isSafeMediaUrl(currentSource.url)) { failCurrent('unsafe source URL'); return; }
      iframe.src = currentSource.url;
      applyProbeUi(currentSource);
      return;
    }

    mode = 'video';
    root.dataset.state = 'loading';
    const state = fallbackStateFor(currentSource);
    const playbackUrl = sourcePlaybackUrl(currentSource, state);
    const transport = sourceTransport(currentSource, state);
    activeTransport = transport;
    let loadingText = auto ? `Trying ${currentSource.providerName}…` : 'Loading stream…';
    if (state.proxyFallback && transport === 'proxy') {
      loadingText = state.manifestFallback
        ? 'Manifest-only proxy failed — using the full proxy…'
        : 'Direct link failed — using the full proxy…';
    } else if (state.manifestFallback && transport === 'manifest') {
      loadingText = 'Direct link failed — retrying via manifest-only proxy…';
    }
    setLoading(true, loadingText);
    video.classList.remove('hidden');
    iframe.classList.add('hidden');

    if (currentSource.kind === 'hls') {
      const nativeHls = video.canPlayType('application/vnd.apple.mpegurl') !== '';
      const startHls = (Hls) => {
        if (!Hls || !Hls.isSupported()) return false;
        if (!isSafeMediaUrl(playbackUrl)) { failCurrent('unsafe source URL'); return true; }
        const saver = baseSaver();
        let instance;
        try {
          instance = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          // Only fetch the manifest up front; segments start when playback is
          // allowed (saver big-play gate / visible tab / explicit play), so a
          // deferred player never buffers video in the background.
          autoStartLoad: false,
          // Saver mode buffers less far ahead, so pause/quit/seek wastes less data.
          backBufferLength: saver.capHeight ? 10 : 20,
          maxBufferLength: saver.capHeight ? 15 : 30,
          // A saver cap sets autoLevelCapping explicitly; leaving
          // capLevelToPlayerSize on would let resizes overwrite that cap.
          capLevelToPlayerSize: !saver.capHeight,
            startLevel: -1,
          });
        } catch {
          // Corrupt/unsupported vendor global: return false so callers fall
          // back to native HLS or fail over instead of sticking on loading.
          return false;
        }
        hls = instance;
        hlsStarted = false;
        instance.on(Hls.Events.MANIFEST_PARSED, () => {
          if (hls !== instance || destroyed) return;
          noteStallProgress();
          applySaverCap(instance);
          applyHlsSubtitleState(instance);
          attachPreferredExternalSubtitle();
          updateQualityUi();
          setLoading(false);
          // Hidden tab: stay unloaded/deferred until visibility returns (and
          // tryAutoplay still re-checks the saver gate on visible).
          if (
            isPageHidden() &&
            loadPrefs().pauseWhenHidden !== false &&
            currentSource?.mode !== 'embed'
          ) {
            updatePlayButton();
            syncStallWatchdog();
            return;
          }
          tryAutoplay();
        });
        instance.on(Hls.Events.LEVEL_SWITCHED, () => {
          if (hls !== instance || destroyed) return;
          updateQualityUi();
        });
        instance.on(Hls.Events.LEVELS_UPDATED, () => {
          if (hls !== instance || destroyed) return;
          updateQualityUi();
        });
        instance.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => {
          if (hls !== instance || destroyed) return;
          updateSubtitleUi();
        });
        instance.on(Hls.Events.SUBTITLE_TRACK_SWITCH, () => {
          if (hls !== instance || destroyed) return;
          updateSubtitleUi();
        });
        instance.on(Hls.Events.FRAG_LOADED, () => {
          if (hls !== instance || destroyed) return;
          if (refillRecoveryBudgets()) {
            hlsNetworkErrors = 0;
            hlsNetworkRetries = 0;
          }
          noteStallProgress();
        });
        instance.on(Hls.Events.ERROR, (_evt, data) => {
          if (hls !== instance || destroyed || !data) return;
          const errorType =
            data.type === Hls.ErrorTypes.NETWORK_ERROR
              ? 'network'
              : data.type === Hls.ErrorTypes.MEDIA_ERROR
                ? 'media'
                : 'other';
          // Hidden tabs: never count/fail over (M2) — stall clock + counters reset on return.
          // Fatal errors are remembered and recovered/failed on visibility return.
          if (isPageHidden()) {
            resetStallClock();
            if (data.fatal && !pendingHlsError) {
              pendingHlsError = { type: errorType, details: data.details || 'HLS error' };
            }
            return;
          }
          if (!data.fatal) {
            // Non-fatal network errors can repeat forever while hls.js retries; cut over to the
            // next source once the burst outlasts a couple of retry cycles without a loaded fragment.
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
              hlsNetworkErrors += 1;
              if (hlsNetworkErrors >= HLS_NETWORK_ERROR_LIMIT) {
                failCurrent(data.details || 'HLS network errors');
              }
            }
            return;
          }
          if (recoverHlsError(errorType)) return;
          failCurrent(data.details || 'HLS error');
        });
        try {
          instance.attachMedia(video);
          instance.loadSource(playbackUrl);
        } catch {
          try { instance.destroy(); } catch { /* ignore */ }
          if (hls === instance) hls = null;
          return false;
        }
        return true;
      };
      if (window.Hls && startHls(window.Hls)) {
        // hls.js already loaded this tab: attachMedia set the video src synchronously.
        startGestureAutoplay();
      } else if (nativeHls) {
        if (!isSafeMediaUrl(playbackUrl)) { failCurrent('unsafe source URL'); return; }
        video.src = playbackUrl;
        startGestureAutoplay();
      } else {
        // Lazy path: hls.js (625 KB) downloads only when an HLS source needs it,
        // never on browse pages and never for MP4/native-HLS playback.
        const attemptAt = mediaAttempt;
        const attemptSource = currentSource;
        loadHlsLibrary().then((Hls) => {
          if (destroyed || mediaAttempt !== attemptAt || currentSource !== attemptSource) return;
          if (!startHls(Hls)) failCurrent('HLS is not supported in this browser');
          else startGestureAutoplay();
        });
      }
    } else if (currentSource.kind === 'dash') {
      const startDash = (DashJs) => {
        if (!DashJs?.MediaPlayer?.create) return false;
        if (!isSafeMediaUrl(playbackUrl)) { failCurrent('unsafe source URL'); return true; }
        const saver = baseSaver();
        let instance;
        try {
          instance = DashJs.MediaPlayer().create();
        } catch {
          return false;
        }
        dash = instance;
        instance.updateSettings({
          streaming: {
            buffer: {
              bufferTimeAtTopQuality: saver.capHeight ? 15 : 30,
              bufferTimeAtTopQualityLongForm: saver.capHeight ? 15 : 30,
            },
            // dash.js clears its schedule timer whenever the video is paused
            // and restarts it on PLAYBACK_STARTED when play resumes (false makes
            // paused state stop fetching). This covers manual pause, hidden-tab
            // pause and the saver big-play gate without a separate gate.
            scheduling: { scheduleWhilePaused: false },
          },
        });
        instance.on(DashJs.MediaPlayer.events.STREAM_ACTIVATED, () => {
          if (dash !== instance || destroyed) return;
          noteStallProgress();
          applyDashSaverCap(instance);
          setLoading(false);
          if (
            isPageHidden() &&
            loadPrefs().pauseWhenHidden !== false &&
            currentSource?.mode !== 'embed'
          ) {
            updatePlayButton();
            syncStallWatchdog();
            return;
          }
          tryAutoplay();
        });
        instance.on(DashJs.MediaPlayer.events.FRAGMENT_LOADING_COMPLETED, () => {
          if (dash !== instance || destroyed) return;
          if (refillRecoveryBudgets()) dashNetworkErrors = 0;
          noteStallProgress();
        });
        // dash.js 5.x emits { error: DashJSError { code, message, data } }.
        // Manifest/capability/fragment/download failures fail fast (failover
        // instead of retry loops); other errors count toward the cutoff. A
        // fatal error reported while hidden is remembered and applied on
        // return instead of being dropped or waiting for the stall watchdog.
        instance.on(DashJs.MediaPlayer.events.ERROR, (data) => {
          if (dash !== instance || destroyed || !data) return;
          const info = classifyDashError(data);
          if (isPageHidden()) {
            resetStallClock();
            if (info.fail && !pendingDashError) pendingDashError = info.reason;
            return;
          }
          if (info.fail) {
            failCurrent(info.reason);
            return;
          }
          dashNetworkErrors += 1;
          if (dashNetworkErrors >= 3) failCurrent(info.reason || 'DASH network errors');
        });
        try {
          instance.initialize(video, playbackUrl, false);
        } catch {
          try { instance.destroy(); } catch { /* ignore */ }
          if (dash === instance) dash = null;
          return false;
        }
        applyDashSaverCap(instance);
        return true;
      };
      if (window.dashjs && startDash(window.dashjs)) {
        // dash.js attaches MediaSource asynchronously; startGestureAutoplay()
        // leaves the gesture pending for STREAM_ACTIVATED → tryAutoplay().
        startGestureAutoplay();
      } else {
        // Lazy path: dash.js (~800 KB) downloads only when a DASH source needs
        // it, never on browse pages and never for HLS/progressive playback.
        const attemptAt = mediaAttempt;
        const attemptSource = currentSource;
        loadDashLibrary().then((DashJs) => {
          if (destroyed || mediaAttempt !== attemptAt || currentSource !== attemptSource) return;
          if (!startDash(DashJs)) failCurrent('DASH is not supported in this browser');
          else startGestureAutoplay();
        });
      }
    } else {
      if (!isSafeMediaUrl(playbackUrl)) { failCurrent('unsafe source URL'); return; }
      video.src = playbackUrl;
      startGestureAutoplay();
    }
  }

  function selectSource(index, { gesture = false } = {}) {
    if (destroyed || index < 0 || index >= sources.length) return;
    failed.delete(index);
    const key = fallbackKeyFor(sources[index]);
    if (key) {
      proxyFallback.delete(key);
      manifestFallback.delete(key);
    }
    loadSource(index, { manual: true, gesture });
  }

  function retryAll({ gesture = false } = {}) {
    if (destroyed) return;
    const target = currentIndex >= 0 && currentIndex < sources.length ? currentIndex : preferredStart;
    failed.clear();
    proxyFallback.clear();
    manifestFallback.clear();
    lastSentAt = 0;
    failOverlay.classList.add('hidden');
    root.classList.remove('is-failed');
    // Retry while consent is pending: never load with skipConsent and no
    // stored choice (that silently picked full-proxy or an empty URL).
    // Dismiss without storing and continue failover like Escape/Cancel.
    if (pendingConsent) {
      const pending = pendingConsent;
      const resolved = resolvePendingConsent(pending, sources);
      hideDirectConsent();
      if (resolved) failoverFrom(resolved.index, resolved.source, 'direct playback declined');
      return;
    }
    loadSource(target, { gesture });
  }

  function startOver() {
    resumeNotice.classList.add('hidden');
    resumePoint = 0;
    loadResume = 0;
    try {
      video.currentTime = 0;
    } catch {
      /* ignore */
    }
    emitProgress(true);
  }

  function replay() {
    if (destroyed) return;
    hideEndOverlays();
    resumePoint = 0;
    loadResume = 0;
    userPaused = false;
    try {
      video.currentTime = 0;
    } catch {
      /* ignore */
    }
    attemptPlayback();
    showControls();
  }

  function goNext() {
    if (navigated || !next) return;
    navigated = true;
    stopCountdown();
    if (typeof next.onPlay === 'function') next.onPlay();
  }

  function goPrev() {
    if (navigated || destroyed || !prev) return;
    navigated = true;
    stopCountdown();
    if (typeof prev.onPlay === 'function') prev.onPlay();
  }

  /* ------------------------------ playback events ------------------------------ */

  video.addEventListener(
    'loadedmetadata',
    () => {
      noteStallProgress();
      applyResumeIfNeeded();
      if (!hls) applyNativeSubtitleState();
      updateProgressUi();
      syncMediaPosition(true);
    },
    sig,
  );

  video.addEventListener(
    'loadeddata',
    () => {
      noteStallProgress();
      updateProgressUi();
    },
    sig,
  );

  video.addEventListener(
    'durationchange',
    () => {
      applyResumeIfNeeded();
      updateProgressUi();
      syncMediaPosition(true);
    },
    sig,
  );

  video.addEventListener(
    'canplay',
    () => {
      if (mode !== 'video') return;
      noteStallProgress();
      setLoading(false);
      updateProgressUi();
      tryAutoplay();
    },
    sig,
  );

  video.addEventListener(
    'playing',
    () => {
      noteStallProgress();
      userPaused = false;
      if (hls && refillRecoveryBudgets()) hlsMediaRetries = 0;
      setLoading(false);
      showBigPlay(false);
      root.dataset.state = 'playing';
      updatePlayButton();
      showControls();
      syncStallWatchdog();
      setMediaSessionState('playing');
      syncMediaPosition(true);
    },
    sig,
  );

  video.addEventListener(
    'waiting',
    () => {
      if (mode === 'video' && !video.ended) setLoading(true, 'Buffering…');
    },
    sig,
  );

  video.addEventListener(
    'play',
    () => {
      if (hls) startHlsLoad();
      root.classList.add('is-playing');
      root.dataset.state = 'playing';
      showBigPlay(false);
      updatePlayButton();
      showControls();
      syncStallWatchdog();
    },
    sig,
  );

  video.addEventListener(
    'pause',
    () => {
      if (hls) stopHlsLoad();
      root.classList.remove('is-playing');
      if (mode === 'video') setLoading(false); // pause during buffering must not leave the spinner up (L19)
      updatePlayButton();
      if (root.classList.contains('is-failed')) return;
      if (mode === 'video') {
        setMediaSessionState('paused');
        syncMediaPosition(true);
      }
      // Paused viewers always keep the controls; only active playback goes idle.
      showControls();
      const state = root.dataset.state;
      if (
        mode === 'video' &&
        !video.ended &&
        video.readyState >= 2 &&
        (state === 'playing' || state === 'paused') &&
        currentSource?.mode === 'direct'
      ) {
        root.dataset.state = 'paused';
        showBigPlay(true);
        emitProgress(true);
      }
      syncStallWatchdog();
    },
    sig,
  );

  video.addEventListener(
    'timeupdate',
    () => {
      updateProgressUi();
      emitProgress(false);
      syncMediaPosition(false);
    },
    sig,
  );

  video.addEventListener('progress', updateProgressUi, sig);
  video.addEventListener(
    'seeked',
    () => {
      noteStallProgress();
      updateProgressUi();
      syncMediaPosition(true);
    },
    sig,
  );
  video.addEventListener('ratechange', () => syncMediaPosition(true), sig);

  video.addEventListener(
    'ended',
    () => {
      if (mode !== 'video') return;
      if (hls) stopHlsLoad();
      root.classList.remove('is-playing');
      setLoading(false);
      showBigPlay(false);
      updatePlayButton();
      updateProgressUi();
      emitProgress(true);
      root.dataset.state = 'ended';
      root.classList.add('is-ended');
      setMediaSessionState('paused');
      syncMediaPosition(true);
      syncStallWatchdog();
      if (typeof onEnded === 'function') onEnded();
      if (next) {
        beginEndCountdown();
      } else {
        replayOverlay.classList.remove('hidden');
      }
    },
    sig,
  );

  video.addEventListener(
    'error',
    () => {
      if (mode !== 'video' || !currentSource || currentSource.mode === 'embed') return;
      // hls.js / dash.js report their own fatal errors; native HLS players surface them here.
      if (currentSource.kind === 'hls' && hls) return;
      if (currentSource.kind === 'dash' && dash) return;
      if (!video.getAttribute('src')) return;
      const code = video.error?.code;
      const failedSource = currentSource;
      const attempt = mediaAttempt;
      // Defer one tick and re-validate identity (L18): a rapid A->B switch must not
      // let A's queued error fail B. Source objects are stable per load, so the
      // attempt token also guards a directUrl -> proxy reload of the same source.
      queueMicrotask(() => {
        if (destroyed || mediaAttempt !== attempt || currentSource !== failedSource) return;
        failCurrent(mediaErrorMessage(code));
      });
    },
    sig,
  );

  video.addEventListener(
    'volumechange',
    () => {
      try {
        localStorage.setItem('rr_volume', String(video.volume));
        localStorage.setItem('rr_muted', video.muted ? '1' : '0');
      } catch {
        /* storage blocked */
      }
      updateVolumeUi();
    },
    sig,
  );

  /* ------------------------------ controls wiring ------------------------------ */

  function togglePlay() {
    if (mode !== 'video' || root.classList.contains('is-failed') || root.classList.contains('is-ended')) return;
    const state = root.dataset.state;
    if (state === 'idle' || state === 'consent' || state === 'proxy-prompt' || state === 'embed') return;
    if (!currentSource || currentSource.mode === 'embed' || pendingConsent || pendingProxyPrompt) return;
    // Nothing loaded yet (e.g. consent dismissed with Escape): ignore playback keys/clicks.
    if (!hls && !dash && !video.getAttribute('src')) return;
    if (video.paused) {
      userPaused = false;
      attemptPlayback();
    } else {
      userPaused = true;
      video.pause();
    }
  }

  function seekTo(time) {
    if (mode !== 'video' || !Number.isFinite(video.duration)) return;
    const target = Math.min(Math.max(0, Number(time) || 0), Math.max(0, video.duration - 0.25));
    try {
      video.currentTime = target;
    } catch {
      /* ignore */
    }
    showControls();
  }

  function seekBy(delta) {
    if (mode !== 'video' || !Number.isFinite(video.duration)) return;
    seekTo(video.currentTime + delta);
  }

  function toggleMute() {
    video.muted = !video.muted;
    if (!video.muted && video.volume === 0) video.volume = 0.6;
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await root.requestFullscreen();
    } catch {
      /* fullscreen denied */
    }
  }

  async function togglePip() {
    if (!document.pictureInPictureEnabled) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await video.requestPictureInPicture();
    } catch {
      /* PiP unavailable for this stream */
    }
  }

  btnPlay.addEventListener('click', togglePlay);
  bigPlay.addEventListener('click', togglePlay);
  btnBack.addEventListener('click', () => seekBy(-10));
  btnFwd.addEventListener('click', () => seekBy(10));
  btnMute.addEventListener('click', toggleMute);
  btnPip.addEventListener('click', togglePip);
  btnFs.addEventListener('click', toggleFullscreen);
  btnSubs.addEventListener('click', () => toggleMenu('subtitles'));
  btnQuality.addEventListener('click', () => toggleMenu('quality'));

  document.addEventListener(
    'pointerdown',
    (e) => {
      if (!openMenuName) return;
      const target = e.target;
      if (subtitleWrap.contains(target) || qualityWrap.contains(target)) return;
      closeMenus();
    },
    sig,
  );

  vol.addEventListener('input', () => {
    const v = Number(vol.value);
    video.volume = Math.min(1, Math.max(0, v));
    if (v > 0) video.muted = false;
    vol.style.setProperty('--fill', `${video.volume * 100}%`);
  });

  seek.addEventListener('pointerdown', () => {
    scrubbing = true;
  });
  const endScrub = () => {
    if (!scrubbing) return;
    scrubbing = false;
    showControls();
  };
  seek.addEventListener('pointerup', endScrub);
  seek.addEventListener('pointercancel', endScrub);
  seek.addEventListener('change', endScrub);
  seek.addEventListener('input', () => {
    const d = Number(video.duration);
    if (!Number.isFinite(d) || d <= 0) return;
    const t = (Number(seek.value) / 1000) * d;
    curTime.textContent = fmtTime(t);
    seek.style.setProperty('--played', `${(Number(seek.value) / 10)}%`);
    try {
      video.currentTime = t;
    } catch {
      /* ignore */
    }
    showControls();
  });

  root.addEventListener('pointermove', showControlsFromPointer, sig);
  root.addEventListener('pointerdown', showControls, sig);
  root.addEventListener('pointerleave', (e) => {
    // Touch/pen pointers have no hover persistence: a tap fires pointerleave right
    // after pointerup, which used to hide controls the instant they were shown.
    // Go through the same 4s idle timer instead of hiding immediately; mouse
    // leaves still hide promptly via that timer. Also covers mouse drag-release
    // outside the player (pointer captured to a child, then leave on release).
    if (e.pointerType === 'touch' || e.pointerType === 'pen') {
      showControls();
      return;
    }
    if (mode === 'video' && !video.paused && !video.ended && !scrubbing && !openMenuName) {
      root.classList.add('is-idle');
    }
  }, sig);
  root.addEventListener('focusin', () => {
    clearTimeout(idleTimer);
    root.classList.remove('is-idle');
  }, sig);

  // Playback is only paused from the pause controls; clicking the video never toggles play.
  // Double-click still toggles fullscreen.
  video.addEventListener('dblclick', () => {
    toggleFullscreen();
  }, sig);

  document.addEventListener(
    'fullscreenchange',
    () => {
      const isFs = Boolean(document.fullscreenElement);
      setBtnIcon(btnFs, isFs ? 'exitFullscreen' : 'fullscreen', 22);
      btnFs.setAttribute('aria-label', isFs ? 'Exit fullscreen' : 'Fullscreen');
    },
    sig,
  );

  document.addEventListener(
    'keydown',
    (e) => {
      if (destroyed || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      if (t && t.closest && t.closest('input, textarea, select, [contenteditable="true"], .modal-backdrop')) return;
      if (e.key === 'Escape' && openMenuName) {
        const previous = openMenuName;
        e.preventDefault();
        closeMenus();
        (previous === 'subtitles' ? btnSubs : btnQuality).focus();
        return;
      }
      if (pendingConsent) {
        // Modal consent dialog: playback keys stay inert behind it; only the
        // dialog buttons (native Space/Enter activation) and Escape work.
        if (e.key === 'Escape') {
          e.preventDefault();
          // Dismiss WITHOUT storing a choice, then continue failover like the
          // proxy prompt's Cancel — never strand the player in a dead idle.
          const pending = pendingConsent;
          const resolved = resolvePendingConsent(pending, sources);
          hideDirectConsent();
          if (resolved) failoverFrom(resolved.index, resolved.source, 'direct playback declined');
        } else if (e.key === 'Tab') {
          // Simple trap: keep focus on the two dialog buttons.
          const first = consentDirectBtn;
          const last = consentProxyBtn;
          const activeEl = document.activeElement;
          if (e.shiftKey && activeEl === first) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && activeEl === last) {
            e.preventDefault();
            first.focus();
          }
        }
        return;
      }
      if (pendingProxyPrompt) {
        // Full-proxy fallback modal: Escape cancels and continues failover;
        // playback keys stay inert behind the prompt.
        if (e.key === 'Escape') {
          e.preventDefault();
          cancelProxyPrompt();
        } else if (e.key === 'Tab') {
          const first = proxyPromptUseBtn;
          const last = proxyPromptCancelBtn;
          const activeEl = document.activeElement;
          if (e.shiftKey && activeEl === first) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && activeEl === last) {
            e.preventDefault();
            first.focus();
          }
        }
        return;
      }
      const active = document.activeElement;
      if (active && active.tagName === 'BUTTON' && (e.key === ' ' || e.key === 'Enter')) return; // let focused buttons work natively
      if (mode === 'embed') {
        if (e.key === 'Escape' && !wafOverlay.classList.contains('hidden')) dismissWafOverlay();
        return;
      }

      const key = e.key;
      if (key === ' ' || key === 'k' || key === 'K') {
        e.preventDefault();
        togglePlay();
      } else if (key === 'ArrowLeft') {
        e.preventDefault();
        seekBy(e.shiftKey ? -30 : -5);
      } else if (key === 'ArrowRight') {
        e.preventDefault();
        seekBy(e.shiftKey ? 30 : 5);
      } else if (key === 'ArrowUp') {
        e.preventDefault();
        video.volume = Math.min(1, video.volume + 0.05);
        video.muted = false;
        showControls();
      } else if (key === 'ArrowDown') {
        e.preventDefault();
        video.volume = Math.max(0, video.volume - 0.05);
        showControls();
      } else if (key === 'f' || key === 'F') {
        e.preventDefault();
        toggleFullscreen();
      } else if (key === 'm' || key === 'M') {
        e.preventDefault();
        toggleMute();
      } else if (key === 'p' || key === 'P') {
        e.preventDefault();
        togglePip();
      } else if ((key === 'n' || key === 'N') && next && root.classList.contains('is-ended')) {
        e.preventDefault();
        goNext();
      }
    },
    sig,
  );

  // Page leaving: flush the last position before the tab closes.
  window.addEventListener(
    'pagehide',
    () => {
      if (mode === 'video' && currentSource && !destroyed) emitProgress(true);
    },
    sig,
  );

  // Tab switching: ignore hidden-tab wall-clock time for the stall watchdog and resume direct
  // playback if the browser paused it on hide (unless the viewer paused it themselves).
  // Battery: with the pauseWhenHidden pref on (default), a hidden tab also pauses
  // playback itself and stops HLS fetching — an unseen video should not keep
  // decoding and downloading. The existing resume-on-return path restarts it.
  // Picture-in-picture is exempt (the viewer is watching the floating video).
  function handleVisibilityChange() {
    if (isPageHidden()) {
      const videoSource = mode === 'video' && !destroyed && currentSource?.mode !== 'embed';
      const state = root.dataset.state;
      wasPlayingWhenHidden =
        videoSource &&
        !video.paused &&
        !video.ended &&
        !userPaused &&
        state === 'playing' &&
        !root.classList.contains('is-failed') &&
        !root.classList.contains('is-ended');
      const inPip = typeof document !== 'undefined' && Boolean(document.pictureInPictureElement);
      if (videoSource && loadPrefs().pauseWhenHidden !== false && !inPip) {
        if (wasPlayingWhenHidden) {
          // Pause without a second final beacon: the pause event flushes it.
          try {
            video.pause();
          } catch {
            /* ignore */
          }
        }
        // Stop segment/manifest fetching while hidden even when playback was
        // still loading or waiting at the big-play gate (a pause event also
        // stops it; HLS only restarts on an actual play event).
        if (hls) stopHlsLoad();
      }
      // The up-next countdown must not keep waking a hidden tab (L20).
      stopCountdown();
      syncStallWatchdog();
      return;
    }
    if (pendingHlsError) {
      const pending = pendingHlsError;
      pendingHlsError = null;
      resetStallClock();
      const canRecover =
        Boolean(hls) &&
        !destroyed &&
        root.dataset.state !== 'consent' &&
        root.dataset.state !== 'idle' &&
        !root.classList.contains('is-failed') &&
        !root.classList.contains('is-ended') &&
        !video.ended;
      if (!canRecover || !recoverHlsError(pending.type)) {
        wasPlayingWhenHidden = false;
        failCurrent(pending.details || 'HLS error');
        return;
      }
    }
    if (pendingDashError) {
      const reason = pendingDashError;
      pendingDashError = '';
      wasPlayingWhenHidden = false;
      resetStallClock();
      failCurrent(reason);
      return;
    }
    const shouldResume =
      wasPlayingWhenHidden &&
      mode === 'video' &&
      !destroyed &&
      currentSource?.mode !== 'embed' &&
      !userPaused &&
      !video.ended &&
      !root.classList.contains('is-failed') &&
      !root.classList.contains('is-ended') &&
      !pendingConsent &&
      !pendingProxyPrompt &&
      video.paused;
    wasPlayingWhenHidden = false;
    hlsNetworkErrors = 0;
    dashNetworkErrors = 0;
    resetStallClock();
    if (shouldResume) {
      // HLS restarts via the video `play` event that attemptPlayback triggers.
      attemptPlayback();
    } else if (
      mode === 'video' &&
      !destroyed &&
      currentSource?.mode !== 'embed' &&
      !autoplayTried &&
      !pendingConsent &&
      !pendingProxyPrompt &&
      root.dataset.state === 'loading' &&
      video.paused &&
      !video.ended &&
      !root.classList.contains('is-failed') &&
      !root.classList.contains('is-ended') &&
      loading.classList.contains('hidden')
    ) {
      // Tab opened/loaded while hidden: rerun the autoplay gate now that it is visible.
      tryAutoplay();
    }
    if (
      mode === 'video' &&
      !destroyed &&
      root.classList.contains('is-ended') &&
      next &&
      !navigated &&
      !countdownTimer
    ) {
      if (countdownLeft <= 0) countdownLeft = 6;
      startCountdownTicker();
    }
    syncStallWatchdog();
    maybeReloadAfterExternal();
  }

  document.addEventListener('visibilitychange', handleVisibilityChange, sig);
  window.addEventListener('focus', maybeReloadAfterExternal, sig);

  // Native <video> subtitle/caption tracks (Safari HLS, MP4 sidecar tracks).
  try {
    const trackList = video.textTracks;
    if (trackList && typeof trackList.addEventListener === 'function') {
      trackList.addEventListener(
        'change',
        () => {
          if (!hls) updateSubtitleUi();
        },
        sig,
      );
      trackList.addEventListener(
        'addtrack',
        () => {
          if (!hls) applyNativeSubtitleState();
        },
        sig,
      );
      trackList.addEventListener(
        'removetrack',
        () => {
          if (!hls) updateSubtitleUi();
        },
        sig,
      );
    }
  } catch {
    /* textTracks events unavailable */
  }

  /* ------------------------------ init ------------------------------ */

  try {
    const savedVol = Number.parseFloat(localStorage.getItem('rr_volume') ?? '1');
    video.volume = Number.isFinite(savedVol) ? Math.min(1, Math.max(0, savedVol)) : 1;
    video.muted = localStorage.getItem('rr_muted') === '1';
  } catch {
    /* storage blocked */
  }
  setupMediaSession();
  // One-shot ≤20% battery check: re-caps the live HLS instance if it fires.
  const unsubscribeBattery = refreshBatterySaver(() => {
    if (destroyed) return;
    if (hls) applySaverCap(hls);
    if (dash) applyDashSaverCap(dash);
  });
  updateVolumeUi();
  updatePlayButton();
  updateProgressUi();
  updateSubtitleUi();
  updateQualityUi();

  // Preferences pick a starting source; without one, keep the old first-direct default.
  preferredStart =
    Number.isInteger(startIndex) && startIndex >= 0 && startIndex < sources.length
      ? startIndex
      : Math.max(0, sources.findIndex((s) => s?.mode === 'direct'));
  try {
    loadSource(preferredStart);
  } catch (err) {
    // Abort listeners + timers so a partial init can't leak document handlers (L17).
    try { unsubscribeBattery?.(); } catch { /* ignore */ }
    try { ac.abort(new Error('player init failed')); } catch { /* ignore */ }
    destroyed = true;
    try { teardownMediaSession(); } catch { /* ignore */ }
    try { teardownMedia({ keepResume: false, blankEmbed: false }); } catch { /* ignore */ }
    throw err;
  }
  syncStallWatchdog();

  return {
    selectSource,
    retryAll,
    /** Updates Prev/Next targets when adjacent-season metadata arrives after player creation. */
    setAdjacentEpisodes(episodes = {}) {
      if (destroyed) return;
      if (Object.hasOwn(episodes, 'next')) {
        next = episodes.next || null;
        if (!next) {
          stopCountdown();
          nextOverlay.classList.add('hidden');
          if (root.classList.contains('is-ended') && !navigated) {
            replayOverlay.classList.remove('hidden');
          }
        }
      }
      if (Object.hasOwn(episodes, 'prev')) prev = episodes.prev || null;
      if (ms) setupMediaSession();
      if (next && root.classList.contains('is-ended') && !navigated) {
        replayOverlay.classList.add('hidden');
        beginEndCountdown();
      }
    },
    /**
     * Appends sources that arrived after the player was created (e.g. Stremio addons).
     * Existing playback is untouched; if nothing is playing yet or every source failed,
     * the first added source is loaded immediately.
     */
    addSources(extra, { preferredId = '' } = {}) {
      if (destroyed) return 0;
      const list = Array.isArray(extra) ? extra : [];
      const seenIds = new Set(sources.map((s) => s?.id).filter(Boolean));
      const seenUrls = new Set(sources.map((s) => s?.url).filter(Boolean));
      const added = [];
      for (const src of list) {
        if (!src || typeof src !== 'object' || !src.url) continue;
        if ((src.id && seenIds.has(src.id)) || seenUrls.has(src.url)) continue;
        if (src.id) seenIds.add(src.id);
        seenUrls.add(src.url);
        sources.push(src);
        added.push(src);
      }
      if (!added.length) return 0;
      const firstNew = sources.length - added.length;
      const preferredOffset = preferredId ? added.findIndex((s) => s && s.id === preferredId) : -1;
      const preferredIndex = preferredOffset >= 0 ? firstNew + preferredOffset : -1;
      const failedState = root.classList.contains('is-failed');
      const idle = currentIndex < 0 || !currentSource || root.dataset.state === 'idle';
      if (preferredIndex >= 0 && (idle || failedState)) {
        if (failedState) {
          failOverlay.classList.add('hidden');
          root.classList.remove('is-failed');
          failNextIndex = -1;
        }
        loadSource(preferredIndex);
        return added.length;
      }
      if (failedState && failNextIndex < 0) {
        failNextIndex = firstNew;
        tryNextFailed();
      } else if (idle && !failedState) {
        loadSource(firstNew);
      }
      return added.length;
    },
    /**
     * Removes sources matching the predicate (e.g. a Stremio addon switched off in Settings).
     * If the active source is removed, playback moves to an untried remaining source, or goes idle
     * when none are left. Returns the number of sources removed.
     */
    removeSources(predicate) {
      if (destroyed || typeof predicate !== 'function') return 0;
      const remove = new Set();
      for (let i = 0; i < sources.length; i++) {
        if (predicate(sources[i], i)) remove.add(i);
      }
      if (!remove.size) return 0;

      const wasCurrent = currentIndex >= 0 && remove.has(currentIndex);
      const removedSources = [...remove].map((i) => sources[i]);
      const firstRemoved = Math.min(...remove);
      const oldPreferred = preferredStart;
      const oldFailNext = failNextIndex;
      const remaining = [];
      const indexMap = new Map();
      for (let i = 0; i < sources.length; i++) {
        if (remove.has(i)) continue;
        indexMap.set(i, remaining.length);
        remaining.push(sources[i]);
      }
      sources.length = 0;
      sources.push(...remaining);
      for (const gone of removedSources) {
        proxyFallback.delete(gone);
        manifestFallback.delete(gone);
        suppressedProbes.delete(gone);
        if (bannerDismissedFor === gone) bannerDismissedFor = null;
      }

      const remappedFailed = new Set();
      for (const i of failed) {
        if (indexMap.has(i)) remappedFailed.add(indexMap.get(i));
      }
      failed.clear();
      for (const i of remappedFailed) failed.add(i);

      if (currentIndex >= 0) {
        if (wasCurrent) {
          currentIndex = -1;
          currentSource = null;
        } else {
          currentIndex = indexMap.get(currentIndex);
          currentSource = sources[currentIndex];
        }
      }

      if (remove.has(oldPreferred)) preferredStart = Math.min(firstRemoved, Math.max(0, sources.length - 1));
      else if (indexMap.has(oldPreferred)) preferredStart = indexMap.get(oldPreferred);
      else preferredStart = Math.min(firstRemoved, Math.max(0, sources.length - 1));

      if (oldFailNext >= 0) {
        if (indexMap.has(oldFailNext)) {
          failNextIndex = indexMap.get(oldFailNext);
        } else {
          failNextIndex = -1;
          for (let i = 0; i < sources.length; i++) {
            if (!failed.has(i)) {
              failNextIndex = i;
              break;
            }
          }
        }
      }

      if (wasCurrent) {
        if (!sources.length) {
          teardownMedia({ keepResume: false });
          mode = 'video';
          currentIndex = -1;
          currentSource = null;
          video.classList.add('hidden');
          updateSubtitleUi();
          updateQualityUi();
          if (typeof onSourceChange === 'function') onSourceChange(-1, null);
          return remove.size;
        }
        let next = sources.findIndex((_, i) => !failed.has(i));
        if (next < 0) next = Math.min(firstRemoved, sources.length - 1);
        hideWafOverlay();
        hideWafBanner();
        failOverlay.classList.add('hidden');
        root.classList.remove('is-failed');
        loadSource(next, { auto: true });
        return remove.size;
      }

      if (wafNextBtn) wafNextBtn.classList.toggle('hidden', sources.length < 2);
      if (root.classList.contains('is-failed')) {
        failNextBtn.classList.toggle('hidden', failNextIndex < 0);
        failNextBtn.classList.toggle('btn-primary', failNextIndex >= 0);
        failNextBtn.classList.toggle('btn-ghost', failNextIndex < 0);
        if (failNextIndex < 0) failText.textContent = 'None of the sources would play here.';
        failDetails.replaceChildren(
          ...[...failed].map((i) => {
            const s = sources[i];
            return h('div', { class: 'fail-row' }, h('strong', null, s?.providerName || 'Source'), ` · ${s?.label || ''}`);
          }),
        );
      }
      return remove.size;
    },
    /** Merges server-side WAF/framing probe results by source id (called after ?embedProbe=1 answers). */
    updateEmbedProbes(probes) {
      if (destroyed || !probes || typeof probes !== 'object') return;
      for (const s of sources) {
        if (s && Object.prototype.hasOwnProperty.call(probes, s.id)) s.embedProbe = probes[s.id];
      }
      if (mode === 'embed' && currentSource && !probeDismissed(currentSource)) {
        applyProbeUi(currentSource);
      }
    },
    destroy() {
      if (destroyed) return;
      // A throwing progress callback must never skip cleanup below.
      try { emitProgress(true); } catch { /* ignore */ }
      try { unsubscribeBattery?.(); } catch { /* ignore */ }
      teardownMediaSession();
      destroyed = true;
      hideDirectConsent({ restoreFocus: false });
      hideProxyPrompt({ restoreFocus: false });
      gestureAutoplay = false;
      externalReturn = null;
      if (externalReturnTimer) {
        clearTimeout(externalReturnTimer);
        externalReturnTimer = null;
      }
      closeMenus({ quiet: true });
      wasPlayingWhenHidden = false;
      pendingDashError = '';
      pendingHlsError = null;
      clearTimeout(idleTimer);
      clearTimeout(resumeTimer);
      stopCountdown();
      clearInterval(stallCheckTimer);
      stallCheckTimer = null;
      hlsNetworkErrors = 0;
      dashNetworkErrors = 0;
      ac.abort();
      if (hls) {
        try {
          hls.destroy();
        } catch {
          /* ignore */
        }
        hls = null;
      }
      if (dash) {
        try {
          dash.destroy();
        } catch {
          /* ignore */
        }
        dash = null;
      }
      try {
        video.pause();
      } catch {
        /* ignore */
      }
      video.removeAttribute('src');
      try {
        video.load();
      } catch {
        /* ignore */
      }
      iframe.src = 'about:blank';
      embedTools.remove();
      mount.replaceChildren();
    },
    getState() {
      return {
        index: currentIndex,
        source: currentSource,
        mode,
        position: Number.isFinite(video.currentTime) ? video.currentTime : 0,
        duration: Number.isFinite(video.duration) ? video.duration : 0,
      };
    },
  };
}
