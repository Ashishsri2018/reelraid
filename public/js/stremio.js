/**
 * Stremio addon support for the browser: manifest validation, catalog/stream URL builders,
 * playable-link filtering, source conversion and bounded fetches.
 *
 * No DOM access — imported by the SPA and directly by Node tests. All addon traffic happens
 * from the viewer's browser with CORS `GET` requests; the server never fetches addons.
 */

export const STREMIO_TIMEOUT_DEFAULT = 60;
export const STREMIO_TIMEOUT_MIN = 5;
export const STREMIO_TIMEOUT_MAX = 180;
export const STREMIO_MAX_ADDONS = 20;
export const STREMIO_MAX_STREAMS_PER_ADDON = 100;
export const STREMIO_MAX_STREAM_SCAN = 300;
export const STREMIO_MAX_CATALOG_ITEMS = 20;
// Home rows are bounded per addon and overall so a catalog-heavy addon cannot fan out
// dozens of browser fetches or push every other addon off the home page.
export const STREMIO_MAX_CATALOGS_PER_ADDON = 12;
export const STREMIO_MAX_CATALOG_ROWS = 24;
export const STREMIO_CATALOG_FETCH_CONCURRENCY = 6;
// Addon response caps: generous enough for large aggregator addons (hundreds of
// streams or big catalogs) while still bounding browser memory use.
export const STREMIO_STREAM_BODY_LIMIT = 8 * 1024 * 1024;
export const STREMIO_CATALOG_BODY_LIMIT = 8 * 1024 * 1024;
export const STREMIO_MANIFEST_BODY_LIMIT = 1 * 1024 * 1024;
export const STREMIO_CATALOG_TIMEOUT_MS = 15000;
export const STREMIO_MANIFEST_TIMEOUT_MS = 15000;
export const STREMIO_ENRICH_BATCH_SIZE = 20;
// Stays safely under the server's 128 KB JSON body cap even with long URLs + headers.
export const STREMIO_ENRICH_BODY_LIMIT = 96 * 1024;
export const STREMIO_ENRICH_CONCURRENCY = 2;
export const STREMIO_FETCH_ATTEMPTS = 3;
export const STREMIO_FETCH_RETRY_DELAYS_MS = Object.freeze([180, 420]);

const MEDIA_EXTENSIONS = new Map([
  ['.m3u8', 'hls'],
  ['.mpd', 'dash'],
  ['.mp4', 'mp4'],
  ['.m4v', 'mp4'],
  ['.mov', 'mov'],
  ['.webm', 'webm'],
  ['.mkv', 'mkv'],
]);

