import { config, tmdbConfigured } from './config.js';

const API = config.tmdbApiBase;

export class TmdbError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'TmdbError';
    this.status = status;
  }
}

async function request(pathname, params = {}) {
  if (!tmdbConfigured()) throw new TmdbError(503, 'TMDB is not configured.');
  const url = new URL(API + pathname);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, value);
  }
  const headers = { Accept: 'application/json' };
  if (config.tmdbToken) headers.Authorization = `Bearer ${config.tmdbToken}`;
  else url.searchParams.set('api_key', config.tmdbKey);

  let res;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(config.tmdbTimeoutMs) });
  } catch (err) {
    throw new TmdbError(504, `TMDB request failed: ${err?.name === 'TimeoutError' ? 'timed out' : err.message}`);
  }
  if (!res.ok) {
    let detail = '';
    try {
      const body = await res.json();
      detail = body?.status_message || '';
    } catch {
      /* non-JSON error body */
    }
    throw new TmdbError(res.status === 401 ? 502 : res.status, `TMDB ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  try {
    return await res.json();
  } catch {
    throw new TmdbError(502, 'TMDB returned a non-JSON response.');
  }
}

function round1(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : 0;
}

function yearOf(dateStr) {
  const m = /^(\d{4})/.exec(String(dateStr || ''));
  if (!m) return null;
  const y = Number(m[1]);
  return y >= 1800 && y <= 2100 ? y : null;
}

function pickTrailer(videos) {
  const list = Array.isArray(videos?.results) ? videos.results : [];
  const youtube = list.filter((v) => v && v.site === 'YouTube' && v.key);
  const rank = (v) => (v.type === 'Trailer' ? 0 : v.type === 'Teaser' ? 1 : 2);
  youtube.sort((a, b) => rank(a) - rank(b) || (b.official ? 1 : 0) - (a.official ? 1 : 0));
  return youtube[0]?.key || null;
}

function castNames(raw) {
  const aggregate = Array.isArray(raw?.aggregate_credits?.cast) ? raw.aggregate_credits.cast : [];
  const credits = Array.isArray(raw?.credits?.cast) ? raw.credits.cast : [];
  const source = aggregate.length ? aggregate : credits;
  const sorted = source
    .map((person, index) => ({ person, index }))
    .filter(({ person }) => person && typeof person === 'object')
    .sort((a, b) => {
      const ao = Number.isFinite(Number(a.person.order)) ? Number(a.person.order) : Number.MAX_SAFE_INTEGER;
      const bo = Number.isFinite(Number(b.person.order)) ? Number(b.person.order) : Number.MAX_SAFE_INTEGER;
      return ao - bo || a.index - b.index;
    });
  const names = [];
  const seen = new Set();
  for (const { person } of sorted) {
    const name = String(person.name || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
    if (names.length >= 10) break;
  }
  return names;
}

function genreNames(raw) {
  if (Array.isArray(raw.genres) && raw.genres.length) {
    return raw.genres.map((g) => g?.name).filter(Boolean);
  }
  if (Array.isArray(raw.genre_ids) && raw.genre_ids.length) {
    return raw.genre_ids.map((id) => GENRE_BY_ID.get(id)).filter(Boolean);
  }
  return [];
}

// TMDB genre ids are stable across movie/tv; this table avoids an extra /genre/list call per title.
const GENRES = [
  [28, 'Action'], [12, 'Adventure'], [16, 'Animation'], [35, 'Comedy'], [80, 'Crime'],
  [99, 'Documentary'], [18, 'Drama'], [10751, 'Family'], [14, 'Fantasy'], [36, 'History'],
  [27, 'Horror'], [10402, 'Music'], [9648, 'Mystery'], [10749, 'Romance'], [878, 'Science Fiction'],
  [10770, 'TV Movie'], [53, 'Thriller'], [10752, 'War'], [37, 'Western'], [10759, 'Action & Adventure'],
  [10762, 'Kids'], [10763, 'News'], [10764, 'Reality'], [10765, 'Sci-Fi & Fantasy'], [10766, 'Soap'],
  [10767, 'Talk'], [10768, 'War & Politics'],
];
const GENRE_BY_ID = new Map(GENRES);

/** Maps a TMDB movie or tv object (list or detail shape) to the internal title record. */
export function mapTmdb(raw, type) {
  if (!raw || typeof raw !== 'object') return null;
  const tmdbId = Number(raw.id);
  if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return null;
  const isMovie = type === 'movie';
  const date = isMovie ? raw.release_date : raw.first_air_date;
  const title = (isMovie ? raw.title : raw.name) || raw.original_title || raw.original_name || 'Untitled';
  const genreList = genreNames(raw);
  const runtime = isMovie
    ? Number(raw.runtime) || null
    : Number(Array.isArray(raw.episode_run_time) ? raw.episode_run_time[0] : 0) || null;

  return {
    id: `tmdb:${type}:${tmdbId}`,
    tmdb_id: tmdbId,
    imdb_id: raw.imdb_id || raw.external_ids?.imdb_id || null,
    type,
    title,
    original_title: (isMovie ? raw.original_title : raw.original_name) || title,
    overview: raw.overview || '',
    tagline: raw.tagline || '',
    release_date: date || null,
    year: yearOf(date),
    runtime,
    rating: round1(raw.vote_average),
    votes: Number(raw.vote_count) || 0,
    genres: genreList,
    cast: castNames(raw),
    poster_path: raw.poster_path || null,
    backdrop_path: raw.backdrop_path || null,
    trailer_key: pickTrailer(raw.videos),
    // Null when absent (list payloads): upsert COALESCE-preserves the detail
    // status instead of overwriting it with a default. Insert defaults later.
    status: raw.status || null,
    popularity: Number(raw.popularity) || 0,
    source: 'tmdb',
    seasons_count: isMovie ? 0 : Number(raw.number_of_seasons) || (Array.isArray(raw.seasons) ? raw.seasons.length : 0),
  };
}

export function mapTmdbSeason(raw, titleId, seasonNumber) {
  const episodes = (Array.isArray(raw?.episodes) ? raw.episodes : []).filter((ep) => ep && typeof ep === 'object').map((ep) => ({
    title_id: titleId,
    // Episodes belong to the requested season; a missing payload season_number
    // must not silently coerce to a Season-0 stub.
    season: seasonNumber,
    episode: Number.isSafeInteger(Number(ep.episode_number)) && Number(ep.episode_number) > 0 ? Number(ep.episode_number) : 0,
    name: ep.name || `Episode ${ep.episode_number}`,
    overview: ep.overview || '',
    air_date: ep.air_date || null,
    runtime: Number(ep.runtime) || null,
    still_path: ep.still_path || null,
    rating: Number.isFinite(Number(ep.vote_average)) && Number(ep.vote_average) > 0 ? round1(ep.vote_average) : null,
  }));
  return {
    season: {
      season: seasonNumber,
      name: raw?.name || `Season ${seasonNumber}`,
      overview: raw?.overview || '',
      air_date: raw?.air_date || null,
      episode_count: episodes.filter((ep) => ep.episode > 0).length,
      poster_path: raw?.poster_path || null,
    },
    episodes,
  };
}

/** List extraction: a 200 with missing/non-array `results` is malformed, not
 *  an authoritative empty page — throw so callers engage backoff instead of
 *  wiping the collection and stamping it fresh. */
function resultsList(r) {
  if (!r || typeof r !== 'object' || !Array.isArray(r.results)) {
    throw new TmdbError(502, 'TMDB returned a malformed list payload.');
  }
  return r.results.filter((x) => x && typeof x === 'object');
}

export const tmdb = {
  searchMulti: (query, page = 1) =>
    request('/search/multi', { query, page, include_adult: 'false' }).then((r) =>
      resultsList(r).filter((x) => x.media_type === 'movie' || x.media_type === 'tv'),
    ),
  trending: (type, window = 'week') => request(`/trending/${type}/${window}`).then((r) => resultsList(r)),
  popular: (type) => request(`/${type}/popular`).then((r) => resultsList(r)),
  topRated: (type) => request(`/${type}/top_rated`).then((r) => resultsList(r)),
  discover: (type, params = {}) => request(`/discover/${type}`, params).then((r) => resultsList(r)),
  detail: (type, id) =>
    request(`/${type}/${id}`, {
      append_to_response: type === 'tv' ? 'videos,external_ids,aggregate_credits,credits' : 'videos,external_ids,credits',
    }),
  season: (id, seasonNumber) => request(`/tv/${id}/season/${seasonNumber}`),
  /** Resolves an IMDb id (`tt...`) to TMDB movie/tv results. */
  find: (imdbId) =>
    request(`/find/${encodeURIComponent(imdbId)}`, { external_source: 'imdb_id' }),
  /** Resolves a TVDB id to TMDB tv results (series only; tvdb has no movies). */
  findTvdb: (tvdbId) =>
    request(`/find/${encodeURIComponent(String(tvdbId))}`, { external_source: 'tvdb_id' }),
};
