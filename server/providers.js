import { all, get, run } from './db.js';
import { ApiError, mapWithConcurrency, parseJson, slugify, toInt } from './util.js';
import { sanitizeUpstreamHeaders, signProxyToken } from './auth.js';
import { config } from './config.js';
import { checkStream } from './streamcheck.js';
import { describeEmbedProbe, probeEmbed } from './waf.js';

const ALLOWED_PLACEHOLDERS = new Set(['tmdb', 'imdb', 'season', 'episode', 'type', 'id', 'title']);

/**
 * Free third-party embed players seeded once per database as editable rows.
 * The first 12 URL patterns were opened in headless Chrome from a localhost iframe on 2026-12-27
 * against TMDB 550 / 1399 S1E1 (and re-checked on 693134 for the top five); priorities follow that
 * test order. The captcha-gated batch (v2) was checked the same way on 2026-12-28: AutoEmbed and
 * VixSrc render their captcha in-frame (no frame-blocking headers), MultiEmbed sends
 * X-Frame-Options: SAMEORIGIN so its Cloudflare check can only be solved in a new tab.
 * The v3 batch was checked in headless Chrome on 2026-12-28 against TMDB 550 / 693134 / 94605 /
 * 66732 and series 1399 S2E5: both play HLS with no captcha and allow framing.
 * The v4 batch was checked in headless Chrome on 2026-12-30 against TMDB 550 / 1399 S1E1:
 * the first four play HLS without a captcha and allow framing; VidGold and 1Embed are
 * Turnstile captcha-gated, so they sit after the non-captcha providers in the batch.
 * The v5 batch adds Rive (rivestream.app) from the 2026-12-31 sweep; Cloudflare returns a
 * managed challenge to plain HTTP probes and X-Frame-Options: SAMEORIGIN is set.
 */
const CORE_EMBED_PROVIDERS = [
  {
    id: 'vidfast',
    name: 'VidFast',
    priority: 10,
    movie_url: 'https://vidfast.vc/movie/{tmdb}',
    series_url: 'https://vidfast.vc/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed player, no key. Verified playing movie and series HLS in Chrome.',
  },
  {
    id: 'vidnest',
    name: 'VidNest',
    priority: 20,
    movie_url: 'https://vidnest.fun/movie/{tmdb}',
    series_url: 'https://vidnest.fun/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed player, no key. Verified playing movie and series HLS in Chrome.',
  },
  {
    id: 'vidrift',
    name: 'VidRift',
    priority: 30,
    movie_url: 'https://embed.vidrift.net/embed/movie/{tmdb}',
    series_url: 'https://embed.vidrift.net/embed/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed player, no key. Verified playing movie and episode via MP4/HLS in Chrome.',
  },
  {
    id: 'vidcine',
    name: 'VidCine',
    priority: 40,
    movie_url: 'https://player.vidcine.net/embed/movie/{tmdb}',
    series_url: 'https://player.vidcine.net/embed/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed player, no key. Verified playing movie and series HLS in Chrome.',
  },
  {
    id: 'cinezo',
    name: 'Cinezo',
    priority: 50,
    movie_url: 'https://player.cinezo.live/embed/movie/{tmdb}',
    series_url: 'https://player.cinezo.live/embed/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed player, no key. Verified playing movie and series HLS in Chrome.',
  },
  {
    id: 'vidcore',
    name: 'VidCore',
    priority: 60,
    movie_url: 'https://vidcore.org/embed/movie/{tmdb}',
    series_url: 'https://vidcore.org/embed/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed player, no key. Verified loading movie and series streams in Chrome.',
  },
  {
    id: 'vidy',
    name: 'Vidy',
    priority: 70,
    movie_url: 'https://vidy.st/movie/{tmdb}',
    series_url: 'https://vidy.st/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed player, no key. Verified loading 1080p movie and series HLS in Chrome.',
  },
  {
    id: 'videm',
    name: 'Videm',
    priority: 80,
    movie_url: 'https://videm.cc/embed/movie/{tmdb}',
    series_url: 'https://videm.cc/embed/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed player, no key. Autoplayed movie and series HLS in Chrome.',
  },
  {
    id: 'vidbolt',
    name: 'VidBolt',
    priority: 90,
    movie_url: 'https://vidbolt.xyz/movie/{tmdb}',
    series_url: 'https://vidbolt.xyz/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed player, no key. Play button loads movie and series HLS in Chrome.',
  },
  {
    id: 'vidsrc',
    name: 'VidSrc',
    priority: 100,
    movie_url: 'https://vidsrc.sh/embed/movie/{tmdb}',
    series_url: 'https://vidsrc.sh/embed/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed API; current primary domain is vidsrc.sh (mirrors: vsembed.ru, vsembed.su, vidsrc2.ru, vidsrc.ir, vidsrc.to). Player shows ads.',
  },
  {
    id: 'vidlink',
    name: 'VidLink',
    priority: 110,
    movie_url: 'https://vidlink.pro/movie/{tmdb}',
    series_url: 'https://vidlink.pro/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed player, TMDB ids only. Player loads; some sources are H.265/HEVC and may not play in every browser.',
  },
  {
    id: '2embed',
    name: '2Embed',
    priority: 120,
    movie_url: 'https://www.2embed.cc/embed/{tmdb}',
    series_url: 'https://www.2embed.cc/embedtv/{tmdb}&s={season}&e={episode}',
    note: 'Free embed player, TMDB ids. Player loads; expect a play/ad click before video starts.',
  },
];