// Clearly non-playable file types are rejected up front. Unknown extensions and
// extensionless URLs are kept and probed server-side during enrichment, so an
// addon using opaque download links still works.
const UNSUPPORTED_EXTENSIONS = new Set([
  // Legacy/unsupported video containers
  '.flv',
  '.avi',
  '.wmv',
  '.asf',
  '.mpg',
  '.mpeg',
  '.m2v',
  '.ts',
  '.mts',
  '.m2ts',
  '.vob',
  '.ogv',
  '.rm',
  '.rmvb',
  '.3gp',
  '.3g2',
  '.divx',
  '.f4v',
  '.mxf',
  '.swf',
  // Archives, disk images and installers
  '.zip',
  '.rar',
  '.7z',
  '.tar',
  '.gz',
  '.bz2',
  '.xz',
  '.tgz',
  '.iso',
  '.img',
  '.bin',
  '.exe',
  '.msi',
  '.apk',
  '.dmg',
  '.pkg',
  '.deb',
  '.rpm',
  // Other non-media files
  '.torrent',
  '.nfo',
  '.txt',
  '.srt',
  '.vtt',
  '.ass',
  '.ssa',
  '.sub',
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.webp',
  '.bmp',
  '.svg',
  '.pdf',
  '.html',
  '.htm',
  '.json',
  '.xml',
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

export const STREMIO_MAX_SUBTITLES_PER_SOURCE = 8;
export const STREMIO_SUBTITLE_URL_LIMIT = 8192;

// Subtitle sidecars attach as WebVTT text tracks. `.srt` is accepted because
// the subtitle-only proxy converts SRT->VTT server-side (s:1); `.m3u8`
// sidecars are dropped (nothing attaches them as manifest tracks).
const SUBTITLE_KINDS = new Map([
  ['.vtt', 'vtt'],
  ['.srt', 'srt'],
]);
const SUBTITLE_LANG_RE = /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i;

/** Sanitizes one Stremio `subtitles[]` entry into { url, lang, label?, format } or null. */
export function sanitizeStremioSubtitle(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const urlText = typeof raw.url === 'string' ? raw.url.trim() : '';
  if (!urlText || urlText.length > STREMIO_SUBTITLE_URL_LIMIT) return null;
  const parsed = parseAllowedUrl(urlText, { allowLocalHttp: true });
  if (!parsed) return null;
  const segment = parsed.pathname.toLowerCase().slice(parsed.pathname.lastIndexOf('/') + 1);
  const dot = segment.lastIndexOf('.');
  const format = dot >= 0 ? SUBTITLE_KINDS.get(segment.slice(dot)) : null;
  if (!format) return null;
  const langRaw = String(raw.lang ?? raw.language ?? '').trim().toLowerCase();
  const lang = SUBTITLE_LANG_RE.test(langRaw) ? langRaw.replaceAll('_', '-') : '';
  const label = cleanText(raw.label ?? raw.name ?? '', 60);
  return { url: parsed.href, lang, ...(label ? { label } : {}), format };
}

/** Sanitizes a stream's `subtitles[]` list (bounded, deduped by URL+lang). */
export function sanitizeStreamSubtitles(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    if (out.length >= STREMIO_MAX_SUBTITLES_PER_SOURCE) break;
    const clean = sanitizeStremioSubtitle(entry);
    if (!clean) continue;
    const key = `${clean.url}|${clean.lang}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

const MEDIA_KINDS = new Set(['hls', 'dash', 'mp4', 'webm', 'mkv', 'mov']);
const MEDIA_CONTENT_TYPES = new Map([
  ['application/vnd.apple.mpegurl', 'hls'],
  ['application/x-mpegurl', 'hls'],
  ['audio/mpegurl', 'hls'],
  ['audio/x-mpegurl', 'hls'],
  ['video/mp4', 'mp4'],
  ['video/webm', 'webm'],
  ['video/x-matroska', 'mkv'],
  ['video/matroska', 'mkv'],
  ['video/quicktime', 'mov'],
  ['application/dash+xml', 'dash'],
]);
const UPSTREAM_HEADER_NAMES = new Map([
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

// Stream URLs without an extension are only accepted when the path names a manifest
// (e.g. unified-streams `/proxy/manifest?t=...`), never for arbitrary opaque endpoints.
const HLS_PATH_HINT = /\/(?:proxy\/manifest|manifest|master|playlist)$/i;
const IMDB_ID_RE = /^tt\d{5,12}$/;
const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g;
const CONTROL_RE = /[\u0000-\u001F\u007F]+/g;

export class StremioFetchError extends Error {
  constructor(message, code = 'error', extra = {}) {
    super(message);
    this.name = 'StremioFetchError';
    this.code = code;
    Object.assign(this, extra);
  }
}

/* ---------------------------------- text ---------------------------------- */

function stripNoise(text) {
  return String(text ?? '').replace(ZERO_WIDTH_RE, '').replace(CONTROL_RE, ' ');
}

// Descriptions keep paragraph breaks; other control characters still collapse to spaces.
function stripMultilineNoise(text) {
  return String(text ?? '')
    .replace(ZERO_WIDTH_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\t/g, ' ');
}

export function cleanText(value, max = 200) {
  return stripNoise(value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanMultiline(value, max = 400) {
  return stripMultilineNoise(value)
    .split('\n')
    .map((line) => line.replace(/ {2,}/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

function cleanStringList(value, { max = 40, maxLen = 80, lower = false } = {}) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const item = cleanText(raw, maxLen);
    if (!item) continue;
    const key = lower ? item.toLowerCase() : item;
    if (!out.includes(key)) out.push(key);
    if (out.length >= max) break;
  }
  return out;
}

/** FNV-1a 32-bit hash rendered as 8 lowercase hex characters. */
export function fnv1a(text) {
  const input = String(text ?? '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/* ---------------------------------- URLs ---------------------------------- */

function isLocalHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

function isPrivateIpLiteral(hostname) {
  const h = String(hostname || '').toLowerCase().trim().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  // Unspecified + loopback, incl. IPv4-mapped forms the URL parser normalizes
  // (e.g. [::ffff:127.0.0.1] arrives as ::ffff:7f00:1).
  if (h === '::' || h === '::1' || h === '0:0:0:0:0:0:0:1' || h === '::ffff:7f00:1') return true;
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (mapped) {
    // Treat the embedded IPv4 as the real host.
    const hi = parseInt(mapped[1], 16);
    const lo = parseInt(mapped[2], 16);
    return isPrivateIpLiteral(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }
  // Unique-local / link-local prefixes need a ':' after the prefix, so plain
  // DNS names like fcdn.example.com are not false-positives (L29).
  if (/^(fc|fd|fe8|fe9|fea|feb)[0-9a-f]{0,3}:/.test(h)) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  return false;
}

function isBlockedHostLiteral(hostname) {
  const h = String(hostname || '').toLowerCase().trim().replace(/\.+$/, '');
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    isPrivateIpLiteral(h)
  );
}

function parseAllowedUrl(raw, { allowLocalHttp = true } = {}) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 8192) return null; // aligned with server cap (L38)
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol === 'https:') {
    // Refuse private/loopback/link-local HTTPS targets (L29), incl. localhost
    // and bare-hostname forms; hostname resolution is still the browser's
    // business (CORS/PNA), but literal LAN targets are never addons.
    if (isBlockedHostLiteral(url.hostname)) return null;
    return url;
  }
  // Plain http only for loopback development; an https page blocks mixed content anyway.
  if (allowLocalHttp && url.protocol === 'http:' && isLocalHostname(url.hostname)) return url;
  return null;
}

/** Cleans a user-entered manifest URL; appends `/manifest.json` when the path omits it. */
export function normalizeManifestUrl(input) {
  const url = parseAllowedUrl(input);
  if (!url) return '';
  url.hash = '';
  // Trim trailing path slashes before testing so `/manifest.json/` is recognized instead of
  // becoming `/manifest.json/manifest.json`. Keep the stripped path in a local: assigning an
  // empty `pathname` to a root URL resets it to `/`, which would produce `//manifest.json`.
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = /\/manifest\.json$/i.test(path) ? path : `${path}/manifest.json`;
  return url.href;
}

/**
 * Replaces a stored addon with a freshly fetched manifest while preserving the
 * viewer's `enabled` switch. Favorite-provider identity is base-derived, so the
 * caller migrates any stored favorite from the old provider id to the new one
 * when the base/config changed (returns the id pair for that).
 */
export function refreshStoredAddon(existing, fresh) {
  const oldProviderId = stremioProviderId(existing);
  const merged = { ...fresh, enabled: existing?.enabled === true };
  const newProviderId = stremioProviderId(merged);
  return { addon: merged, oldProviderId, newProviderId, providerChanged: oldProviderId !== newProviderId };
}

/** Migrates a favorites list from an old Stremio provider id to the new base id. */
export function migrateStremioFavorite(favorites, oldProviderId, newProviderId) {
  if (!Array.isArray(favorites) || oldProviderId === newProviderId) return favorites;
  const out = [];
  for (const id of favorites) {
    const mapped = id === oldProviderId ? newProviderId : id;
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out;
}

/** Strips the trailing `/manifest.json` while keeping config path segments + query intact (M8). */
export function baseFromManifestUrl(manifestUrl) {
  const url = parseAllowedUrl(manifestUrl);
  if (!url) return '';
  url.searchParams.delete('_rr_retry');
  url.hash = '';
  const stripped = url.pathname.replace(/\/manifest\.json\/?$/i, '');
  const path = stripped.replace(/\/+$/, '');
  // Build origin + path + query directly so root manifests keep a single slash-free base
  // (`https://host?x=1`, never `https://host/?x=1` → `//stream`).
  return `${url.origin}${path}${url.search}`;
}

function httpsUrlOnly(raw) {
  const url = parseAllowedUrl(raw, { allowLocalHttp: false });
  return url ? url.href : '';
}

/**
 * Returns the addon's `/configure` page URL when its manifest advertises optional or required
 * configuration, preserving any config path/query from the manifest URL. Otherwise `''`.
 */
export function stremioConfigureUrl(addon) {
  if (!addon || typeof addon !== 'object') return '';
  const hints = addon.behaviorHints;
  if (!hints || typeof hints !== 'object') return '';
  if (hints.configurable !== true && hints.configurationRequired !== true) return '';
  const base =
    (typeof addon.base === 'string' && addon.base) ||
    baseFromManifestUrl(normalizeManifestUrl(addon.url));
  if (!base) return '';
  return addonResourceUrl(base, '/configure');
}

export function normalizeStremioTimeout(value) {
  if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) {
    return STREMIO_TIMEOUT_DEFAULT;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) return STREMIO_TIMEOUT_DEFAULT;
  const rounded = Math.round(n);
  return Math.min(STREMIO_TIMEOUT_MAX, Math.max(STREMIO_TIMEOUT_MIN, rounded));
}

/* ---------------------------------- manifests ---------------------------------- */

const MAX_RESOURCE_ENTRIES = 64;

function normalizeResources(raw) {
  const entries = [];
  const byName = new Map();
  const list = Array.isArray(raw) ? raw.slice(0, 4096) : []; // hard scan bound (L30)
  for (const item of list) {
    // Past the cap, only merges into existing entries pass through below.
    if (typeof item === 'string') {
      const name = cleanText(item, 40).toLowerCase();
      if (name && !byName.has(name) && entries.length < MAX_RESOURCE_ENTRIES) {
        const entry = { name, types: null, idPrefixes: null };
        byName.set(name, entry);
        entries.push(entry);
      }
    } else if (item && typeof item === 'object') {
      const name = cleanText(item.name, 40).toLowerCase();
      if (!name) continue;
      const types = Array.isArray(item.types) ? cleanStringList(item.types, { max: 20, maxLen: 40, lower: true }) : null;
      const idPrefixes = Array.isArray(item.idPrefixes) ? cleanStringList(item.idPrefixes, { max: 40, maxLen: 40 }) : null;
      const existing = byName.get(name);
      if (existing) {
        if (types) existing.types = types;
        if (idPrefixes) existing.idPrefixes = idPrefixes;
      } else if (entries.length < MAX_RESOURCE_ENTRIES) {
        const entry = { name, types, idPrefixes };
        byName.set(name, entry);
        entries.push(entry);
      }
    }
  }
  return entries;
}

function manifestIdPrefixes(item) {
  return Array.isArray(item?.idPrefixes) ? cleanStringList(item.idPrefixes, { max: 40, maxLen: 40 }) : [];
}

function catalogNeedsExtra(cat) {
  const extra = Array.isArray(cat?.extra) ? cat.extra : [];
  if (extra.some((e) => e && typeof e === 'object' && e.isRequired === true)) return true;
  // Legacy manifests (e.g. Cinemeta's year/last-videos rows) declare required extras as
  // an array of names (or, in some variants, a single string) instead of `extra[].isRequired`.
  const legacy =
    typeof cat?.extraRequired === 'string'
      ? [cat.extraRequired]
      : Array.isArray(cat?.extraRequired)
        ? cat.extraRequired
        : [];
  return legacy.some((name) => typeof name === 'string' && name.trim() !== '');
}

const CATALOG_EXTRA_MAX_OPTIONS = 60;
const CATALOG_EXTRA_MAX_NAME_LEN = 40;
// Some addons (notably AIO Metadata's MAL rows) declare genre with only a
// placeholder "None" option. That is not a category filter; treat it as no
// declared genres so the home row hides its genre menu instead of showing All/None.
const CATALOG_GENRE_PLACEHOLDERS = new Set(['none']);

function cleanCatalogGenreOptions(raw) {
  return cleanStringList(raw, {
    max: CATALOG_EXTRA_MAX_OPTIONS,
    maxLen: 80,
  }).filter((option) => !CATALOG_GENRE_PLACEHOLDERS.has(option.trim().toLowerCase()));
}

/**
 * Normalizes a catalog's declared `extra` specs into bounded, URL-ready shapes.
 * Only the extras Reelraid can request are kept: `genre` (from declared options),
 * `search`, and `skip`. Required extras other than `genre` (e.g. Cinemeta's
 * `lastVideosIds`, which needs instance-specific ids) stay `unsupportedRequired`
 * so home skips those catalogs instead of fetching them bare.
 */
export function normalizeCatalogExtras(cat) {
  const rawList = Array.isArray(cat?.extra) ? cat.extra.slice(0, 24) : [];
  const legacyRequired =
    typeof cat?.extraRequired === 'string'
      ? [cat.extraRequired]
      : Array.isArray(cat?.extraRequired)
        ? cat.extraRequired
        : [];
  const requiredNames = new Set();
  for (const entry of rawList) {
    if (
      entry &&
      typeof entry === 'object' &&
      (entry.isRequired === true || entry.required === true) &&
      typeof entry.name === 'string'
    ) {
      // `isRequired` is the manifest field; `required` is this app's stored normalized shape.
      requiredNames.add(entry.name.trim().toLowerCase());
    }
  }
  for (const name of legacyRequired) {
    if (typeof name === 'string' && name.trim()) requiredNames.add(name.trim().toLowerCase());
  }
  const out = [];
  const seenNames = new Set();
  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string') continue;
    const name = cleanText(entry.name, CATALOG_EXTRA_MAX_NAME_LEN).toLowerCase();
    if (!name || seenNames.has(name)) continue;
    seenNames.add(name);
    if (name === 'genre') {
      const options = cleanCatalogGenreOptions(entry.options);
      // Keep the manifest's declared default only when it is one of the real
      // options (case-insensitive, canonicalized to the declared spelling).
      // Placeholder-only defaults (e.g. None) are discarded with the options.
      const rawDefault = cleanText(entry.default, 80);
      const defaultGenre = rawDefault
        ? options.find((option) => option.toLowerCase() === rawDefault.toLowerCase()) || ''
        : '';
      out.push({
        name,
        options,
        required: requiredNames.has(name),
        ...(defaultGenre ? { default: defaultGenre } : {}),
        ...(typeof entry.optionsLimit === 'number' && Number.isFinite(entry.optionsLimit)
          ? { optionsLimit: entry.optionsLimit }
          : {}),
      });
    } else if (name === 'search') {
      out.push({ name, required: requiredNames.has(name) });
    } else if (name === 'skip') {
      out.push({ name, required: requiredNames.has(name) });
    }
    // Other extras are ignored: Reelraid never sends values it cannot supply.
  }
  // Legacy `extraRequired` may name extras absent from `extra[]` (year catalogs do
  // declare a genre extra, but tolerate manifests that only use extraRequired).
  for (const name of requiredNames) {
    if (seenNames.has(name)) continue;
    seenNames.add(name);
    if (name === 'genre') out.push({ name, options: [], required: true });
    else if (name === 'search' || name === 'skip') out.push({ name, required: true });
  }
  const unsupportedRequired = [...requiredNames].some(
    (name) => name !== 'genre' && name !== 'search' && name !== 'skip',
  );
  return { extras: out, unsupportedRequired };
}

// Home catalogs must map to a local movie/series title. Stremio addons (notably
// AIO Metadata's MAL rows) also declare `anime` catalog types whose items carry
// their own movie/series meta type; `anime.movie`/`anime.series` cover search-style
// catalogs while non-title types (person, collection, Trakt…) stay unsupported.
const SUPPORTED_CATALOG_TYPES = new Set(['movie', 'series', 'anime', 'anime.movie', 'anime.series']);

function catalogMediaType(type) {
  return type === 'series' || type === 'anime.series' ? 'series' : 'movie';
}

function catalogTypeLabel(type) {
  if (type === 'series') return 'Series';
  if (type === 'anime') return 'Anime';
  if (type === 'anime.series') return 'Anime Series';
  if (type === 'anime.movie') return 'Anime Movies';
  return 'Movies';
}

function normalizeCatalogs(raw, types) {
  const out = [];
  for (const cat of Array.isArray(raw) ? raw : []) {
    if (out.length >= STREMIO_MAX_CATALOGS_PER_ADDON) break;
    if (!cat || typeof cat !== 'object') continue;
    const type = cleanText(cat.type, 20).toLowerCase();
    if (!SUPPORTED_CATALOG_TYPES.has(type)) continue;
    if (!types.includes(type)) continue;
    const id = cleanText(cat.id, 120);
    if (!id) continue;
    const { extras, unsupportedRequired } = normalizeCatalogExtras(cat);
    const genreExtra = extras.find((e) => e.name === 'genre');
    const genreDefault = genreExtra?.default || '';
    out.push({
      type,
      id,
      name: cleanText(cat.name, 80) || id,
      requiredExtra: catalogNeedsExtra(cat),
      extras,
      unsupportedRequired,
      // A catalog whose only required extra is `genre` is usable once a genre is
      // supplied (default genre, declared All, or first option on the home row).
      requiresGenre: Boolean(genreExtra?.required),
      genreOptions: genreExtra?.options || [],
      ...(genreDefault ? { genreDefault } : {}),
    });
  }
  return out;
}

/** Validates and normalizes a raw addon manifest into the shape stored in prefs. */
export function normalizeManifest(raw, manifestUrl) {
  const url = normalizeManifestUrl(manifestUrl);
  if (!url) throw new StremioFetchError('Enter a valid https:// addon manifest URL.', 'bad_url');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new StremioFetchError('Addon manifest is not a JSON object.', 'bad_manifest');
  }
  const id = cleanText(raw.id, 120);
  const name = cleanText(raw.name, 80);
  if (!id || !name) {
    throw new StremioFetchError('Not a Stremio addon manifest (missing id or name).', 'bad_manifest');
  }
  const types = cleanStringList(raw.types, { max: 20, maxLen: 40, lower: true });
  if (!types.length) {
    throw new StremioFetchError('Not a Stremio addon manifest (missing types).', 'bad_manifest');
  }
  const resourceEntries = normalizeResources(raw.resources);
  if (!resourceEntries.some((e) => e.name === 'stream' || e.name === 'catalog')) {
    throw new StremioFetchError('Addon declares no stream or catalog resource Reelraid can use.', 'bad_manifest');
  }
  const resources = resourceEntries.map((e) => e.name);
  const manifestPrefixes = cleanStringList(raw.idPrefixes, { max: 40, maxLen: 40 });
  const streamEntry = resourceEntries.find((e) => e.name === 'stream') || null;
  const streamTypes = streamEntry?.types?.length ? streamEntry.types : types;
  const streamIdPrefixes = streamEntry?.idPrefixes?.length ? streamEntry.idPrefixes : manifestPrefixes;
  const catalogEntry = resourceEntries.find((e) => e.name === 'catalog') || null;
  // An explicitly empty resource `types: []` must not veto every catalog/stream:
  // treat it as "not declared" and fall back to the manifest types.
  const catalogTypes = catalogEntry?.types?.length ? catalogEntry.types : types;
  const catalogIdPrefixes = catalogEntry?.idPrefixes ?? manifestPrefixes;
  const hints = raw.behaviorHints && typeof raw.behaviorHints === 'object' ? raw.behaviorHints : {};
  const base = baseFromManifestUrl(url);
  return {
    url,
    base,
    id,
    name,
    version: cleanText(raw.version, 40),
    description: cleanMultiline(raw.description, 400),
    logo: httpsUrlOnly(raw.logo),
    types,
    resources,
    stream: { types: [...streamTypes], idPrefixes: [...streamIdPrefixes] },
    catalog: { types: [...catalogTypes], idPrefixes: [...catalogIdPrefixes] },
    // Stremio addons may expose an optional or required /configure UI; never fetched here,
    // only surfaced as a Settings link and preserved across reloads.
    behaviorHints: {
      configurable: hints.configurable === true,
      configurationRequired: hints.configurationRequired === true,
    },
    catalogs: normalizeCatalogs(raw.catalogs, catalogTypes),
    enabled: false,
  };
}