/**
 * Captcha-gated free providers added in the v2 seed batch. Kept separate from the original 12 so
 * existing databases pick them up without re-inserting original rows an admin deleted.
 */
const CAPTCHA_EMBED_PROVIDERS = [
  {
    id: 'autoembed',
    name: 'AutoEmbed',
    priority: 130,
    movie_url: 'https://autoembed.me/movie/tmdb/{tmdb}',
    series_url: 'https://autoembed.me/tv/tmdb/{tmdb}-{season}-{episode}',
    note: 'Free embed API, no key, TMDB ids. Shows an interactive rotate-the-circle slider captcha in-frame before play (frame-ancestors *).',
  },
  {
    id: 'vixsrc',
    name: 'VixSrc',
    priority: 140,
    movie_url: 'https://vixsrc.to/movie/{tmdb}',
    series_url: 'https://vixsrc.to/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed player, no key, TMDB ids. Cloudflare Turnstile "Verify you are human" checkbox; framing allowed, solve it in-frame or in a new tab.',
  },
  {
    id: 'multiembed',
    name: 'MultiEmbed',
    priority: 150,
    movie_url: 'https://multiembed.mov/?video_id={tmdb}&tmdb=1',
    series_url: 'https://multiembed.mov/?video_id={tmdb}&tmdb=1&s={season}&e={episode}',
    note: 'Free embed player, TMDB ids (tmdb=1). Cloudflare Turnstile check plus X-Frame-Options: SAMEORIGIN, so solve it in a new tab.',
  },
];

/**
 * Free embed players added in the v3 seed batch (found by sweeping the tmdb-embed-providers list).
 * Both were opened in headless Chrome on 2026-12-28 and played movie + episode HLS without a captcha.
 * VidPrime is where vidsrc.pm redirects; AnyEmbed is where player.smashystream.com redirects, with
 * a "Tap to continue" ad overlay instead of a captcha. Kept in their own batch so existing databases
 * that already ran v1/v2 pick them up without touching earlier rows.
 */