/** Repairs addons loaded from localStorage field by field; drops unusable entries. */
export function cleanStoredAddons(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const url = normalizeManifestUrl(item.url);
    if (!url || seen.has(url)) continue;
    const id = cleanText(item.id, 120);
    // Some addons ship a blank-looking name (e.g. a lone U+3164 filler) that
    // survives whitespace cleaning and would lead every row title with "·".
    // Strip filler/zero-width characters; fall back to the manifest host.
    const cleanedName = cleanText(item.name, 80)
      .replace(/[\u115f\u1160\u2800\u3164\uffa0\u200b-\u200d\ufeff\u00ad]+/g, '')
      .trim();
    let name = cleanedName;
    if (!name) {
      try {
        name = new URL(url).hostname;
      } catch {
        name = 'Stremio addon';
      }
    }
    if (!id) continue;
    const types = cleanStringList(item.types, { max: 20, maxLen: 40, lower: true });
    const resources = cleanStringList(item.resources, { max: 20, maxLen: 40, lower: true });
    const manifestPrefixes = manifestIdPrefixes(item);
    const streamRaw = item.stream && typeof item.stream === 'object' ? item.stream : {};
    const streamTypesRaw = Array.isArray(streamRaw.types) && streamRaw.types.length ? streamRaw.types : types;
    const streamTypes = cleanStringList(streamTypesRaw, { max: 20, maxLen: 40, lower: true });
    // Older stored rows only carry manifest-level `idPrefixes`. Without this fallback
    // an IMDb-only addon repairs to `[]` (= match every prefix) and receives TMDB ids.
    const streamIdPrefixes = Array.isArray(streamRaw.idPrefixes)
      ? cleanStringList(streamRaw.idPrefixes, { max: 40, maxLen: 40 })
      : manifestPrefixes;
    const catalogRaw = item.catalog && typeof item.catalog === 'object' ? item.catalog : {};
    const catalogTypesRaw = Array.isArray(catalogRaw.types) && catalogRaw.types.length ? catalogRaw.types : types;
    const catalogTypes = cleanStringList(catalogTypesRaw, { max: 20, maxLen: 40, lower: true });
    const catalogIdPrefixes = Array.isArray(catalogRaw.idPrefixes)
      ? cleanStringList(catalogRaw.idPrefixes, { max: 40, maxLen: 40 })
      : manifestPrefixes;
    const hints = item.behaviorHints && typeof item.behaviorHints === 'object' ? item.behaviorHints : {};
    const catalogs = [];
    for (const cat of Array.isArray(item.catalogs) ? item.catalogs : []) {
      if (catalogs.length >= STREMIO_MAX_CATALOGS_PER_ADDON) break;
      if (!cat || typeof cat !== 'object') continue;
      const type = cleanText(cat.type, 20).toLowerCase();
      const cid = cleanText(cat.id, 120);
      if (!SUPPORTED_CATALOG_TYPES.has(type) || !cid || !catalogTypes.includes(type)) continue;
      // Repair extras from the stored row (or a raw manifest-shaped row) so rows
      // stored before extras were persisted regain genre/pagination support.
      const stored = normalizeCatalogExtras({
        extra: Array.isArray(cat.extras) && cat.extras.length ? cat.extras : cat.extra,
        extraRequired: cat.extraRequired,
      });
      const genreExtra = stored.extras.find((e) => e.name === 'genre');
      const genreDefault = genreExtra?.default || '';
      catalogs.push({
        type,
        id: cid,
        name: cleanText(cat.name, 80) || cid,
        // Repair older stored rows and tolerate raw `extra`/`extraRequired` arrays.
        requiredExtra: cat.requiredExtra === true || catalogNeedsExtra(cat),
        extras: stored.extras,
        unsupportedRequired:
          cat.unsupportedRequired === true || stored.unsupportedRequired,
        requiresGenre: cat.requiresGenre === true || Boolean(genreExtra?.required),
        genreOptions: genreExtra?.options?.length ? genreExtra.options : [],
        ...(genreDefault ? { genreDefault } : {}),
      });
    }
    out.push({
      url,
      base: baseFromManifestUrl(url),
      id,
      name,
      version: cleanText(item.version, 40),
      description: cleanMultiline(item.description, 400),
      logo: httpsUrlOnly(item.logo),
      types,
      resources,
      stream: { types: streamTypes, idPrefixes: streamIdPrefixes },
      catalog: { types: catalogTypes, idPrefixes: catalogIdPrefixes },
      behaviorHints: {
        configurable: hints.configurable === true,
        configurationRequired: hints.configurationRequired === true,
      },
      catalogs,
      enabled: item.enabled === true,
    });
    seen.add(url);
    if (out.length >= STREMIO_MAX_ADDONS) break;
  }
  return out;
}