const V3_EMBED_PROVIDERS = [
  {
    id: 'vidprime',
    name: 'VidPrime',
    priority: 160,
    movie_url: 'https://vidprime.top/movie/{tmdb}',
    series_url: 'https://vidprime.top/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed player, no key, TMDB ids. vidsrc.pm redirects here. Plays HLS in Chrome (movie + series), no captcha, framing allowed; one provider source can return 502 for a title while others load.',
  },
  {
    id: 'anyembed',
    name: 'AnyEmbed',
    priority: 170,
    movie_url: 'https://anyembed.xyz/embed/tmdb-movie-{tmdb}',
    series_url: 'https://anyembed.xyz/embed/tmdb-tv-{tmdb}-{season}-{episode}',
    note: 'Free embed player, no key, TMDB ids. player.smashystream.com redirects here. Plays HLS in Chrome (movie + series), no captcha, framing allowed; shows an in-frame "Tap to continue" ad overlay / source list.',
  },
];

/**
 * Free embed players added in the v4 seed batch (2026-12-30 sweep). Non-captcha providers first,
 * then Turnstile-gated ones. Kept in their own batch so existing databases pick them up without
 * touching earlier rows.
 */
const V4_EMBED_PROVIDERS = [
  {
    id: 'cinesrc',
    name: 'CineSRC',
    priority: 180,
    movie_url: 'https://cinesrc.st/embed/movie/{tmdb}',
    series_url: 'https://cinesrc.st/embed/tv/{tmdb}-{season}-{episode}',
    note: 'Free embed player, no key, TMDB ids. Plays 1080p HLS in Chrome (movie + series), no captcha, framing allowed; series path uses dashes.',
  },
  {
    id: 'mappletv',
    name: 'MappleTV',
    priority: 190,
    movie_url: 'https://mapple.rip/watch/movie/{tmdb}?autoPlay=true&theme=%239900ff',
    series_url: 'https://mapple.rip/watch/tv/{tmdb}-{season}-{episode}?nextButton=true&autoPlay=true&theme=%239900ff',
    note: 'Free embed player, no key, TMDB ids. mapple.rip redirects to mapple.fun. Plays HLS in Chrome (movie + series), no captcha, framing allowed; keep %23 encoded in theme.',
  },
  {
    id: 'anthra',
    name: 'Anthra',
    priority: 200,
    movie_url: 'https://player.anthra.to/movie/{tmdb}',
    series_url: 'https://player.anthra.to/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed player, no key, TMDB ids. Plays HLS in Chrome (movie + series), no captcha, frame-ancestors *.',
  },
  {
    id: 'atlantic',
    name: 'Atlantic',
    priority: 210,
    movie_url: 'https://embed.atlantic.st/embed/movie/{tmdb}',
    series_url: 'https://embed.atlantic.st/embed/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed player, no key, TMDB ids. Loads HLS in Chrome (movie + series), no captcha, framing allowed; needs a click before video starts.',
  },
  {
    id: 'vidgold',
    name: 'VidGold',
    priority: 220,
    movie_url: 'https://player.vidgold.net/embed/movie/{tmdb}',
    series_url: 'https://player.vidgold.net/embed/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed player, no key, TMDB ids. Cloudflare Turnstile challenge in-frame; solve it in-frame or in a new tab.',
  },
  {
    id: '1embed',
    name: '1Embed',
    priority: 230,
    movie_url: 'https://1embed.lol/movie/{tmdb}',
    series_url: 'https://1embed.lol/tv/{tmdb}/{season}/{episode}',
    note: 'Free embed player, no key, TMDB ids. Cloudflare Turnstile challenge; frame-ancestors *, solve it in-frame or in a new tab.',
  },
];

/**
 * Free embed player added in the v5 seed batch (2026-12-31): Rive (rivestream.app). Its own
 * batch keeps existing databases from re-inserting rows an admin already edited or deleted.
 */