/**
 * Addons that may actually be used: the master switch must be on and each addon must be
 * explicitly enabled. New and previously stored addons default to disabled.
 */
export function activeStremioAddons(value, masterEnabled = false) {
  if (masterEnabled !== true) return [];
  return cleanStoredAddons(value).filter((addon) => addon.enabled === true);
}

/* ---------------------------------- matching ---------------------------------- */

/** Favorite-compatible provider id (`[a-z0-9][a-z0-9._-]{0,63}`) derived from the addon base URL.
 *  Case-preserved hashing (L32): paths differing only by case are different addons. */
export function stremioProviderId(addon) {
  const raw = typeof addon === 'string' ? addon : addon?.base || addon?.url || '';
  const text = String(raw || '').trim().replace(/\/+$/, '');
  return `stremio-${fnv1a(text)}`;
}

function idPrefixesMatch(idPrefixes, baseId) {
  if (!Array.isArray(idPrefixes) || idPrefixes.length === 0) return true;
  return idPrefixes.some((prefix) => typeof prefix === 'string' && prefix && baseId.startsWith(prefix));
}

export function addonSupportsStream(addon, type, baseId) {
  if (!addon || typeof addon !== 'object') return false;
  const resources = Array.isArray(addon.resources) ? addon.resources : [];
  if (!resources.includes('stream')) return false;
  const stream = addon.stream && typeof addon.stream === 'object' ? addon.stream : {};
  const types = Array.isArray(stream.types) ? stream.types : Array.isArray(addon.types) ? addon.types : [];
  if (!types.includes(type)) return false;
  return idPrefixesMatch(stream.idPrefixes, baseId);
}

/**
 * Plans one stream request per eligible addon. Each matched addon gets its own
 * `streamBaseId`/`streamId` (IMDb `tt...` preferred, falling back to `tmdb:<id>` per addon) so
 * an IMDb-only addon and a TMDB-only addon can both answer; the top-level `baseId`/`id`
 * remain the preferred candidate for callers that only need one id.
 */
export function planStremioStreams(addons, { type, imdbId = '', tmdbId = null, season = null, episode = null } = {}) {
  const list = cleanStoredAddons(addons);
  if (!list.length) return null;
  if (type !== 'movie' && type !== 'series') return null;
  const isSeries = type === 'series';
  if (isSeries) {
    const s = Number(season);
    const e = Number(episode);
    if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e < 1) return null;
  }
  const imdb = IMDB_ID_RE.test(String(imdbId || '').trim()) ? String(imdbId).trim() : '';
  const tm = Number(tmdbId);
  const tmdb = Number.isInteger(tm) && tm > 0 ? tm : null;
  const candidates = [];
  if (imdb) candidates.push(imdb);
  if (tmdb) candidates.push(`tmdb:${tmdb}`);
  if (!candidates.length) return null;

  const addonsWithIds = [];
  for (const addon of list) {
    const streamBaseId = candidates.find((candidate) => addonSupportsStream(addon, type, candidate));
    if (!streamBaseId) continue;
    // Some addons advertise several id prefixes but only answer for one of them
    // (e.g. Unified Streams returns no series streams for `tt...:1:1` yet answers
    // `tmdb:...:1:1`). Keep the other supported candidates as ordered fallbacks:
    // fetchStreamsFromAddon tries them only when the preferred id yields nothing.
    const streamAltIds = candidates
      .filter((candidate) => candidate !== streamBaseId && addonSupportsStream(addon, type, candidate))
      .map((candidate) => (isSeries ? `${candidate}:${Number(season)}:${Number(episode)}` : candidate));
    addonsWithIds.push({
      ...addon,
      streamBaseId,
      streamId: isSeries ? `${streamBaseId}:${Number(season)}:${Number(episode)}` : streamBaseId,
      streamAltIds,
    });
  }
  if (!addonsWithIds.length) return null;
  const chosen =
    candidates.find((candidate) => addonsWithIds.some((addon) => addon.streamBaseId === candidate)) ||
    addonsWithIds[0].streamBaseId;
  return {
    type,
    baseId: chosen,
    id: isSeries ? `${chosen}:${Number(season)}:${Number(episode)}` : chosen,
    addons: addonsWithIds,
  };
}

function addonResourceUrl(base, segments) {
  const root = String(base || '').replace(/\/+$/, '');
  const q = root.indexOf('?');
  const pathRoot = q >= 0 ? root.slice(0, q) : root;
  const query = q >= 0 ? root.slice(q) : '';
  return `${pathRoot}${segments}${query}`;
}

export function streamUrl(base, type, id) {
  // Keep ':' separators readable for Stremio ids like `tmdb:550` and `tt0944947:1:1`.
  const idPath = String(id || '')
    .split(':')
    .map((part) => encodeURIComponent(part))
    .join(':');
  return addonResourceUrl(base, `/stream/${encodeURIComponent(type)}/${idPath}.json`);
}

export function catalogUrl(base, type, catalogId) {
  return addonResourceUrl(base, `/catalog/${encodeURIComponent(type)}/${encodeURIComponent(catalogId)}.json`);
}

/**
 * Builds a catalog URL with Stremio path extras (`/catalog/<type>/<id>/<k>=<v>&… .json`).
 * Only `genre`, `search` and `skip` are emitted; values are trimmed/bounded and
 * each pair is encoded as `encodeURIComponent(key)=encodeURIComponent(value)`,
 * joined with `&` — the shape Cinemeta and other addons parse.
 */
export function catalogUrlWithExtras(base, type, catalogId, extras = {}) {
  const pairs = [];
  const genre = typeof extras?.genre === 'string' ? extras.genre.trim().slice(0, 80) : '';
  if (genre) pairs.push(['genre', genre]);
  const search = typeof extras?.search === 'string' ? extras.search.trim().replace(/\s+/g, ' ').slice(0, 120) : '';
  if (search) pairs.push(['search', search]);
  const skip = Number(extras?.skip);
  if (Number.isInteger(skip) && skip > 0) pairs.push(['skip', String(Math.min(skip, 100000))]);
  if (!pairs.length) return catalogUrl(base, type, catalogId);
  const extraPath = pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  return addonResourceUrl(
    base,
    `/catalog/${encodeURIComponent(type)}/${encodeURIComponent(catalogId)}/${extraPath}.json`,
  );
}

export function metaUrl(base, type, id) {
  const idPath = String(id || '').split(':').map((part) => encodeURIComponent(part)).join(':');
  return addonResourceUrl(base, `/meta/${encodeURIComponent(type)}/${idPath}.json`);
}

// Generic Stremio ids Reelraid cannot match locally (`mal:21`, `kitsu:123`, `tvdb:789`…).
const GENERIC_ID_RE = /^[a-z][a-z0-9-]*:\d+$/i;

/** True for ids with a namespace prefix that are neither IMDb (`tt…`) nor TMDB (`tmdb:…`). */
export function isGenericStremioId(id) {
  const text = String(id || '').trim();
  if (!text || IMDB_ID_RE.test(text) || /^tmdb:\d+$/i.test(text)) return false;
  return GENERIC_ID_RE.test(text);
}

/* ------------------------------ playable filtering ------------------------------ */