const V5_EMBED_PROVIDERS = [
  {
    id: 'rive',
    name: 'Rive',
    priority: 240,
    movie_url: 'https://www.rivestream.app/embed?type=movie&id={tmdb}',
    series_url: 'https://www.rivestream.app/embed?type=tv&id={tmdb}&season={season}&episode={episode}',
    note: 'Free embed player, no key, TMDB ids. Cloudflare challenge and X-Frame-Options: SAMEORIGIN on plain probes; open in a new tab if the frame blocks.',
  },
];

export const DEFAULT_EMBED_PROVIDERS = [
  ...CORE_EMBED_PROVIDERS,
  ...CAPTCHA_EMBED_PROVIDERS,
  ...V3_EMBED_PROVIDERS,
  ...V4_EMBED_PROVIDERS,
  ...V5_EMBED_PROVIDERS,
];

// Separate markers let new batches seed into existing databases without reviving deleted rows.
const EMBED_SEED_BATCHES = [
  { marker: 'default_embed_providers_v1', providers: CORE_EMBED_PROVIDERS },
  { marker: 'default_embed_providers_v2', providers: CAPTCHA_EMBED_PROVIDERS },
  { marker: 'default_embed_providers_v3', providers: V3_EMBED_PROVIDERS },
  { marker: 'default_embed_providers_v4', providers: V4_EMBED_PROVIDERS },
  { marker: 'default_embed_providers_v5', providers: V5_EMBED_PROVIDERS },
];