function kindFromExtensionName(value) {
  const name = String(value || '').trim().replace(/^[\s"']+|[\s"']+$/g, '');
  if (!name) return null;
  const segment = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1);
  const dot = segment.lastIndexOf('.');
  return dot >= 0 ? MEDIA_EXTENSIONS.get(segment.slice(dot).toLowerCase()) || null : null;
}

function fileExtension(value) {
  const name = String(value || '').trim().replace(/^[\s"']+|[\s"']+$/g, '');
  const segment = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1);
  const dot = segment.lastIndexOf('.');
  return dot >= 0 ? segment.slice(dot).toLowerCase() : '';
}

function dispositionFilename(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  const m = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(value);
  let name = m ? m[1] : value;
  try {
    name = decodeURIComponent(name);
  } catch {
    /* keep the raw filename */
  }
  return name.trim().replace(/^[\s"']+|[\s"']+$/g, '');
}

/** S3/R2 presigned URLs can carry the real filename or media type in query parameters. */
function queryMediaKind(url) {
  let disposition = '';
  let contentType = '';
  for (const [key, value] of url.searchParams) {
    const lower = key.toLowerCase();
    if (!disposition && lower === 'response-content-disposition') disposition = value;
    else if (!contentType && lower === 'response-content-type') contentType = value;
  }
  if (disposition) {
    const kind = kindFromExtensionName(dispositionFilename(disposition));
    if (kind) return kind;
  }
  if (contentType) {
    const kind = MEDIA_CONTENT_TYPES.get(contentType.split(';')[0].trim().toLowerCase());
    if (kind) return kind;
  }
  return null;
}

/**
 * True when a URL explicitly names a known non-playable file type (`.flv`, `.zip`,
 * `.avi`…), either in its path or in S3 response-content-* metadata. Unknown
 * extensions and extensionless URLs return false so they can be probed.
 */
export function isUnsupportedMediaUrl(raw) {
  const url = parseAllowedUrl(typeof raw === 'string' ? raw : '', { allowLocalHttp: true });
  if (!url) return false;
  const pathExt = fileExtension(url.pathname);
  if (pathExt) {
    if (UNSUPPORTED_EXTENSIONS.has(pathExt)) return true;
    // A recognized media path wins over conflicting query metadata, matching classifyMediaUrl.
    if (MEDIA_EXTENSIONS.has(pathExt)) return false;
  }
  for (const [key, value] of url.searchParams) {
    const lower = key.toLowerCase();
    if (lower === 'response-content-disposition') {
      const ext = fileExtension(dispositionFilename(value));
      if (ext && UNSUPPORTED_EXTENSIONS.has(ext)) return true;
    } else if (lower === 'response-content-type') {
      const ct = value.split(';')[0].trim().toLowerCase();
      if (UNSUPPORTED_CONTENT_TYPES.has(ct)) return true;
    }
  }
  return false;
}

/** Classifies a direct stream URL as browser-playable HLS/DASH/MP4/WebM/MKV/MOV, or null. */
export function classifyMediaUrl(raw, options = {}) {
  const url = parseAllowedUrl(typeof raw === 'string' ? raw : '', { allowLocalHttp: true });
  if (!url) return null;
  const path = url.pathname.toLowerCase();
  const segment = path.slice(path.lastIndexOf('/') + 1);
  const dot = segment.lastIndexOf('.');
  if (dot >= 0) {
    const kind = MEDIA_EXTENSIONS.get(segment.slice(dot));
    if (kind) return { url: url.href, kind };
  }
  const queryKind = queryMediaKind(url);
  if (queryKind) return { url: url.href, kind: queryKind };
  if (dot >= 0) return null;
  const pathHints = options?.pathHints !== false;
  if (pathHints && HLS_PATH_HINT.test(path)) return { url: url.href, kind: 'hls' };
  return null;
}

/**
 * Recognizes known redirect/file pages that the server can resolve into direct media:
 * PenguPlay `/play/<token>`, PixelDrain `/api/file/<id>`, HubCloud `/drive|file/...`,
 * HubDrive `/file/...`, FshareTV `/api/media/<token>`, Cno `/api/s/<n>/<type>/<id>` and
 * Workers `/d/<token>` download gates.
 */
export function classifyResolvableUrl(raw) {
  const url = parseAllowedUrl(typeof raw === 'string' ? raw : '', { allowLocalHttp: true });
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

/** Keeps only the provider request headers the proxy accepts, stripping control characters. */
export function sanitizeStreamHeaders(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [key, value] of Object.entries(input)) {
    const canonical = UPSTREAM_HEADER_NAMES.get(String(key).toLowerCase());
    if (!canonical || typeof value !== 'string') continue;
    const clean = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 600);
    if (clean) out[canonical] = clean;
  }
  return out;
}

export function detectQuality(text) {
  const s = String(text || '');
  const match = s.match(/\b(2160p|1440p|1080p|720p|576p|480p|360p|240p)\b/i);
  if (match) return match[1].toLowerCase();
  if (/\b(?:4k|uhd)\b/i.test(s)) return '2160p';
  return 'Auto';
}

function streamLabel(stream) {
  const name = cleanText(stream?.name, 80);
  const title = cleanText(stream?.title, 90);
  const description = cleanText(stream?.description, 100);
  let secondary = title || description;
  if (secondary && name && secondary.toLowerCase() === name.toLowerCase()) secondary = '';
  if (secondary && !name) return secondary.slice(0, 110);
  if (secondary && name && primaryIncludes(name, secondary)) return name;
  return [name, secondary].filter(Boolean).join(' — ').slice(0, 110) || 'Stream';
}

function primaryIncludes(primary, secondary) {
  return primary.toLowerCase().includes(secondary.toLowerCase());
}

/**
 * Converts one Stremio stream into a Reelraid source, or null when the link is malformed or
 * explicitly unsupported (torrents, external links, YouTube ids, `.flv`/`.zip`/`.avi`…).
 * Known direct media keeps its kind; known pages and unknown/extensionless URLs are marked
 * `needsResolve` and probed/signed during enrichment. `behaviorHints.notWebReady` is ignored
 * on purpose: proxied HLS links are still playable. Provider request headers are kept for the
 * proxy.
 */
export function sourceFromStream(stream, addon) {
  if (!stream || typeof stream !== 'object' || Array.isArray(stream)) return null;
  if (!addon || typeof addon !== 'object') return null;
  if (typeof stream.url !== 'string' || !stream.url.trim()) return null;
  const parsed = parseAllowedUrl(stream.url, { allowLocalHttp: true });
  if (!parsed || isUnsupportedMediaUrl(stream.url)) return null;
  const knownPage = classifyResolvableUrl(stream.url);
  const media = classifyMediaUrl(stream.url, { pathHints: !knownPage });
  // Unknown extensions and extensionless links are kept for server-side probing.
  const page = knownPage || (media ? null : { url: parsed.href, resolver: 'probe' });
  const target = media || page;
  if (!target) return null;
  const providerId = stremioProviderId(addon);
  const providerName = cleanText(addon.name, 80) || 'Stremio addon';
  const quality = detectQuality([stream.name, stream.title, stream.description].map((v) => cleanText(v, 200)).join(' '));
  const subtitles = sanitizeStreamSubtitles(stream.subtitles);
  return {
    id: `stremio:${providerId.slice('stremio-'.length)}:${fnv1a(target.url)}`,
    providerId,
    providerName,
    mode: 'direct',
    kind: media ? media.kind : 'page',
    label: streamLabel(stream),
    quality,
    language: '',
    subtitleLanguages: subtitles.map((s) => s.lang).filter(Boolean),
    ...(subtitles.length ? { subtitles } : {}),
    url: target.url,
    origin: 'stremio',
    needsResolve: !media,
    ...(page ? { resolver: page.resolver } : {}),
    headers: sanitizeStreamHeaders(stream.behaviorHints?.proxyHeaders?.request),
  };
}

/** Converts a stream payload, deduplicating URLs against `seenUrls` and within the addon. */
export function extractPlayableSources(payload, addon, options = {}) {
  const streams = Array.isArray(payload?.streams) ? payload.streams : [];
  const seen = options.seenUrls instanceof Set ? options.seenUrls : new Set();
  const maxStreams = Number.isInteger(options.maxStreams) ? options.maxStreams : STREMIO_MAX_STREAMS_PER_ADDON;
  // The scan cap bounds every inspected entry, including rejected torrents/invalid links and
  // duplicates, so a payload full of unplayable entries still has a hard work bound.
  const maxScan = Number.isInteger(options.maxScan) ? options.maxScan : STREMIO_MAX_STREAM_SCAN;
  const sources = [];
  let scanned = 0;
  let rejected = 0;
  for (const stream of streams) {
    if (sources.length >= maxStreams || scanned >= maxScan) break;
    scanned += 1;
    const source = sourceFromStream(stream, addon);
    if (!source || seen.has(source.url)) {
      rejected += 1;
      continue;
    }
    seen.add(source.url);
    sources.push(source);
  }
  return { sources, scanned, rejected, truncated: streams.length > scanned };
}

/* ---------------------------------- fetching ---------------------------------- */

/** AbortSignal that follows every input signal (AbortSignal.any with a manual fallback). */
export function anySignal(signals) {
  const list = (Array.isArray(signals) ? signals : [signals]).filter(Boolean);
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  const controller = new AbortController();
  const cleanups = [];
  const abortFrom = (source) => {
    for (const off of cleanups) off();
    if (!controller.signal.aborted) controller.abort(source?.reason);
  };
  for (const source of list) {
    if (source.aborted) {
      abortFrom(source);
      return controller.signal;
    }
    const onAbort = () => abortFrom(source);
    source.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => source.removeEventListener('abort', onAbort));
  }
  return controller.signal;
}

/** Reads a fetch Response body up to `maxBytes` and parses it as JSON. */
export async function readJsonCapped(res, maxBytes = STREMIO_STREAM_BODY_LIMIT) {
  const declaredHeader = res?.headers?.get?.('content-length');
  const declared = declaredHeader !== null && declaredHeader !== undefined ? Number(declaredHeader) : NaN;
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await res.body?.cancel?.();
    } catch {
      /* body already closed or locked */
    }
    throw new StremioFetchError('Addon response is too large.', 'too_large');
  }

  let text = '';
  let total = 0;
  const body = res?.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value));
        total += chunk.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            /* stream already closed */
          }
          throw new StremioFetchError('Addon response is too large.', 'too_large');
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
  } else {
    // Legacy/fake responses without getReader: res.text() buffers the whole
    // body before any size check is possible. The declared-length pre-check
    // above is the only guard here (L40); streaming responses never hit this.
    text = typeof res?.text === 'function' ? await res.text() : '';
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new StremioFetchError('Addon response is too large.', 'too_large');
    }
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new StremioFetchError('Addon did not return valid JSON.', 'bad_json');
  }
}

function retryCacheBustedUrl(url, attempt) {
  // Some CDNs/browsers briefly hold a failed CORS/network response; a unique query avoids it.
  const stamp = `${attempt}-${Date.now()}`;
  try {
    const parsed = new URL(url);
    parsed.searchParams.set('_rr_retry', stamp);
    return parsed.href;
  } catch {
    return `${url}${url.includes('?') ? '&' : '?'}_rr_retry=${stamp}`;
  }
}

function delayWithSignal(ms, signal) {
  const wait = Math.max(0, Number(ms) || 0);
  if (!wait) {
    if (signal?.aborted) return Promise.reject(signal.reason || new Error('Aborted'));
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('Aborted'));
      return;
    }
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      fn(value);
    };
    const timer = setTimeout(() => finish(resolve), wait);
    const onAbort = () => finish(reject, signal?.reason || new Error('Aborted'));
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function mapAddonFetchFailure(err, externalSignal, combinedSignal) {
  if (externalSignal?.aborted) {
    if (externalSignal.reason === 'stremio-timeout') {
      return new StremioFetchError('Timed out waiting for the addon.', 'timeout');
    }
    return new StremioFetchError('Request cancelled.', 'aborted', { aborted: true });
  }
  if (combinedSignal?.aborted || err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return new StremioFetchError('Addon request timed out.', 'timeout');
  }
  return new StremioFetchError('Could not reach the addon — offline, CORS-blocked, or unreachable.', 'network');
}

async function fetchAddonJson(
  url,
  {
    signal,
    timeoutMs = 0,
    maxBytes = STREMIO_STREAM_BODY_LIMIT,
    fetchImpl,
    retryDelaysMs = STREMIO_FETCH_RETRY_DELAYS_MS,
  } = {},
) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new StremioFetchError('Fetch is not available in this browser.', 'network');
  // Pre-aborted signals must not execute fetches (signal-ignoring fetch impls
  // would otherwise return ok results for a cancelled operation).
  if (signal?.aborted) throw mapAddonFetchFailure(new Error('Aborted'), signal, signal);
  const signals = [];
  if (signal) signals.push(signal);
  if (timeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    signals.push(AbortSignal.timeout(timeoutMs));
  }
  const combined = anySignal(signals);
  const delays = Array.isArray(retryDelaysMs)
    ? retryDelaysMs.slice(0, STREMIO_FETCH_ATTEMPTS - 1)
    : Array.from(STREMIO_FETCH_RETRY_DELAYS_MS);
  let res;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (combined?.aborted) throw mapAddonFetchFailure(new Error('Aborted'), signal, combined);
    const attemptUrl = attempt === 0 ? url : retryCacheBustedUrl(url, attempt);
    try {
      res = await doFetch(attemptUrl, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'follow',
        signal: combined,
      });
      break;
    } catch (err) {
      const mapped = mapAddonFetchFailure(err, signal, combined);
      if (mapped.code !== 'network' || attempt >= delays.length) throw mapped;
      try {
        await delayWithSignal(delays[attempt], combined);
      } catch (waitErr) {
        throw mapAddonFetchFailure(waitErr, signal, combined);
      }
    }
  }
  if (signal?.aborted || combined?.aborted) {
    try { await res?.body?.cancel?.(); } catch { /* ignore */ }
    throw mapAddonFetchFailure(new Error('Aborted'), signal, combined);
  }
  if (!res || !res.ok) {
    try {
      await res?.body?.cancel?.();
    } catch {
      /* body already consumed */
    }
    throw new StremioFetchError(`Addon answered HTTP ${res?.status ?? 'error'}.`, 'http');
  }
  try {
    const payload = await readJsonCapped(res, maxBytes);
    if (signal?.aborted || combined?.aborted) {
      throw mapAddonFetchFailure(new Error('Aborted'), signal, combined);
    }
    return payload;
  } catch (err) {
    if (err instanceof StremioFetchError) throw err;
    throw mapAddonFetchFailure(err, signal, combined);
  }
}

/** Fetches and validates an addon manifest from its URL. */
export async function fetchManifest(
  inputUrl,
  { signal, fetchImpl, timeoutMs = STREMIO_MANIFEST_TIMEOUT_MS, retryDelaysMs } = {},
) {
  const url = normalizeManifestUrl(inputUrl);
  if (!url) throw new StremioFetchError('Enter a valid https:// addon manifest URL.', 'bad_url');
  const raw = await fetchAddonJson(url, {
    signal,
    timeoutMs,
    maxBytes: STREMIO_MANIFEST_BODY_LIMIT,
    fetchImpl,
    retryDelaysMs,
  });
  return normalizeManifest(raw, url);
}

/**
 * Fetches one source addon's streams in the viewer's browser. Never throws for network,
 * HTTP, size, JSON or abort failures — returns `{ ok: false, error, code, aborted }`.
 *
 * `altIds` (usually `streamAltIds` from planStremioStreams) name the same title under the
 * addon's other supported id prefix. They are tried in order only while earlier attempts
 * succeed with zero playable sources, sharing the caller's signal/deadline and dedupe set,
 * so an addon that ignores its IMDb id for series still answers via its TMDB id.
 */
export async function fetchStreamsFromAddon(
  addon,
  {
    type,
    id,
    altIds,
    signal,
    fetchImpl,
    maxBytes,
    maxStreams,
    seenUrls,
    retryDelaysMs,
    timeoutMs = STREMIO_CATALOG_TIMEOUT_MS,
  } = {},
) {
  if (!addon || typeof addon !== 'object' || !addon.base) {
    return { ok: false, error: 'Addon is missing a base URL.', code: 'bad_addon' };
  }
  const ids = [id, ...(Array.isArray(altIds) ? altIds : [])].filter(
    (candidate, index, all) =>
      typeof candidate === 'string' && candidate.trim() !== '' && all.indexOf(candidate) === index,
  );
  const fetchOne = async (oneId) => {
    const url = streamUrl(addon.base, type, oneId);
    try {
      const payload = await fetchAddonJson(url, {
        signal,
        timeoutMs,
        maxBytes: maxBytes ?? STREMIO_STREAM_BODY_LIMIT,
        fetchImpl,
        retryDelaysMs,
      });
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { ok: false, error: 'Addon returned an unexpected payload.', code: 'bad_payload' };
      }
      if (payload.streams !== undefined && !Array.isArray(payload.streams)) {
        return { ok: false, error: 'Addon returned an unexpected payload.', code: 'bad_payload' };
      }
      const extracted = extractPlayableSources(payload, addon, { seenUrls, maxStreams });
      return { ok: true, addonId: addon.id, addonName: addon.name, ...extracted };
    } catch (err) {
      if (signal?.aborted && signal.reason === 'stremio-timeout') {
        return { ok: false, aborted: false, error: 'Timed out waiting for the addon.', code: 'timeout' };
      }
      if (err?.aborted || err?.code === 'aborted' || signal?.aborted) {
        return { ok: false, aborted: true, error: 'Cancelled.', code: 'aborted' };
      }
      return {
        ok: false,
        error: err?.message || 'Addon request failed.',
        code: err?.code || 'error',
        aborted: false,
      };
    }
  };

  let firstError = null;
  let emptyOk = null;
  for (const oneId of ids) {
    if (signal?.aborted) {
      // Caller deadline/cancel owns the outcome; surface it via the usual mapping.
      return fetchOne(oneId);
    }
    const res = await fetchOne(oneId);
    if (res.ok) {
      if (res.sources.length) return res;
      if (!emptyOk) emptyOk = res;
      continue;
    }
    if (res.aborted || res.code === 'timeout' || res.code === 'aborted') return res;
    if (!firstError) firstError = res;
  }
  // An answered-but-empty addon is a firmer result than a later id failing outright.
  return emptyOk || firstError || { ok: true, addonId: addon.id, addonName: addon.name, sources: [], scanned: 0, rejected: 0, truncated: false };
}

/* ------------------------------ link enrichment ------------------------------ */

export const MAX_PROXY_URL_LENGTH = 32768; // /api/proxy?t= + server token cap (24576) with headroom

function isEnrichedProxyUrl(raw) {
  // Relative same-origin token URL only: no host, extra params, fragment or percent escapes.
  return (
    typeof raw === 'string' &&
    raw.length <= MAX_PROXY_URL_LENGTH &&
    /^\/api\/proxy\?t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(raw)
  );
}

function enrichmentErrorForAbort(signal) {
  if (signal?.reason === 'stremio-timeout') {
    return new StremioFetchError('Timed out preparing the stream links.', 'timeout');
  }
  return new StremioFetchError('Request cancelled.', 'aborted', { aborted: true });
}