function seedDefaultEmbedProviders() {
  const now = Date.now();
  for (const { marker: markerKey, providers } of EMBED_SEED_BATCHES) {
    const marker = get('SELECT value FROM meta WHERE key = ?', markerKey);
    if (marker) continue;
    for (const p of providers) {
      // OR IGNORE: an admin who already created a provider with this id keeps their version.
      run(
        `INSERT OR IGNORE INTO providers (id, name, kind, enabled, priority, movie_url, series_url, headers, note, created_at, updated_at)
         VALUES (?, ?, 'embed', 1, ?, ?, ?, '{}', ?, ?, ?)`,
        p.id,
        p.name,
        p.priority,
        p.movie_url,
        p.series_url,
        p.note,
        now,
        now,
      );
    }
    run(
      `INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      markerKey,
      String(providers.length),
      now,
    );
  }
}

export function seedProviders() {
  if (config.seedEmbeds) seedDefaultEmbedProviders();
}

function serializeSubtitleLanguages(raw) {
  const parsed = parseJson(raw, []);
  return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string' && x) : [];
}

function serializeProvider(row) {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    enabled: Boolean(row.enabled),
    priority: row.priority,
    movieUrl: row.movie_url || '',
    seriesUrl: row.series_url || '',
    headers: parseJson(row.headers, {}),
    note: row.note || '',
    language: row.language || '',
    subtitleLanguages: serializeSubtitleLanguages(row.subtitle_languages),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listProviders() {
  return all('SELECT * FROM providers ORDER BY priority ASC, name COLLATE NOCASE ASC').map(serializeProvider);
}

/** Public provider list for settings/favorites: enabled rows only, no templates, headers or notes. */
export function listPublicProviders() {
  return all(
    'SELECT id, name, kind, priority, language, subtitle_languages FROM providers WHERE enabled = 1 ORDER BY priority ASC, name COLLATE NOCASE ASC',
  ).map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    priority: row.priority,
    language: row.language || '',
    subtitleLanguages: serializeSubtitleLanguages(row.subtitle_languages),
  }));
}

export function getProvider(id) {
  const row = get('SELECT * FROM providers WHERE id = ?', id);
  return row ? serializeProvider(row) : null;
}

const LANGUAGE_CODE_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/;

function normalizeLanguage(value, label) {
  const code = String(value ?? '').trim().toLowerCase();
  if (!code) return '';
  if (!LANGUAGE_CODE_RE.test(code)) {
    throw new ApiError(400, 'bad_request', `${label} must be a language code like "en", "es" or "pt-br".`);
  }
  return code;
}

function normalizeSubtitleLanguages(value, label) {
  if (value === undefined || value === null || value === '') return [];
  let list = value;
  if (typeof value === 'string') {
    list = value.split(/[,\s]+/).filter(Boolean);
  }
  if (!Array.isArray(list)) {
    throw new ApiError(400, 'bad_request', `${label} must be a comma-separated list of language codes.`);
  }
  const out = [];
  for (const item of list) {
    const code = normalizeLanguage(item, label);
    if (code && !out.includes(code)) out.push(code);
  }
  if (out.length > 32) {
    throw new ApiError(400, 'bad_request', `${label} can list at most 32 languages.`);
  }
  return out;
}

function validateTemplate(template, { label, requiredVars = [] }) {
  if (template === undefined || template === null || template === '') return null;
  const value = String(template).trim();
  if (value.length > 2000) throw new ApiError(400, 'bad_request', `${label}: URL template is too long.`);
  const placeholders = [...value.matchAll(/\{([a-z]+)\}/g)].map((m) => m[1]);
  for (const ph of placeholders) {
    if (!ALLOWED_PLACEHOLDERS.has(ph)) {
      throw new ApiError(400, 'bad_request', `${label}: unknown placeholder {${ph}}. Allowed: ${[...ALLOWED_PLACEHOLDERS].map((p) => `{${p}}`).join(', ')}.`);
    }
  }
  for (const needed of requiredVars) {
    if (!placeholders.includes(needed)) {
      throw new ApiError(400, 'bad_request', `${label}: template must contain {${needed}} so it can address the title.`);
    }
  }
  let parsed;
  try {
    parsed = new URL(value.replace(/\{[a-z]+\}/g, 'x'));
  } catch {
    throw new ApiError(400, 'bad_request', `${label}: not a valid URL template.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ApiError(400, 'bad_request', `${label}: only http:// and https:// templates are allowed.`);
  }
  return value;
}

function validateHeaders(input) {
  if (input === undefined || input === null || input === '') return {};
  let obj = input;
  if (typeof input === 'string') {
    try {
      obj = JSON.parse(input);
    } catch {
      throw new ApiError(400, 'bad_request', 'Headers must be a JSON object, e.g. {"Referer":"https://example.com/"}.');
    }
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new ApiError(400, 'bad_request', 'Headers must be a JSON object.');
  }
  return sanitizeUpstreamHeaders(obj);
}

function validateProviderInput(input, { existing = null } = {}) {
  const name = String(input.name || '').trim().slice(0, 60);
  if (!name && !existing) throw new ApiError(400, 'bad_request', 'Provider name is required.');

  const kind = String(input.kind || existing?.kind || 'direct');
  if (!['direct', 'embed'].includes(kind)) {
    throw new ApiError(400, 'bad_request', 'Kind must be "direct" (playable MP4/HLS through the proxy) or "embed" (third-party iframe).');
  }

  const movieRaw = input.movieUrl !== undefined ? input.movieUrl : input.movie_url ?? existing?.movie_url ?? '';
  const seriesRaw = input.seriesUrl !== undefined ? input.seriesUrl : input.series_url ?? existing?.series_url ?? '';
  const movieUrl = validateTemplate(movieRaw, { label: 'Movie URL', requiredVars: [] });
  const seriesUrl = validateTemplate(seriesRaw, { label: 'Series URL', requiredVars: [] });

  if (!movieUrl && !seriesUrl) {
    throw new ApiError(400, 'bad_request', 'At least one of Movie URL or Series URL is required.');
  }
  for (const [label, tpl, needsEp] of [['Movie URL', movieUrl, false], ['Series URL', seriesUrl, true]]) {
    if (!tpl) continue;
    if (!/\{(tmdb|imdb|id)\}/.test(tpl)) {
      throw new ApiError(400, 'bad_request', `${label} must identify the title with {tmdb}, {imdb} or {id}.`);
    }
    if (needsEp && (!tpl.includes('{season}') || !tpl.includes('{episode}'))) {
      throw new ApiError(400, 'bad_request', `${label} must contain {season} and {episode}.`);
    }
  }

  const headers = input.headers !== undefined ? validateHeaders(input.headers) : sanitizeUpstreamHeaders(existing?.headers ? parseJson(existing.headers, {}) : {});
  // An explicitly supplied priority must parse as an integer; silently falling back would hide a bad form value.
  const hasPriority = input.priority !== undefined && input.priority !== null && input.priority !== '';
  const priority = hasPriority ? toInt(input.priority, null) : (existing?.priority ?? 100);
  if (priority === null || priority < 0 || priority > 1000) {
    throw new ApiError(400, 'bad_request', 'Priority must be an integer between 0 and 1000 (lower runs first).');
  }
  const enabled = input.enabled === undefined ? (existing ? existing.enabled : 1) : input.enabled ? 1 : 0;
  const note = String(input.note ?? existing?.note ?? '').trim().slice(0, 300);
  const languageRaw = input.language !== undefined ? input.language : existing?.language ?? '';
  const subtitlesRaw =
    input.subtitleLanguages !== undefined
      ? input.subtitleLanguages
      : input.subtitle_languages !== undefined
        ? input.subtitle_languages
        : existing
          ? serializeSubtitleLanguages(existing.subtitle_languages)
          : [];
  const language = normalizeLanguage(languageRaw, 'Language');
  const subtitleLanguages = normalizeSubtitleLanguages(subtitlesRaw, 'Subtitle languages');

  let id = existing?.id;
  if (!id) {
    const wanted = input.id ? slugify(input.id) : slugify(name);
    id = wanted.slice(0, 50) || `provider-${Date.now()}`;
  }

  return {
    id,
    name: name || existing.name,
    kind,
    enabled,
    priority,
    movieUrl,
    seriesUrl,
    headers,
    note,
    language,
    subtitleLanguages,
  };
}

export function saveProvider(input) {
  const wantedId = input.id ? slugify(input.id).slice(0, 50) : null;
  const existing = wantedId ? get('SELECT * FROM providers WHERE id = ?', wantedId) : null;
  const v = validateProviderInput(input, { existing });
  // No explicit id means "create" with an id derived from the name. Reject a derived-id
  // collision instead of silently overwriting the existing provider via ON CONFLICT DO UPDATE.
  if (!wantedId && get('SELECT id FROM providers WHERE id = ?', v.id)) {
    throw new ApiError(
      409,
      'conflict',
      `A provider with id "${v.id}" already exists. Edit it or choose a different name.`,
    );
  }
  const now = Date.now();
  run(
    `INSERT INTO providers (id, name, kind, enabled, priority, movie_url, series_url, headers, note, language, subtitle_languages, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name, kind = excluded.kind, enabled = excluded.enabled, priority = excluded.priority,
       movie_url = excluded.movie_url, series_url = excluded.series_url, headers = excluded.headers,
       note = excluded.note, language = excluded.language, subtitle_languages = excluded.subtitle_languages,
       updated_at = excluded.updated_at`,
    v.id,
    v.name,
    v.kind,
    v.enabled,
    v.priority,
    v.movieUrl,
    v.seriesUrl,
    JSON.stringify(v.headers),
    v.note,
    v.language,
    JSON.stringify(v.subtitleLanguages),
    now,
    now,
  );
  return getProvider(v.id);
}

export function deleteProvider(id) {
  const existing = get('SELECT * FROM providers WHERE id = ?', id);
  if (!existing) throw new ApiError(404, 'not_found', 'Provider not found.');
  run('DELETE FROM providers WHERE id = ?', id);
  return { id };
}

function fillTemplate(template, vars) {
  if (!template) return null;
  let missing = false;
  const out = template.replace(/\{([a-z]+)\}/g, (_m, key) => {
    const value = vars[key];
    if (value === undefined || value === null || value === '') {
      missing = true;
      return '';
    }
    return encodeURIComponent(String(value));
  });
  return missing ? null : out;
}

function varsFor(row, season, episode) {
  return {
    tmdb: row.tmdb_id ?? '',
    imdb: row.imdb_id ?? '',
    type: row.type,
    id: row.id,
    title: row.slug,
    season: row.type === 'series' ? season : '',
    episode: row.type === 'series' ? episode : '',
  };
}

/**
 * Resolves every browser-playable source for a title/episode.
 * - streams from "direct" providers are verified, then wrapped in signed proxy URLs.
 *   Sources that need no upstream headers also carry `directUrl`; the player asks consent before
 *   loading it directly and falls back through manifest-only then full proxy.
 *   HLS/DASH sources also carry a `manifestProxyUrl` that proxies only the manifest while
 *   segments load directly from the provider.
 * - "embed" providers (if an admin adds one) are returned as iframe URLs, flagged mode: "embed".
 */
const STREAM_CHECK_CONCURRENCY = 6;

export async function resolveSources(row, { season = null, episode = null, signal = null } = {}) {
  const providers = listProviders().filter((p) => p.enabled);
  const outcomes = new Array(providers.length);
  const directJobs = [];

  for (let index = 0; index < providers.length; index++) {
    const p = providers[index];
    const template = row.type === 'movie' ? p.movieUrl : p.seriesUrl;
    if (!template) continue;
    // No blanket TMDB-id requirement: templates using only {id}/{title}/{type}/{imdb}
    // can resolve for locally-created titles too. fillTemplate below reports any
    // actually-missing variable ({tmdb} with no tmdb_id included).
    if (!row.tmdb_id && /\{tmdb\}/.test(template)) {
      outcomes[index] = { skipped: { providerId: p.id, reason: 'needs a TMDB id' } };
      continue;
    }
    if (row.type === 'series' && (season === null || episode === null)) {
      outcomes[index] = { skipped: { providerId: p.id, reason: 'season and episode required' } };
      continue;
    }

    const url = fillTemplate(template, varsFor(row, season, episode));
    if (!url) {
      outcomes[index] = { skipped: { providerId: p.id, reason: 'template value missing' } };
      continue;
    }

    if (p.kind === 'embed') {
      const source = {
        id: `${p.id}:embed`,
        providerId: p.id,
        providerName: p.name,
        mode: 'embed',
        kind: 'embed',
        label: 'External player',
        quality: 'Auto',
        language: p.language || '',
        subtitleLanguages: p.subtitleLanguages || [],
        url,
        verified: 'embed',
      };
      // Provider headers are needed by the server-side WAF probe only; non-enumerable so JSON never leaks them.
      Object.defineProperty(source, '_probeHeaders', { value: p.headers || {}, enumerable: false });
      outcomes[index] = { sources: [source] };
      continue;
    }

    directJobs.push({ index, provider: p, url });
  }

  // Probe direct providers concurrently (bounded) so one slow upstream doesn't stall every source.
  // Client disconnect (signal) stops QUEUED probes from starting; in-flight
  // checks settle on their own bounded timeouts.
  const checked = await mapWithConcurrency(directJobs, STREAM_CHECK_CONCURRENCY, async (job) => {
    if (signal?.aborted) return { ...job, check: { ok: false, detail: 'Aborted.' } };
    const check = await checkStream(job.url, job.provider.headers);
    return { ...job, check };
  });
  for (const { index, provider: p, url, check } of checked) {
    if (!check.ok) {
      outcomes[index] = { skipped: { providerId: p.id, reason: check.detail || 'stream not playable' } };
      continue;
    }
    const kind = check.kind || 'mp4';
    const labelByKind = { hls: 'HLS', dash: 'DASH', webm: 'WebM', mp4: 'MP4', mov: 'MOV', mkv: 'MKV' };
    // Gate on the SANITIZED header set actually embedded in the token (F1):
    // legacy/hand-edited rows with only disallowed/blank headers need no proxy headers.
    const safeHeaders = sanitizeUpstreamHeaders(p.headers);
    outcomes[index] = {
      sources: [
        {
          id: `${p.id}:0`,
          providerId: p.id,
          providerName: p.name,
          mode: 'direct',
          kind,
          label: labelByKind[kind] || String(kind).toUpperCase(),
          quality: 'Auto',
          language: p.language || '',
          subtitleLanguages: p.subtitleLanguages || [],
          ...(check.codecs ? { codecs: check.codecs } : {}),
          url: `/api/proxy?t=${signProxyToken(url, safeHeaders)}`,
          ...(kind === 'hls' || kind === 'dash'
            ? {
                manifestProxyUrl: `/api/proxy?t=${signProxyToken(url, safeHeaders, config.proxyTokenTtlMs, { manifestOnly: true })}`,
              }
            : {}),
          ...(Object.keys(safeHeaders).length === 0 ? { directUrl: url } : {}),
          // Honest label (L14): container-only when ffprobe was unavailable.
          verified: String(check.detail || '').includes('ffprobe not installed') ? 'container-only' : 'checked',
        },
      ],
    };
  }

  const sources = [];
  const skipped = [];
  for (const outcome of outcomes) {
    if (!outcome) continue;
    if (outcome.sources) sources.push(...outcome.sources);
    if (outcome.skipped) skipped.push(outcome.skipped);
  }
  // Put direct/proxied streams ahead of embeds so the player opens the verified path first.
  sources.sort((a, b) => (a.mode === b.mode ? 0 : a.mode === 'direct' ? -1 : 1));
  return { sources, skipped };
}

const SAMPLE_MOVIE = { tmdb_id: 550, imdb_id: 'tt0137523', type: 'movie', id: 'tmdb:movie:550', slug: 'fight-club-1999-m550' };
const SAMPLE_SERIES = { tmdb_id: 1399, imdb_id: 'tt0944947', type: 'series', id: 'tmdb:series:1399', slug: 'game-of-thrones-2011-s1399' };

/** Validates a provider draft and probes its movie + series templates with real sample URLs. */
export async function testProviderDraft(input) {
  const v = validateProviderInput(input);
  const targets = [
    ['Movie template', v.movieUrl, SAMPLE_MOVIE, null, null],
    ['Series template', v.seriesUrl, SAMPLE_SERIES, 1, 1],
  ];
  const results = await Promise.all(
    targets
      .filter(([, template]) => Boolean(template))
      .map(async ([label, template, row, season, episode]) => {
        const url = fillTemplate(template, varsFor(row, season, episode));
        if (v.kind === 'embed') {
          // Embed pages are probed for WAF challenges / framing headers; playback itself still happens in the browser.
          const probe = await probeEmbed(url, v.headers || {}, { useCache: false });
          return {
            target: label,
            url,
            ok: probe.status === 'ok',
            detail: describeEmbedProbe(probe),
            status: probe.status,
            httpStatus: probe.httpStatus,
            frameBlocked: probe.frameBlocked,
            waf: probe.waf,
          };
        }
        const check = await checkStream(url, v.headers, { useCache: false });
        return { target: label, url, ok: check.ok, detail: check.detail };
      }),
  );
  return { ok: results.every((r) => r.ok), kind: v.kind, results };
}

export async function testProviderById(id) {
  const p = getProvider(id);
  if (!p) throw new ApiError(404, 'not_found', 'Provider not found.');
  if (!p.enabled) {
    // still testable while disabled: validateProviderInput would reject nothing here
  }
  return testProviderDraft({
    id: p.id,
    name: p.name,
    kind: p.kind,
    movieUrl: p.movieUrl,
    seriesUrl: p.seriesUrl,
    headers: p.headers,
    priority: p.priority,
    enabled: p.enabled,
    note: p.note,
  });
}