async function postStremioBatch(items, { signal, fetchImpl, endpoint }) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new StremioFetchError('Fetch is not available in this browser.', 'network');
  }
  if (signal?.aborted) throw enrichmentErrorForAbort(signal);
  let res;
  try {
    res = await doFetch(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ items }),
      signal,
    });
  } catch (err) {
    if (signal?.aborted) throw enrichmentErrorForAbort(signal);
    if (err?.name === 'TimeoutError') {
      throw new StremioFetchError('Timed out preparing the stream links.', 'timeout');
    }
    throw new StremioFetchError('Could not reach the stream link service.', 'network');
  }
  if (!res || !res.ok) {
    try {
      await res?.body?.cancel?.();
    } catch {
      /* body already consumed */
    }
    throw new StremioFetchError(
      `Stream link service answered HTTP ${res?.status ?? 'error'}.`,
      'http',
    );
  }
  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new StremioFetchError('Stream link service returned invalid JSON.', 'bad_json');
  }
  if (!payload || !Array.isArray(payload.results) || payload.results.length !== items.length) {
    throw new StremioFetchError('Stream link service returned an unexpected response.', 'bad_response');
  }
  return payload.results;
}

async function postStremioBatches(bodies, { signal, fetchImpl, endpoint }) {
  const responses = new Array(bodies.length);
  const abort = new AbortController();
  const requestSignal = signal ? anySignal([signal, abort.signal]) : abort.signal;
  let next = 0;
  let fatalFailure = null;
  let batchFailure = null;
  let succeeded = 0;
  const worker = async () => {
    for (;;) {
      if (signal?.aborted) return;
      const index = next;
      next += 1;
      if (index >= bodies.length) return;
      try {
        responses[index] = await postStremioBatch(bodies[index], {
          signal: requestSignal,
          fetchImpl,
          endpoint,
        });
        succeeded += 1;
      } catch (err) {
        // Caller abort/timeout cancels everything; one batch's HTTP/network failure
        // must not drop sources another batch already prepared successfully.
        if (signal?.aborted || err?.code === 'timeout' || err?.code === 'aborted') {
          if (!fatalFailure) {
            fatalFailure = signal?.aborted ? enrichmentErrorForAbort(signal) : err;
            abort.abort('stremio-batch-failed');
          }
          return;
        }
        if (!batchFailure) batchFailure = err;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(STREMIO_ENRICH_CONCURRENCY, bodies.length) }, () => worker()),
  );
  // Deadline timeout (not user cancel/reload): keep batches that already
  // succeeded as partial results instead of discarding every prepared link.
  const isTimeoutAbort =
    signal?.aborted && signal.reason === 'stremio-timeout';
  if (succeeded > 0 && (isTimeoutAbort || fatalFailure?.code === 'timeout')) {
    return { responses, succeeded, failure: isTimeoutAbort ? enrichmentErrorForAbort(signal) : fatalFailure };
  }
  if (!fatalFailure && signal?.aborted) throw enrichmentErrorForAbort(signal);
  if (fatalFailure) throw fatalFailure;
  return { responses, succeeded, failure: batchFailure };
}

/** Keeps only server-signed subtitle proxy URLs for a source, matched by index/lang. */
export function validatedEnrichedSubtitles(src, serverSubtitles) {
  const original = sanitizeStreamSubtitles(src?.subtitles);
  // Fail closed: without a server-signed copy, raw addon subtitle URLs never survive enrichment.
  if (!original.length || !Array.isArray(serverSubtitles)) return [];
  const signed = [];
  for (let i = 0; i < original.length; i++) {
    const entry = serverSubtitles[i];
    if (entry && isEnrichedProxyUrl(entry.url)) {
      // Server 'hls' sidecars have no attach path — drop. 'srt' arrives as
      // converted WebVTT from the s:1 proxy, so normalize its format to vtt.
      if (entry.format === 'hls' || original[i].format === 'hls') continue;
      signed.push({ ...original[i], url: entry.url, format: 'vtt' });
    }
  }
  return signed;
}

/**
 * Turns browser-fetched Stremio sources into playable proxy sources. Direct media links are
 * signed by `POST /api/stremio/proxy`; known pages are resolved there first. Sources are sent in
 * batches of at most 20, failed links are dropped, and surviving sources keep their id/order with
 * `resolvedFrom` pointing at the original stream URL. A server-provided `directUrl` is kept only
 * when it passes the same public HTTPS/loopback URL rules as addon URLs; `manifestProxyUrl` is
 * kept only for HLS/DASH when it is a distinct signed proxy URL. External subtitles are sanitized
 * client-side, signed server-side, and only the signed copies survive.
 */
export async function enrichStremioSources(
  sources,
  { signal, fetchImpl, endpoint = '/api/stremio/proxy' } = {},
) {
  const rawList = Array.isArray(sources) ? sources : [];
  const list = rawList.filter((src) => src && typeof src === 'object' && typeof src.url === 'string' && src.url);
  const invalidCount = rawList.length - list.length;
  if (!list.length) return { ok: true, sources: [], dropped: invalidCount };

  const encoder = new TextEncoder();
  const batches = [];
  const bodies = [];
  let batchSources = [];
  let batchItems = [];
  const flushBatch = () => {
    if (!batchItems.length) return;
    batches.push(batchSources);
    bodies.push(batchItems);
    batchSources = [];
    batchItems = [];
  };
  for (const src of list) {
    const headers = sanitizeStreamHeaders(src.headers);
    const item = {
      url: src.url,
      resolve: src.needsResolve === true,
    };
    if (Object.keys(headers).length) item.headers = headers;
    const subtitles = sanitizeStreamSubtitles(src.subtitles);
    if (subtitles.length) {
      item.subtitles = subtitles.map((s) => ({
        url: s.url,
        ...(s.lang ? { lang: s.lang } : {}),
        ...(s.label ? { label: s.label } : {}),
      }));
    }
    if (batchItems.length >= STREMIO_ENRICH_BATCH_SIZE) flushBatch();
    if (batchItems.length) {
      const candidateBytes = encoder.encode(JSON.stringify({ items: [...batchItems, item] })).length;
      if (candidateBytes > STREMIO_ENRICH_BODY_LIMIT) flushBatch();
    }
    batchSources.push(src);
    batchItems.push(item);
  }
  flushBatch();

  try {
    const { responses, failure: batchFailure } = await postStremioBatches(bodies, {
      signal,
      fetchImpl,
      endpoint,
    });
    const enriched = [];
    let dropped = invalidCount;
    for (let b = 0; b < batches.length; b++) {
      const batch = batches[b];
      const results = responses[b];
      if (!Array.isArray(results)) {
        // Failed batch: its links are dropped, but prepared batches survive.
        dropped += batch.length;
        continue;
      }
      for (let i = 0; i < batch.length; i++) {
        const src = batch[i];
        const item = results[i];
        if (
          !item ||
          item.ok !== true ||
          !MEDIA_KINDS.has(item.kind) ||
          !isEnrichedProxyUrl(item.url)
        ) {
          dropped += 1;
          continue;
        }
        const direct = parseAllowedUrl(item.directUrl);
        const manifestProxy =
          (item.kind === 'hls' || item.kind === 'dash') &&
          isEnrichedProxyUrl(item.manifestProxyUrl) &&
          item.manifestProxyUrl !== item.url
            ? item.manifestProxyUrl
            : '';
        const next = {
          ...src,
          url: item.url,
          kind: item.kind,
          needsResolve: false,
          resolvedFrom: src.url,
        };
        if (direct) next.directUrl = direct.href;
        else delete next.directUrl;
        if (manifestProxy) next.manifestProxyUrl = manifestProxy;
        else delete next.manifestProxyUrl;
        const signedSubtitles = validatedEnrichedSubtitles(src, item.subtitles);
        if (signedSubtitles.length) {
          next.subtitles = signedSubtitles;
          next.subtitleLanguages = signedSubtitles.map((s) => s.lang).filter(Boolean);
        } else {
          delete next.subtitles;
        }
        enriched.push(next);
      }
    }
    if (!enriched.length && batchFailure) throw batchFailure;
    return {
      ok: true,
      sources: enriched,
      dropped,
      ...(batchFailure ? { partialError: batchFailure.message || 'Some stream links could not be prepared.' } : {}),
    };
  } catch (err) {
    const code = err?.code === 'aborted' ? 'aborted' : err?.code || 'error';
    return {
      ok: false,
      sources: [],
      dropped: rawList.length,
      error: err?.message || 'Could not prepare stream links.',
      code,
      aborted: code === 'aborted',
    };
  }
}

/* ---------------------------------- catalogs ---------------------------------- */

/** Normalizes one catalog meta into a card-ready item that can be resolved server-side. */
export function catalogMeta(raw, fallbackType = 'movie') {
  if (!raw || typeof raw !== 'object') return null;
  const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
  const type =
    rawType === 'series' || rawType === 'anime.series'
      ? 'series'
      : rawType === 'movie' || rawType === 'anime.movie'
        ? 'movie'
        : fallbackType === 'series' || fallbackType === 'anime.series'
          ? 'series'
          : 'movie';
  const id = cleanText(raw.id, 120);
  const name = cleanText(raw.name || raw.title, 140);
  if (!name) return null;
  let imdbId = IMDB_ID_RE.test(id) ? id : '';
  if (!imdbId) {
    for (const candidate of [raw.imdb_id, raw.imdbId, raw._imdbId]) {
      const value = String(candidate || '').trim();
      if (IMDB_ID_RE.test(value)) {
        imdbId = value;
        break;
      }
    }
  }
  let tmdbId = null;
  const fromId = /^tmdb:(\d+)$/.exec(id);
  const safeTmdb = (v) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : null;
  };
  if (fromId) tmdbId = safeTmdb(fromId[1]);
  if (tmdbId === null) {
    // Try each known field; a malformed moviedb_id must not mask a valid tmdb_id (L33).
    for (const candidate of [raw.moviedb_id, raw.tmdb_id, raw.tmdbId, raw._tmdbId]) {
      tmdbId = safeTmdb(candidate);
      if (tmdbId !== null) break;
      const m = /^tmdb:(\d+)$/.exec(String(candidate ?? ''));
      if (m) {
        tmdbId = safeTmdb(m[1]);
        if (tmdbId !== null) break;
      }
    }
  }
  if (!id && !imdbId && !tmdbId) return null;
  const yearMatch = /\b((?:19|20)\d{2})\b/.exec(String(raw.releaseInfo ?? raw.release_info ?? raw.year ?? ''));
  const year = yearMatch ? Number(yearMatch[1]) : null;
  const poster = httpsUrlOnly(raw.poster) || `/api/art/poster/${encodeURIComponent(name)}.svg`;
  const ratingRaw = Number(raw.imdbRating ?? raw.rating);
  const rating = Number.isFinite(ratingRaw) && ratingRaw > 0 ? ratingRaw : 0;
  // Generic namespaced ids (mal:/kitsu:/tvdb:) cannot be matched locally yet,
  // but are kept so the card can try addon meta / server tvdb resolution.
  const genericId = !imdbId && tmdbId === null && isGenericStremioId(id) ? id : '';
  return {
    key: `${type}:${id || imdbId || `tmdb:${tmdbId}`}`,
    id,
    type,
    title: name,
    name,
    year,
    poster,
    rating,
    imdbId,
    tmdbId,
    ...(genericId ? { genericId } : {}),
  };
}

function catalogItemsFromPayload(payload, fallbackType) {
  const metas = Array.isArray(payload?.metas) ? payload.metas : [];
  const items = [];
  const seen = new Set();
  for (const raw of metas) {
    if (items.length >= STREMIO_MAX_CATALOG_ITEMS) break;
    const item = catalogMeta(raw, fallbackType);
    if (!item || seen.has(item.key)) continue;
    seen.add(item.key);
    items.push(item);
  }
  return { items, hasMore: payload?.hasMore === true };
}

/**
 * Fetches one catalog page with optional Stremio path extras (`genre`/`search`/`skip`)
 * under a bounded timeout and body cap. Returns `{ ok, items, hasMore, nextSkip }` —
 * `hasMore` comes from the addon payload when present, else from a full page.
 */
export async function fetchCatalogPage(
  addon,
  catalog,
  { signal, fetchImpl, timeoutMs = STREMIO_CATALOG_TIMEOUT_MS, maxBytes, retryDelaysMs, extras } = {},
) {
  if (!addon || typeof addon !== 'object' || !addon.base || !catalog?.id) {
    return { ok: false, error: 'Catalog is missing an addon or id.', code: 'bad_catalog' };
  }
  // Never fetch a catalog bare when it requires extras Reelraid cannot supply.
  if (catalog.unsupportedRequired) {
    return { ok: false, error: 'Catalog requires parameters Reelraid cannot supply.', code: 'unsupported_catalog' };
  }
  const skip = Number.isInteger(Number(extras?.skip)) && Number(extras.skip) > 0 ? Number(extras.skip) : 0;
  if (catalog.requiresGenre && !(typeof extras?.genre === 'string' && extras.genre.trim())) {
    return { ok: false, error: 'Catalog requires a genre.', code: 'needs_genre' };
  }
  try {
    const url = catalogUrlWithExtras(addon.base, catalog.type, catalog.id, extras || {});
    const payload = await fetchAddonJson(url, {
      signal,
      timeoutMs,
      maxBytes: maxBytes ?? STREMIO_CATALOG_BODY_LIMIT,
      fetchImpl,
      retryDelaysMs,
    });
    const { items, hasMore } = catalogItemsFromPayload(payload, catalogMediaType(catalog.type));
    return { ok: true, items, hasMore: hasMore || items.length >= STREMIO_MAX_CATALOG_ITEMS, nextSkip: skip + items.length };
  } catch (err) {
    return {
      ok: false,
      aborted: Boolean(err?.aborted || err?.code === 'aborted'),
      error: err?.message || 'Catalog request failed.',
      code: err?.code || 'error',
    };
  }
}

/**
 * Fetches full meta for one catalog item from its source addon. Used to extract
 * IMDb/TMDB candidates from generic ids (`mal:`/`kitsu:`/`tvdb:`) that a catalog
 * preview cannot be matched on. Bounded like catalog fetches; never throws.
 */
export async function fetchAddonMeta(addon, type, id, { signal, fetchImpl, timeoutMs = STREMIO_CATALOG_TIMEOUT_MS, maxBytes, retryDelaysMs } = {}) {
  if (!addon || typeof addon !== 'object' || !addon.base || !id) {
    return { ok: false, error: 'Meta is missing an addon or id.', code: 'bad_meta' };
  }
  if (type !== 'movie' && type !== 'series') {
    return { ok: false, error: 'Meta needs movie or series.', code: 'bad_meta' };
  }
  try {
    const payload = await fetchAddonJson(metaUrl(addon.base, type, id), {
      signal,
      timeoutMs,
      maxBytes: maxBytes ?? STREMIO_CATALOG_BODY_LIMIT,
      fetchImpl,
      retryDelaysMs,
    });
    const meta = payload && typeof payload === 'object' ? payload.meta : null;
    if (!meta || typeof meta !== 'object') {
      return { ok: false, error: 'Addon returned no meta for that id.', code: 'bad_payload' };
    }
    return { ok: true, item: catalogMeta(meta, type) };
  } catch (err) {
    return {
      ok: false,
      aborted: Boolean(err?.aborted || err?.code === 'aborted'),
      error: err?.message || 'Meta request failed.',
      code: err?.code || 'error',
    };
  }
}

/** Pickable genre options for a catalog (declared options only; never invented). */
export function catalogGenreOptions(catalog) {
  if (!Array.isArray(catalog?.genreOptions)) return [];
  return cleanCatalogGenreOptions(catalog.genreOptions);
}

export const CATALOG_ALL_GENRE = 'All';

/**
 * Builds the home-row genre menu model from declared options only: a declared
 * `All` option first and selected; otherwise the manifest's default genre (when
 * it matches a real option) or the first declared genre; otherwise no menu.
 * Required catalogs with no declared genres still get a hidden `genre=All`
 * fallback so legacy manifests with no options can request a page.
 */
export function catalogGenreChoices(catalog) {
  const declared = catalogGenreOptions(catalog);
  const allIndex = declared.findIndex((genre) => genre.trim().toLowerCase() === 'all');
  const declaredAll = allIndex >= 0 ? declared[allIndex] : '';
  const genres = declared.filter((_, index) => index !== allIndex).slice(0, CATALOG_EXTRA_MAX_OPTIONS);
  if (declaredAll) {
    return {
      options: [{ value: declaredAll, label: 'All' }, ...genres.map((genre) => ({ value: genre, label: genre }))],
      defaultValue: declaredAll,
    };
  }
  if (genres.length) {
    const extraGenreDefault = Array.isArray(catalog?.extras)
      ? catalog.extras.find((extra) => extra?.name === 'genre')?.default
      : '';
    const rawDefault = cleanText(catalog?.genreDefault || extraGenreDefault || '', 80).toLowerCase();
    const defaultGenre =
      (rawDefault ? genres.find((genre) => genre.toLowerCase() === rawDefault) : '') || genres[0];
    return {
      options: genres.map((genre) => ({ value: genre, label: genre })),
      defaultValue: defaultGenre,
    };
  }
  return catalog?.requiresGenre
    ? { options: [], defaultValue: CATALOG_ALL_GENRE }
    : { options: [], defaultValue: '' };
}

/**
 * Picks home-page catalog rows across active addons that actually declare the `catalog`
 * resource, skipping required-extra catalogs and bounding total rows. Catalog `types` come
 * from the catalog resource summary (idPrefixes do not restrict catalog requests).
 */
export function selectStremioCatalogs(addons) {
  const rows = [];
  for (const addon of cleanStoredAddons(addons)) {
    if (!Array.isArray(addon.resources) || !addon.resources.includes('catalog')) continue;
    const catalogTypes = Array.isArray(addon.catalog?.types) ? addon.catalog.types : addon.types;
    for (const catalog of addon.catalogs) {
      // Skip catalogs that need extras Reelraid cannot supply (e.g. lastVideosIds).
      // A genre-only requirement is NOT skipped here: home attaches the declared
      // All/default/first genre (or the viewer's pick) so rows can render.
      if (catalog.unsupportedRequired) continue;
      if (catalog.requiredExtra && !catalog.requiresGenre) continue;
      if (Array.isArray(catalogTypes) && !catalogTypes.includes(catalog.type)) continue;
      if (rows.length >= STREMIO_MAX_CATALOG_ROWS) return rows;
      rows.push({
        addon,
        catalog,
        title: `${addon.name} · ${catalog.name} · ${catalogTypeLabel(catalog.type)}`,
      });
    }
  }
  return rows;
}
