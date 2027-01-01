import { config, tmdbConfigured } from './config.js';
import { all, get, run, transaction, getMeta, setMeta } from './db.js';
import { ApiError, slugify, parseJson, clamp, toInt, MAX_SEASON, MAX_EPISODE } from './util.js';
import { tmdb, mapTmdb, mapTmdbSeason, mapPerson, mapPersonCredits, normalizeCastMember, TmdbError } from './tmdb.js';

const COLLECTIONS = [
  { key: 'trending_movies', label: 'Trending Movies', type: 'movie', load: () => tmdb.trending('movie') },
  { key: 'trending_series', label: 'Trending Series', type: 'series', load: () => tmdb.trending('tv') },
  { key: 'popular_movies', label: 'Popular Movies', type: 'movie', load: () => tmdb.popular('movie') },
  { key: 'popular_series', label: 'Popular Series', type: 'series', load: () => tmdb.popular('tv') },
  { key: 'top_movies', label: 'Top Rated Movies', type: 'movie', load: () => tmdb.topRated('movie') },
  { key: 'top_series', label: 'Top Rated Series', type: 'series', load: () => tmdb.topRated('tv') },
];

const ANIME_DISCOVER_TV = {
  with_genres: '16',
  with_original_language: 'ja',
  include_adult: 'false',
};

// Anime is a curated view over ordinary movie/series rows: the collections below fill the
// anime pool from TMDB's Animation + Japanese-language discover queries. Titles keep their
// real type for detail pages, seasons/episodes and provider templates.
const ANIME_COLLECTIONS = [
  {
    key: 'trending_anime',
    label: 'Trending Anime',
    type: 'series',
    load: () => tmdb.discover('tv', { ...ANIME_DISCOVER_TV, sort_by: 'popularity.desc', 'vote_count.gte': '20' }),
  },
  {
    key: 'popular_anime_movies',
    label: 'Popular Anime Movies',
    type: 'movie',
    load: () => tmdb.discover('movie', { ...ANIME_DISCOVER_TV, sort_by: 'popularity.desc', 'vote_count.gte': '20' }),
  },
  {
    key: 'top_anime',
    label: 'Top Rated Anime',
    type: 'series',
    load: () => tmdb.discover('tv', { ...ANIME_DISCOVER_TV, sort_by: 'vote_average.desc', 'vote_count.gte': '200' }),
  },
];

const ANIME_COLLECTION_KEYS = ANIME_COLLECTIONS.map((c) => c.key);
const HOME_COLLECTIONS = [...COLLECTIONS, ...ANIME_COLLECTIONS];
const COLLECTION_TYPES = ['movie', 'series', 'anime'];

const collectionSync = new Map(); // media type -> Promise<result>
const detailInFlight = new Map(); // titleId -> Promise<row>
const seasonMisses = new Map(); // `${titleId}:${season}` -> last failed fetch ts
const seasonInFlight = new Map(); // `${titleId}:${season}` -> Promise<episodes>
const detailMisses = new Map(); // titleId -> last failed fetch ts (L3 negative cache)
const NEGATIVE_CACHE_MAX = 512;
const COLLECTION_RETRY_BACKOFF_MS = 5 * 60 * 1000;
// Transient TMDB failures (timeouts, 5xx, network) only negative-cache for this long,
// so a brief TMDB outage does not pin stale detail/season data for the full 7-day TTL.
// Definitive 404s (the title/season does not exist) keep the long TTL.
const TRANSIENT_MISS_TTL_MS = 5 * 60 * 1000;

function missTtlFor(err, longTtlMs) {
  return err?.status === 404 ? longTtlMs : Math.min(longTtlMs, TRANSIENT_MISS_TTL_MS);
}

// Negative caches are bounded and expire in insertion order (oldest first), so
// arbitrary title ids cannot grow process memory without limit.
function rememberMiss(map, key, ttlMs) {
  const now = Date.now();
  if (map.size >= NEGATIVE_CACHE_MAX) {
    for (const [entryKey, at] of map) {
      if (now - at >= ttlMs) map.delete(entryKey);
      else break;
    }
  }
  map.delete(key);
  while (map.size >= NEGATIVE_CACHE_MAX) map.delete(map.keys().next().value);
  map.set(key, { at: now, ttlMs });
}

function recentMiss(map, key) {
  const entry = map.get(key);
  if (!entry) return false;
  if (Date.now() - entry.at >= entry.ttlMs) {
    map.delete(key);
    return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Rows, slugs, serialization                                          */
/* ------------------------------------------------------------------ */

function uniqueSlug(base, selfId) {
  let slug = base;
  let n = 2;
  while (true) {
    const clash = get('SELECT id FROM titles WHERE slug = ? AND id != ?', slug, selfId);
    if (!clash) return slug;
    slug = `${base}-${n++}`;
  }
}

function slugFor(t) {
  const tail = t.tmdb_id ? `${t.type === 'movie' ? 'm' : 's'}${t.tmdb_id}` : slugify(t.id);
  return `${slugify(t.title)}-${t.year || 'na'}-${tail}`;
}

/** Low-quality TMDB profile URL: cast faces use w45, the person hero w185. */
export function profileUrl(profilePath, size = 'w45') {
  if (!profilePath) return null;
  const path = String(profilePath);
  if (/^https?:\/\//i.test(path)) return path;
  return `${config.tmdbImageBase}/${size}${path.startsWith('/') ? path : `/${path}`}`;
}

function normalizedCastInput(t) {
  const list = Array.isArray(t.castMembers) && t.castMembers.length ? t.castMembers : t.cast;
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const entry of list) {
    const m = normalizeCastMember(entry);
    if (m) out.push(m);
    if (out.length >= 10) break;
  }
  return out;
}

/** Keeps a minimal persons row per credited cast member so person pages have a
 *  stub (name/photo) even before the full person detail is fetched. */
function upsertPersonStub(member) {
  if (!member?.id || !member.name) return;
  run(
    `INSERT INTO persons (tmdb_id, name, profile_path, biography, birthday, deathday, place_of_birth, known_for_department, imdb_id, detail_synced_at, added_at)
     VALUES (?, ?, ?, '', NULL, NULL, NULL, NULL, NULL, 0, ?)
     ON CONFLICT(tmdb_id) DO UPDATE SET
       name = excluded.name,
       profile_path = COALESCE(excluded.profile_path, persons.profile_path)`,
    member.id,
    member.name,
    member.profile_path || null,
    Date.now(),
  );
}

export function upsertTitle(t) {
  const castMembersInput = normalizedCastInput(t);
  const existing = get('SELECT id, slug FROM titles WHERE id = ?', t.id);
  const slug = existing?.slug || uniqueSlug(t.slug || slugFor(t), t.id);
  run(
    `INSERT INTO titles (
       id, tmdb_id, imdb_id, type, slug, title, original_title, overview, tagline,
       release_date, year, runtime, rating, votes, genres, cast_members, poster_path, backdrop_path,
       trailer_key, status, popularity, source, seasons_count, detail_synced_at, added_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       tmdb_id = excluded.tmdb_id,
       imdb_id = COALESCE(excluded.imdb_id, titles.imdb_id),
       title = excluded.title,
       original_title = excluded.original_title,
       overview = CASE WHEN excluded.overview != '' THEN excluded.overview ELSE titles.overview END,
       tagline = CASE WHEN excluded.tagline != '' THEN excluded.tagline ELSE titles.tagline END,
       release_date = COALESCE(excluded.release_date, titles.release_date),
       year = COALESCE(excluded.year, titles.year),
       runtime = COALESCE(excluded.runtime, titles.runtime),
       rating = excluded.rating,
       votes = excluded.votes,
       genres = CASE WHEN excluded.genres != '[]' THEN excluded.genres ELSE titles.genres END,
       cast_members = CASE WHEN excluded.cast_members != '[]' THEN excluded.cast_members ELSE titles.cast_members END,
       poster_path = COALESCE(excluded.poster_path, titles.poster_path),
       backdrop_path = COALESCE(excluded.backdrop_path, titles.backdrop_path),
       trailer_key = COALESCE(excluded.trailer_key, titles.trailer_key),
       status = COALESCE(excluded.status, titles.status),
       popularity = excluded.popularity,
       seasons_count = CASE WHEN excluded.seasons_count > 0 THEN excluded.seasons_count ELSE titles.seasons_count END`,
    t.id,
    t.tmdb_id ?? null,
    t.imdb_id ?? null,
    t.type,
    slug,
    t.title,
    t.original_title || t.title,
    t.overview || '',
    t.tagline || '',
    t.release_date || null,
    t.year ?? null,
    t.runtime ?? null,
    Number(t.rating) || 0,
    Number(t.votes) || 0,
    JSON.stringify(t.genres || []),
    JSON.stringify(castMembersInput),
    t.poster_path || null,
    t.backdrop_path || null,
    t.trailer_key || null,
    t.status || 'Released',
    Number(t.popularity) || 0,
    t.source || 'tmdb',
    Number(t.seasons_count) || 0,
    t.detail_synced_at || 0,
    t.added_at || Date.now(),
  );
  for (const member of castMembersInput) upsertPersonStub(member);
  return get('SELECT * FROM titles WHERE id = ?', t.id);
}

export function posterUrl(row, size = 'w342') {
  if (!row.poster_path) return `/api/art/poster/${encodeURIComponent(row.id)}.svg`;
  if (/^https?:\/\//i.test(row.poster_path)) return row.poster_path;
  return `${config.tmdbImageBase}/${size}${row.poster_path}`;
}

export function backdropUrl(row, size = 'w1280') {
  if (!row.backdrop_path) return `/api/art/backdrop/${encodeURIComponent(row.id)}.svg`;
  if (/^https?:\/\//i.test(row.backdrop_path)) return row.backdrop_path;
  return `${config.tmdbImageBase}/${size}${row.backdrop_path}`;
}

export function stillUrl(titleRow, stillPath) {
  if (!stillPath) return backdropUrl(titleRow);
  if (/^https?:\/\//i.test(stillPath)) return stillPath;
  return `${config.tmdbImageBase}/w300${stillPath}`;
}

export function serializeCard(row) {
  return {
    id: row.id,
    slug: row.slug,
    type: row.type,
    title: row.title,
    year: row.year,
    rating: row.rating,
    runtime: row.runtime,
    genres: parseJson(row.genres, []),
    overview: row.overview,
    poster: posterUrl(row),
    // No backdrop here: cards render only the poster, so carrying a second image URL per
    // item on every home/browse payload is pure JSON weight. Billboard and detail heroes
    // add their own w1280 backdrop (getHome/getTitleDetail).
    seasonsCount: row.seasons_count,
    source: row.source,
  };
}

export function serializeCastMembers(row) {
  const stored = parseJson(row?.cast_members, []);
  if (!Array.isArray(stored)) return [];
  const out = [];
  for (const entry of stored) {
    const m = normalizeCastMember(entry);
    if (!m) continue;
    // Faces are decorative thumbnails: w45 (TMDB's smallest profile size).
    out.push({ id: m.id, name: m.name, character: m.character, profile: profileUrl(m.profile_path, 'w45') });
    if (out.length >= 10) break;
  }
  return out;
}

export function serializeTitle(row) {
  const castMembers = serializeCastMembers(row);
  return {
    ...serializeCard(row),
    originalTitle: row.original_title,
    tagline: row.tagline,
    releaseDate: row.release_date,
    votes: row.votes,
    trailerKey: row.trailer_key,
    status: row.status,
    tmdbId: row.tmdb_id,
    imdbId: row.imdb_id,
    addedAt: row.added_at,
    // `cast` stays a plain name list for older clients; `castMembers` carries
    // the TMDB person id / character / low-quality face for person pages.
    cast: castMembers.map((m) => m.name),
    castMembers,
  };
}

export function serializeEpisode(titleRow, ep) {
  return {
    season: ep.season,
    episode: ep.episode,
    name: ep.name,
    overview: ep.overview,
    airDate: ep.air_date,
    runtime: ep.runtime,
    rating: ep.rating,
    still: stillUrl(titleRow, ep.still_path),
  };
}

/* ------------------------------------------------------------------ */
/* TMDB collections and home                                           */
/* ------------------------------------------------------------------ */

function typeSyncKey(type) {
  return `collections_synced_at:${type}`;
}

function typeRetryKey(type) {
  return `collections_retry_after:${type}`;
}

// Databases synced before per-type timestamps existed have one shared marker covering
// movies and series only (anime joined later and always needs its own marker).
function lastSyncedFor(type) {
  const typed = getMeta(typeSyncKey(type));
  if (typed) return typed;
  return type === 'anime' ? null : getMeta('collections_synced_at');
}

function typeIsFresh(type) {
  const now = Date.now();
  const retryAfter = Number(getMeta(typeRetryKey(type))?.value || 0);
  if (Number.isFinite(retryAfter) && retryAfter > now) return true;
  const meta = lastSyncedFor(type);
  return Boolean(meta && now - meta.updatedAt < config.collectionsTtlMs);
}

export function collectionsSyncedAt() {
  let latest = getMeta('collections_synced_at')?.updatedAt || 0;
  for (const type of COLLECTION_TYPES) {
    const meta = getMeta(typeSyncKey(type));
    if (meta && meta.updatedAt > latest) latest = meta.updatedAt;
  }
  return latest || null;
}

function syncCollectionType(type) {
  const existing = collectionSync.get(type);
  if (existing) return existing;

  const job = (async () => {
    const errors = [];
    let succeeded = 0;
    const defs = type === 'anime' ? ANIME_COLLECTIONS : COLLECTIONS.filter((c) => c.type === type);
    const outcomes = await Promise.all(
      defs.map(async (def) => {
        try {
          const raw = await def.load();
          const mapped = raw.map((item) => mapTmdb(item, def.type)).filter(Boolean);
          transaction(() => {
            const rows = [];
            mapped.forEach((t, rank) => {
              upsertTitle(t);
              rows.push([def.key, t.id, rank]);
            });
            run('DELETE FROM collections WHERE name = ?', def.key);
            for (const r of rows) {
              run('INSERT OR REPLACE INTO collections (name, title_id, rank) VALUES (?,?,?)', ...r);
            }
          });
          return { ok: true, def };
        } catch (err) {
          console.error(`[tmdb] collection ${def.key}: ${err.message}`);
          return { ok: false, def, error: err.message };
        }
      }),
    );
    for (const outcome of outcomes) {
      if (outcome.ok) succeeded += 1;
      else errors.push({ collection: outcome.def.key, error: outcome.error });
    }
    if (errors.length === 0 && succeeded > 0) {
      setMeta(typeSyncKey(type), Date.now());
      run('DELETE FROM meta WHERE key = ?', typeRetryKey(type));
    } else if (errors.length > 0) {
      // Partial (or total) failure: keep the existing rows, but do not mark the
      // type fully synced. Back off retries for this type so every home/browse
      // request does not hammer the failing TMDB endpoint.
      setMeta(typeRetryKey(type), Date.now() + COLLECTION_RETRY_BACKOFF_MS);
    }
    return { succeeded, errors };
  })().finally(() => {
    if (collectionSync.get(type) === job) collectionSync.delete(type);
  });
  collectionSync.set(type, job);
  return job;
}

// Syncs TMDB collections lazily. `type` limits the work to one section (Movies, Series
// or Anime); omit it to cover all three (admin sync).
export async function refreshCollections({ force = false, type = null } = {}) {
  if (!tmdbConfigured()) return { skipped: true, reason: 'tmdb_not_configured' };
  const types = COLLECTION_TYPES.includes(type) ? [type] : COLLECTION_TYPES;
  const due = types.filter((t) => force || !typeIsFresh(t));
  if (!due.length) return { cached: true };

  const results = await Promise.all(due.map((t) => syncCollectionType(t)));
  return {
    succeeded: results.reduce((n, r) => n + r.succeeded, 0),
    errors: results.flatMap((r) => r.errors),
  };
}

// Home falls back to the TMDB catalog: when TMDB is configured, refresh stale collections
// (TTL + in-flight dedupe keep this cheap) and serve cached collection rows.
export async function getHome() {
  if (tmdbConfigured()) {
    try {
      await refreshCollections();
    } catch (err) {
      console.error(`[catalog] home sync failed: ${err.message}`);
    }
  }
  const rows = [];
  if (tmdbConfigured()) {
    for (const def of HOME_COLLECTIONS) {
      const items = all(
        `SELECT t.* FROM collections c JOIN titles t ON t.id = c.title_id
         WHERE c.name = ? ORDER BY c.rank ASC`,
        def.key,
      ).map(serializeCard);
      if (items.length) rows.push({ key: def.key, title: def.label, items });
    }
  }
  const pool = rows.find((r) => r.key === 'trending_movies')?.items || rows[0]?.items || [];
  // The billboard is the only home consumer of backdrops: add a full-width w1280
  // URL to its (≤5) items instead of every card.
  const billboard = pool
    .filter((i) => i.overview)
    .slice(0, 5)
    .map((item) => {
      const row = get('SELECT * FROM titles WHERE id = ?', item.id);
      return row ? { ...item, backdrop: backdropUrl(row, 'w1280') } : item;
    });
  return { billboard, rows, tmdb: tmdbConfigured() };
}

/* ------------------------------------------------------------------ */
/* Browse, search, genres                                              */
/* ------------------------------------------------------------------ */

// Final id tiebreak keeps offset pagination stable over equal sort keys.
const SORTS = new Map([
  ['popular', 'popularity DESC, rating DESC, title COLLATE NOCASE ASC, id ASC'],
  ['rating', 'rating DESC, votes DESC, id ASC'],
  ['newest', 'added_at DESC, id ASC'],
  ['release', 'release_date DESC NULLS LAST, popularity DESC, id ASC'],
  ['title', 'title COLLATE NOCASE ASC, id ASC'],
]);

function likePattern(q) {
  return `%${String(q).replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}

function animePlaceholders() {
  return ANIME_COLLECTION_KEYS.map(() => '?').join(',');
}

export function browse({ type, genre, sort = 'popular', q = '', page = 1, perPage = 30 } = {}) {
  const where = [];
  const params = [];
  if (type === 'movie' || type === 'series') {
    where.push('type = ?');
    params.push(type);
  } else if (type === 'anime') {
    where.push(`id IN (SELECT title_id FROM collections WHERE name IN (${animePlaceholders()}))`);
    params.push(...ANIME_COLLECTION_KEYS);
  }
  if (genre) {
    where.push('EXISTS (SELECT 1 FROM json_each(titles.genres) je WHERE lower(je.value) = lower(?))');
    params.push(genre);
  }
  const query = String(q || '').trim().slice(0, 80);
  if (query) {
    where.push("(title LIKE ? ESCAPE '\\' OR original_title LIKE ? ESCAPE '\\')");
    params.push(likePattern(query), likePattern(query));
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = get(`SELECT COUNT(*) AS n FROM titles ${whereSql}`, ...params).n;
  const limit = clamp(toInt(perPage, 30) ?? 30, 1, 60);
  const pages = Math.max(1, Math.ceil(total / limit));
  const current = clamp(toInt(page, 1) ?? 1, 1, pages);
  const orderBy = SORTS.get(sort) || SORTS.get('popular');
  const items = all(
    `SELECT * FROM titles ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
    ...params,
    limit,
    (current - 1) * limit,
  ).map(serializeCard);
  return { items, page: current, pages, total, perPage: limit };
}

export function localSearch(q, limit = 24) {
  const query = String(q || '').trim().slice(0, 80);
  if (!query) return [];
  const pat = likePattern(query);
  return all(
    `SELECT * FROM titles WHERE title LIKE ? ESCAPE '\\' OR original_title LIKE ? ESCAPE '\\'
     ORDER BY popularity DESC, rating DESC LIMIT ?`,
    pat,
    pat,
    limit,
  ).map(serializeCard);
}

export async function searchTitles(q) {
  const query = String(q || '').trim().slice(0, 80);
  if (!query) return [];
  const merged = [];
  const seen = new Set();
  if (tmdbConfigured()) {
    try {
      const raw = await tmdb.searchMulti(query);
      for (const item of raw.slice(0, 24)) {
        const type = item.media_type === 'tv' ? 'series' : 'movie';
        const mapped = mapTmdb(item, type);
        if (!mapped) continue;
        const row = upsertTitle(mapped);
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        merged.push(serializeCard(row));
      }
    } catch (err) {
      console.error(`[tmdb] search: ${err.message}`);
    }
  }
  for (const card of localSearch(query)) {
    if (seen.has(card.id)) continue;
    seen.add(card.id);
    merged.push(card);
  }
  return merged.slice(0, 36);
}

export function listGenres(type) {
  if (type === 'movie' || type === 'series') {
    return all(
      `SELECT je.value AS name, COUNT(*) AS count
       FROM titles t, json_each(t.genres) je
       WHERE t.type = ? GROUP BY je.value ORDER BY count DESC, name COLLATE NOCASE ASC`,
      type,
    );
  }
  if (type === 'anime') {
    return all(
      `SELECT je.value AS name, COUNT(*) AS count
       FROM titles t, json_each(t.genres) je
       WHERE t.id IN (SELECT title_id FROM collections WHERE name IN (${animePlaceholders()}))
       GROUP BY je.value ORDER BY count DESC, name COLLATE NOCASE ASC`,
      ...ANIME_COLLECTION_KEYS,
    );
  }
  return all(
    `SELECT je.value AS name, COUNT(*) AS count
     FROM titles t, json_each(t.genres) je
     GROUP BY je.value ORDER BY count DESC, name COLLATE NOCASE ASC`,
  );
}

/* ------------------------------------------------------------------ */
/* Detail, seasons, episodes                                           */
/* ------------------------------------------------------------------ */

export function getTitleRow(key) {
  if (!key) return null;
  const raw = String(key);
  return (
    get('SELECT * FROM titles WHERE id = ?', raw) ||
    get('SELECT * FROM titles WHERE slug = ?', raw) ||
    null
  );
}

export function listSeasons(titleId) {
  return all(
    `SELECT season, name, overview, air_date, episode_count, poster_path
     FROM seasons WHERE title_id = ?
     ORDER BY CASE WHEN season = 0 THEN 1 ELSE 0 END ASC, season ASC`,
    titleId,
  ).map((s) => ({
    season: s.season,
    name: s.name || (s.season === 0 ? 'Specials' : `Season ${s.season}`),
    overview: s.overview || '',
    airDate: s.air_date,
    episodeCount: s.episode_count,
    poster: s.poster_path ? (/^https?:\/\//i.test(s.poster_path) ? s.poster_path : `${config.tmdbImageBase}/w342${s.poster_path}`) : null,
  }));
}

export function listEpisodes(titleRow, season) {
  return all(
    'SELECT * FROM episodes WHERE title_id = ? AND season = ? ORDER BY episode ASC',
    titleRow.id,
    season,
  ).map((ep) => serializeEpisode(titleRow, ep));
}

export async function ensureDetail(row, { force = false } = {}) {
  if (!row || row.source !== 'tmdb' || !row.tmdb_id) return row;
  const stale = force || !row.detail_synced_at || Date.now() - row.detail_synced_at > config.detailTtlMs;
  const missingRuntime = row.type === 'movie' && !row.runtime;
  const missingSeasons =
    row.type === 'series' && !get('SELECT 1 AS x FROM seasons WHERE title_id = ? LIMIT 1', row.id);
  // A fresh detail sync that still lacks runtime/seasons is authoritative — don't
  // refetch on every request waiting for data TMDB may never provide (L3).
  if (!stale && !missingRuntime && !missingSeasons) return row;
  if (!stale && row.detail_synced_at) return row;
  // Negative cache: a detail fetch that just failed must not retry on every
  // request; transient failures only suppress retries for a few minutes.
  if (!force && recentMiss(detailMisses, row.id)) return row;
  const inFlightKey = row.id;
  // Register/check in-flight regardless of force: a concurrent force+normal
  // pair must share one fetch (last-finisher would stamp stale data fresh).
  if (detailInFlight.has(inFlightKey)) return detailInFlight.get(inFlightKey);
  const job = ensureDetailInner(row, { force });
  detailInFlight.set(inFlightKey, job);
  job.finally(() => detailInFlight.delete(inFlightKey)).catch(() => {});
  return job;
}

async function ensureDetailInner(row, { force = false } = {}) {

  const apiType = row.type === 'movie' ? 'movie' : 'tv';
  try {
    const raw = await tmdb.detail(apiType, row.tmdb_id);
    const updated = upsertTitle(mapTmdb(raw, row.type));
    transaction(() => {
      if (row.type === 'series' && Array.isArray(raw.seasons)) {
        const incomingSeasons = [];
        for (const s of raw.seasons) {
          if (s?.season_number == null || !Number.isInteger(Number(s.season_number)) || Number(s.season_number) < 0) continue;
          incomingSeasons.push(Number(s.season_number));
          run(
            `INSERT INTO seasons (title_id, season, name, overview, air_date, episode_count, poster_path, synced_at)
             VALUES (?,?,?,?,?,?,?,0)
             ON CONFLICT(title_id, season) DO UPDATE SET
               name = excluded.name,
               overview = CASE WHEN excluded.overview != '' THEN excluded.overview ELSE seasons.overview END,
               air_date = COALESCE(excluded.air_date, seasons.air_date),
               episode_count = CASE WHEN excluded.episode_count > 0 THEN excluded.episode_count ELSE seasons.episode_count END,
               poster_path = COALESCE(excluded.poster_path, seasons.poster_path)`,
            updated.id,
            Number(s.season_number),
            s.name || `Season ${s.season_number}`,
            s.overview || '',
            s.air_date || null,
            Number(s.episode_count) || 0,
            s.poster_path || null,
          );
        }
        // TMDB removed/renumbered seasons: drop stale season+episode rows.
        if (incomingSeasons.length) {
          const marks = incomingSeasons.map(() => '?').join(',');
          run(`DELETE FROM episodes WHERE title_id = ? AND season NOT IN (${marks})`, updated.id, ...incomingSeasons);
          run(`DELETE FROM seasons WHERE title_id = ? AND season NOT IN (${marks})`, updated.id, ...incomingSeasons);
        }
      }
      run('UPDATE titles SET detail_synced_at = ? WHERE id = ?', Date.now(), updated.id);
    });
    return get('SELECT * FROM titles WHERE id = ?', updated.id);
  } catch (err) {
    console.error(`[tmdb] detail ${row.id}: ${err.message}`);
    rememberMiss(detailMisses, row.id, missTtlFor(err, config.detailTtlMs));
    return row;
  }
}

export async function ensureSeason(titleRow, season, { force = false } = {}) {
  if (!titleRow) throw new ApiError(404, 'not_found', 'Title not found.');
  if (titleRow.type !== 'series') throw new ApiError(400, 'bad_request', 'Title is not a series.');
  if (!Number.isInteger(season) || season < 0 || season > MAX_SEASON) {
    throw new ApiError(400, 'bad_request', 'Invalid season number.');
  }
  if (titleRow.source !== 'tmdb') return listEpisodes(titleRow, season);

  const seasonRow = get('SELECT * FROM seasons WHERE title_id = ? AND season = ?', titleRow.id, season);
  const fresh = seasonRow && seasonRow.synced_at && Date.now() - seasonRow.synced_at < config.seasonTtlMs;
  if (fresh && !force) return listEpisodes(titleRow, season);
  if (!force && recentMiss(seasonMisses, `${titleRow.id}:${season}`)) return listEpisodes(titleRow, season);
  if (seasonInFlight.has(`${titleRow.id}:${season}`)) {
    return seasonInFlight.get(`${titleRow.id}:${season}`);
  }
  const job = ensureSeasonInner(titleRow, season, { force });
  seasonInFlight.set(`${titleRow.id}:${season}`, job);
  job.finally(() => seasonInFlight.delete(`${titleRow.id}:${season}`)).catch(() => {});
  return job;
}

async function ensureSeasonInner(titleRow, season, { force = false } = {}) {
  // Negative cache (L3): a failed/missing season is retried after its miss TTL;
  // transient failures recover within minutes, definitive 404s use the season TTL.
  if (!force && recentMiss(seasonMisses, `${titleRow.id}:${season}`)) return listEpisodes(titleRow, season);

  try {
    const raw = await tmdb.season(titleRow.tmdb_id, season);
    // Malformed 200 (no episodes array) must not wipe the season/counts.
    if (!raw || !Array.isArray(raw.episodes)) throw new Error('TMDB returned a malformed season payload.');
    const mapped = mapTmdbSeason(raw, titleRow.id, season);
    transaction(() => {
      run(
        `INSERT INTO seasons (title_id, season, name, overview, air_date, episode_count, poster_path, synced_at)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(title_id, season) DO UPDATE SET
           name = excluded.name,
           overview = CASE WHEN excluded.overview != '' THEN excluded.overview ELSE seasons.overview END,
           air_date = COALESCE(excluded.air_date, seasons.air_date),
           episode_count = excluded.episode_count,
           poster_path = COALESCE(excluded.poster_path, seasons.poster_path),
           synced_at = excluded.synced_at`,
        titleRow.id,
        season,
        mapped.season.name,
        mapped.season.overview,
        mapped.season.air_date,
        // Count only episodes that will actually be inserted (episode > 0);
        // mapTmdbSeason already computes this (L15).
        mapped.season.episode_count,
        mapped.season.poster_path,
        Date.now(),
      );
      // Delete rows TMDB no longer lists for this season (removed/renumbered).
      const keepEps = mapped.episodes.filter((ep) => ep.episode > 0).map((ep) => ep.episode);
      if (keepEps.length) {
        run(
          `DELETE FROM episodes WHERE title_id = ? AND season = ? AND episode NOT IN (${keepEps.map(() => '?').join(',')})`,
          titleRow.id,
          season,
          ...keepEps,
        );
      } else {
        run('DELETE FROM episodes WHERE title_id = ? AND season = ?', titleRow.id, season);
      }
      for (const ep of mapped.episodes) {
        if (!ep.episode) continue;
        run(
          `INSERT INTO episodes (title_id, season, episode, name, overview, air_date, runtime, still_path, rating)
           VALUES (?,?,?,?,?,?,?,?,?)
           ON CONFLICT(title_id, season, episode) DO UPDATE SET
             name = excluded.name, overview = excluded.overview, air_date = excluded.air_date,
             runtime = COALESCE(excluded.runtime, episodes.runtime),
             still_path = COALESCE(excluded.still_path, episodes.still_path),
             rating = excluded.rating`,
          ep.title_id,
          ep.season,
          ep.episode,
          ep.name,
          ep.overview,
          ep.air_date,
          ep.runtime,
          ep.still_path,
          ep.rating,
        );
      }
    });
    seasonMisses.delete(`${titleRow.id}:${season}`);
  } catch (err) {
    console.error(`[tmdb] season ${titleRow.id} S${season}: ${err.message}`);
    rememberMiss(seasonMisses, `${titleRow.id}:${season}`, missTtlFor(err, config.seasonTtlMs));
  }
  return listEpisodes(titleRow, season);
}

function nextEpisodeRef(titleRow, season, episode, seasons) {
  // listSeasons() emits camelCase episodeCount; accept snake_case too.
  const countOf = (s) => Number(s.episodeCount ?? s.episode_count) || 0;
  const same = seasons.find((s) => s.season === season);
  if (same && countOf(same) > 0 && episode + 1 <= countOf(same)) {
    return { season, episode: episode + 1 };
  }
  if (!same || countOf(same) === 0) {
    const nextEp = get(
      'SELECT episode FROM episodes WHERE title_id = ? AND season = ? AND episode > ? ORDER BY episode ASC LIMIT 1',
      titleRow.id,
      season,
      episode,
    );
    if (nextEp) return { season, episode: nextEp.episode };
  }
  const laterSeasons = seasons
    .filter((s) => s.season !== 0 && s.season > season)
    .sort((a, b) => a.season - b.season);
  for (const later of laterSeasons) {
    if (countOf(later) > 0) return { season: later.season, episode: 1 };
    const firstEp = get(
      'SELECT episode FROM episodes WHERE title_id = ? AND season = ? ORDER BY episode ASC LIMIT 1',
      titleRow.id,
      later.season,
    );
    if (firstEp) return { season: later.season, episode: firstEp.episode };
  }
  return null;
}

function latestProgress(clientId, titleRow, seasons = []) {
  if (!clientId || !titleRow) return null;
  const row = get(
    `SELECT season, episode, position, duration, updated_at FROM progress
     WHERE client_id = ? AND title_id = ? ORDER BY updated_at DESC LIMIT 1`,
    clientId,
    titleRow.id,
  );
  if (!row) return null;
  const percent = row.duration > 0 ? clamp((row.position / row.duration) * 100, 0, 100) : 0;
  const finished = row.duration > 0 && percent >= 95;
  let next = null;
  let episodeName = null;
  if (titleRow.type === 'series') {
    if (finished) next = nextEpisodeRef(titleRow, row.season, row.episode, seasons);
    const ep = get(
      'SELECT name FROM episodes WHERE title_id = ? AND season = ? AND episode = ?',
      titleRow.id,
      row.season,
      row.episode,
    );
    episodeName = ep?.name || null;
  }
  return {
    season: row.season,
    episode: row.episode,
    position: row.position,
    duration: row.duration,
    updatedAt: row.updated_at,
    percent,
    finished,
    next,
    episodeName,
  };
}

function similarTitles(row, limit = 12) {
  const genres = parseJson(row.genres, []);
  let items = [];
  if (genres.length) {
    items = all(
      `SELECT * FROM titles t
       WHERE t.id != ? AND t.type = ?
         AND EXISTS (SELECT 1 FROM json_each(t.genres) je WHERE je.value IN (SELECT value FROM json_each(?)))
       ORDER BY rating DESC, popularity DESC LIMIT ?`,
      row.id,
      row.type,
      row.genres,
      limit,
    );
  }
  if (items.length < 6) {
    const have = new Set([row.id, ...items.map((i) => i.id)]);
    const fill = all(
      `SELECT * FROM titles WHERE type = ? AND id != ? ORDER BY popularity DESC, rating DESC LIMIT ?`,
      row.type,
      row.id,
      limit * 2,
    ).filter((r) => !have.has(r.id));
    items = [...items, ...fill].slice(0, limit);
  }
  return items.map(serializeCard);
}

export async function getTitleDetail(key, { clientId: cid } = {}) {
  let row = getTitleRow(key);
  if (!row) throw new ApiError(404, 'not_found', 'Title not found.');
  row = await ensureDetail(row);
  const payload = serializeTitle(row);
  // Detail/billboard heroes render full-width: restore the w1280 backdrop there
  // (cards keep the smaller w780 from serializeCard).
  payload.backdrop = backdropUrl(row, 'w1280');

  let seasons = [];
  let episodes = [];
  let initialSeason = null;
  if (row.type === 'series') {
    seasons = listSeasons(row.id);
  }
  let progress = latestProgress(cid, row, seasons);

  if (row.type === 'series') {
    const withEpisodes = seasons.filter((s) => s.season !== 0 || s.episodeCount > 0);
    const progressSeason = progress ? (progress.finished && progress.next ? progress.next.season : progress.season) : null;
    const preferred =
      (progressSeason !== null && withEpisodes.find((s) => s.season === progressSeason)) ||
      withEpisodes[0] ||
      seasons[0] ||
      null;
    if (preferred) {
      initialSeason = preferred.season;
      episodes = await ensureSeason(row, initialSeason);
      // ensureSeason may have corrected stub counts/episodes: refresh the
      // snapshot so the payload doesn't carry pre-fetch stale values.
      seasons = listSeasons(row.id);
      progress = latestProgress(cid, row, seasons);
    }
  }

  const inWatchlist = cid
    ? Boolean(get('SELECT 1 AS x FROM watchlist WHERE client_id = ? AND title_id = ?', cid, row.id))
    : false;

  return {
    ...payload,
    seasons,
    episodes,
    initialSeason,
    progress,
    inWatchlist,
    similar: similarTitles(row),
  };
}

/* ------------------------------------------------------------------ */
/* Person pages                                                        */
/* ------------------------------------------------------------------ */

const PERSON_CREDIT_IMPORT_MAX = 100;
const personInFlight = new Map(); // tmdb person id -> Promise<payload>
const personMisses = new Map(); // tmdb person id -> {at, ttlMs, status}

function personMissStatus(id) {
  const entry = personMisses.get(id);
  if (!entry) return null;
  if (Date.now() - entry.at >= entry.ttlMs) {
    personMisses.delete(id);
    return null;
  }
  return entry.status;
}

function rememberPersonMiss(id, err) {
  const ttlMs = missTtlFor(err, config.detailTtlMs);
  const status = Number.isInteger(err?.status) ? err.status : 502;
  if (personMisses.size >= NEGATIVE_CACHE_MAX) personMisses.delete(personMisses.keys().next().value);
  personMisses.delete(id);
  personMisses.set(id, { at: Date.now(), ttlMs, status });
}

function getPersonRow(id) {
  return get('SELECT * FROM persons WHERE tmdb_id = ?', id);
}

function upsertPersonFull(mapped) {
  run(
    `INSERT INTO persons (tmdb_id, name, profile_path, biography, birthday, deathday, place_of_birth, known_for_department, imdb_id, detail_synced_at, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tmdb_id) DO UPDATE SET
       name = excluded.name,
       profile_path = COALESCE(excluded.profile_path, persons.profile_path),
       biography = excluded.biography,
       birthday = excluded.birthday,
       deathday = excluded.deathday,
       place_of_birth = excluded.place_of_birth,
       known_for_department = excluded.known_for_department,
       imdb_id = COALESCE(excluded.imdb_id, persons.imdb_id),
       detail_synced_at = excluded.detail_synced_at`,
    mapped.tmdb_id,
    mapped.name,
    mapped.profile_path || null,
    mapped.biography || '',
    mapped.birthday || null,
    mapped.deathday || null,
    mapped.place_of_birth || null,
    mapped.known_for_department || null,
    mapped.imdb_id || null,
    Date.now(),
    Date.now(),
  );
}

/** Local titles crediting this TMDB person (rich cast rows only; legacy
 *  name-only cast has no id to match). The LIKE preselects candidates on the
 *  stored JSON shape; exact ids are verified after parsing. */
function localFilmography(personId) {
  const rows = all(
    `SELECT * FROM titles WHERE cast_members LIKE ? ORDER BY release_date DESC NULLS LAST, popularity DESC, id ASC`,
    `%"id":${personId},%`,
  );
  const out = [];
  for (const row of rows) {
    const member = serializeCastMembers(row).find((m) => m.id === personId);
    if (!member) continue;
    out.push({ ...serializeCard(row), character: member.character || '' });
  }
  return out;
}

function personPayload(row) {
  const filmography = localFilmography(row.tmdb_id);
  return {
    id: row.tmdb_id,
    tmdbId: row.tmdb_id,
    name: row.name,
    // Hero photo at w185 — still a small profile variant, never the original.
    profile: profileUrl(row.profile_path, 'w185'),
    biography: row.biography || '',
    birthday: row.birthday || null,
    deathday: row.deathday || null,
    placeOfBirth: row.place_of_birth || null,
    knownForDepartment: row.known_for_department || null,
    imdbId: row.imdb_id || null,
    filmography,
    movies: filmography.filter((i) => i.type === 'movie'),
    series: filmography.filter((i) => i.type === 'series'),
  };
}

async function getPersonInner(id, cached) {
  try {
    const raw = await tmdb.person(id);
    const mapped = mapPerson(raw);
    if (!mapped) throw new TmdbError(502, 'TMDB returned a malformed person payload.');
    const credits = mapPersonCredits(raw)
      .sort((a, b) => {
        const da = a.raw.release_date || a.raw.first_air_date || '';
        const db = b.raw.release_date || b.raw.first_air_date || '';
        return db.localeCompare(da) || (Number(b.raw.popularity) || 0) - (Number(a.raw.popularity) || 0);
      })
      .slice(0, PERSON_CREDIT_IMPORT_MAX);
    transaction(() => {
      upsertPersonFull(mapped);
      for (const credit of credits) {
        const mappedTitle = mapTmdb(credit.raw, credit.type);
        if (!mappedTitle) continue;
        // List-shaped credits carry no cast. Seed/merge this person into the
        // title's cast so the filmography stays discoverable from
        // cast_members after the import (top-10 cap still applies).
        const existingRow = get('SELECT cast_members FROM titles WHERE id = ?', mappedTitle.id);
        const parsedCast = parseJson(existingRow?.cast_members, []);
        const existingCast = Array.isArray(parsedCast) ? parsedCast : [];
        const merged = [];
        for (const entry of existingCast) {
          const m = normalizeCastMember(entry);
          if (m) merged.push(m);
        }
        if (!merged.some((m) => m.id === id)) {
          merged.push({
            id,
            name: mapped.name,
            character: credit.character,
            profile_path: mapped.profile_path || null,
          });
        }
        mappedTitle.castMembers = merged.slice(0, 10);
        mappedTitle.cast = mappedTitle.castMembers.map((m) => m.name);
        upsertTitle(mappedTitle);
      }
    });
    personMisses.delete(id);
    const row = getPersonRow(id);
    return personPayload(row || cached || { ...mapped, profile_path: mapped.profile_path });
  } catch (err) {
    console.error(`[tmdb] person ${id}: ${err.message}`);
    rememberPersonMiss(id, err);
    if (cached) return personPayload(cached);
    if (err instanceof ApiError) throw err;
    const status = Number.isInteger(err?.status) ? err.status : 502;
    if (status === 404) throw new ApiError(404, 'not_found', 'Person not found.');
    if (status === 503) throw new ApiError(503, 'tmdb_unavailable', 'TMDB is not configured.');
    throw new ApiError(status >= 400 && status < 600 ? status : 502, 'tmdb_error', err?.message || 'TMDB request failed.');
  }
}

export async function getPerson(personId) {
  const id = toInt(personId, null);
  if (id === null || id <= 0) throw new ApiError(400, 'bad_request', 'Person id must be a positive integer.');
  const cached = getPersonRow(id);
  const fresh = cached && cached.detail_synced_at && Date.now() - cached.detail_synced_at < config.detailTtlMs;
  if (fresh) return personPayload(cached);
  if (!tmdbConfigured()) {
    if (cached) return personPayload(cached);
    throw new ApiError(503, 'tmdb_unavailable', 'TMDB is not configured, so that person page cannot be loaded.');
  }
  const missStatus = personMissStatus(id);
  if (missStatus !== null) {
    if (cached) return personPayload(cached);
    if (missStatus === 404) throw new ApiError(404, 'not_found', 'Person not found.');
    throw new ApiError(missStatus >= 400 && missStatus < 600 ? missStatus : 502, 'tmdb_error', 'TMDB request failed.');
  }
  if (personInFlight.has(id)) return personInFlight.get(id);
  const job = getPersonInner(id, cached);
  personInFlight.set(id, job);
  job.finally(() => {
    if (personInFlight.get(id) === job) personInFlight.delete(id);
  }).catch(() => {});
  return job;
}

/* ------------------------------------------------------------------ */
/* Watchlist, progress, reports                                        */
/* ------------------------------------------------------------------ */

export function toggleWatchlist(cid, key) {
  const row = getTitleRow(key);
  if (!row) throw new ApiError(404, 'not_found', 'Title not found.');
  const existing = get('SELECT 1 AS x FROM watchlist WHERE client_id = ? AND title_id = ?', cid, row.id);
  if (existing) {
    run('DELETE FROM watchlist WHERE client_id = ? AND title_id = ?', cid, row.id);
    return { titleId: row.id, inWatchlist: false };
  }
  run('INSERT INTO watchlist (client_id, title_id, added_at) VALUES (?,?,?)', cid, row.id, Date.now());
  return { titleId: row.id, inWatchlist: true };
}

export function getWatchlist(cid) {
  return all(
    `SELECT t.* FROM watchlist w JOIN titles t ON t.id = w.title_id
     WHERE w.client_id = ? ORDER BY w.added_at DESC`,
    cid,
  ).map(serializeCard);
}

export function getContinueWatching(cid, limit = 12) {
  // Rank by distinct title recency first (a fixed row LIMIT let one
  // many-episode show push every other title out of the window), then load
  // full per-title history for the candidate titles only.
  const candidateIds = all(
    `SELECT title_id FROM progress WHERE client_id = ?
     GROUP BY title_id ORDER BY MAX(updated_at) DESC LIMIT ?`,
    cid,
    Math.min(Math.max(limit * 6, 60), 300),
  ).map((r) => r.title_id);
  if (!candidateIds.length) return [];
  const rows = all(
    `SELECT p.season, p.episode, p.position, p.duration, p.updated_at, t.*
     FROM progress p JOIN titles t ON t.id = p.title_id
     WHERE p.client_id = ? AND p.title_id IN (${candidateIds.map(() => '?').join(',')})
     ORDER BY p.updated_at DESC`,
    cid,
    ...candidateIds,
  );
  // Group by title so a just-finished episode can fall through to an existing
  // later-episode progress row (or the next episode at 0%) without listing the
  // series twice. Map insertion order stays most-recent-activity first.
  const byTitle = new Map();
  for (const row of rows) {
    let group = byTitle.get(row.id);
    if (!group) {
      group = [];
      byTitle.set(row.id, group);
    }
    group.push(row);
  }

  const percentOf = (row) => (row.duration > 0 ? (row.position / row.duration) * 100 : 0);
  const isFinished = (row) => row.duration > 0 && percentOf(row) >= 95;
  const isLater = (row, cursor) =>
    row.season > cursor.season || (row.season === cursor.season && row.episode > cursor.episode);
  const episodeName = (titleId, season, episode) => {
    const ep = get(
      'SELECT name FROM episodes WHERE title_id = ? AND season = ? AND episode = ?',
      titleId,
      season,
      episode,
    );
    return ep?.name || null;
  };
  const progressOf = (row, extra = {}) => ({
    season: row.season,
    episode: row.episode,
    position: row.position,
    duration: row.duration,
    percent: clamp(percentOf(row), 0, 100),
    updatedAt: row.updated_at,
    ...extra,
  });
  const entryFor = (title, progress) => ({
    ...serializeCard(title),
    progress: title.type === 'series' ? { ...progress, episodeName: episodeName(title.id, progress.season, progress.episode) } : progress,
  });

  const out = [];
  for (const group of byTitle.values()) {
    const latest = group[0];
    if (!isFinished(latest)) {
      out.push(entryFor(latest, progressOf(latest)));
      if (out.length >= limit) break;
      continue;
    }

    // Finished movies and finished series finales leave Continue Watching.
    if (latest.type !== 'series') continue;

    // A newer finish of an earlier episode must not overwrite progress the viewer
    // already has part-way through a later episode.
    const later = group.find((row) => isLater(row, latest) && !isFinished(row));
    if (later) {
      out.push(entryFor(latest, progressOf(later)));
      if (out.length >= limit) break;
      continue;
    }

    const seasons = listSeasons(latest.id);
    let cursor = { season: latest.season, episode: latest.episode };
    let next = nextEpisodeRef(latest, cursor.season, cursor.episode, seasons);
    // Skip episodes already recorded as finished earlier in the season history.
    while (next) {
      const nextRow = group.find((row) => row.season === next.season && row.episode === next.episode);
      if (!nextRow || !isFinished(nextRow)) break;
      cursor = next;
      next = nextEpisodeRef(latest, cursor.season, cursor.episode, seasons);
    }
    if (!next) {
      // Season structure unknown (detail never synced): keep the finished
      // entry visible instead of silently dropping the series from CW.
      if (!seasons.length) {
        out.push(entryFor(latest, progressOf(latest)));
        if (out.length >= limit) break;
      }
      continue;
    }

    const nextRow = group.find((row) => row.season === next.season && row.episode === next.episode);
    const progress = nextRow
      ? progressOf(nextRow)
      : {
          season: next.season,
          episode: next.episode,
          position: 0,
          duration: 0,
          percent: 0,
          updatedAt: latest.updated_at,
        };
    out.push(entryFor(latest, progress));
    if (out.length >= limit) break;
  }
  return out;
}

export function saveProgress(cid, input) {
  const row = getTitleRow(input.titleId);
  if (!row) throw new ApiError(404, 'not_found', 'Title not found.');
  const isSeries = row.type === 'series';
  // Strict validation (L6): missing/garbage season/episode must 400, not default to 1.
  // Clients always send numbers for series; decimal strings are accepted for compatibility.
  const season = isSeries ? toInt(input.season, null) : 0;
  const episode = isSeries ? toInt(input.episode, null) : 0;
  if (
    isSeries &&
    (season === null || episode === null || season < 0 || episode < 1 || season > MAX_SEASON || episode > MAX_EPISODE)
  ) {
    throw new ApiError(400, 'bad_request', 'Season and episode are required for a series.');
  }
  // Reject empty/whitespace strings: Number('') === 0 would otherwise pass (L6).
  const strictNumber = (v) =>
    typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  const position = strictNumber(input.position);
  const duration = strictNumber(input.duration);
  if (!Number.isFinite(position) || position < 0 || !Number.isFinite(duration) || duration < 0) {
    throw new ApiError(400, 'bad_request', 'Position and duration must be non-negative numbers.');
  }
  run(
    `INSERT INTO progress (client_id, title_id, season, episode, position, duration, updated_at)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(client_id, title_id, season, episode) DO UPDATE SET
       position = excluded.position, duration = excluded.duration, updated_at = excluded.updated_at`,
    cid,
    row.id,
    season,
    episode,
    clamp(position, 0, 86400),
    clamp(duration, 0, 86400),
    Date.now(),
  );
  return { titleId: row.id, season, episode, position: clamp(position, 0, 86400), duration: clamp(duration, 0, 86400) };
}

export function removeProgress(cid, key) {
  const row = getTitleRow(key);
  if (!row) throw new ApiError(404, 'not_found', 'Title not found.');
  run('DELETE FROM progress WHERE client_id = ? AND title_id = ?', cid, row.id);
  return { titleId: row.id };
}

export function addReport(cid, input) {
  const row = getTitleRow(input.titleId);
  if (!row) throw new ApiError(404, 'not_found', 'Title not found.');
  const note = String(input.note || '').trim().slice(0, 500);
  const seasonRaw = row.type === 'series' ? toInt(input.season, null) : null;
  const episodeRaw = row.type === 'series' ? toInt(input.episode, null) : null;
  const season = seasonRaw !== null && seasonRaw >= 0 && seasonRaw <= MAX_SEASON ? seasonRaw : null;
  const episode = episodeRaw !== null && episodeRaw >= 1 && episodeRaw <= MAX_EPISODE ? episodeRaw : null;
  // Supplied-but-invalid season/episode is a client bug: 400 like saveProgress
  // instead of silently storing a null-scoped report. Absent stays null.
  const suppliedInvalid =
    (input.season !== undefined && input.season !== null && input.season !== '' && season === null) ||
    (input.episode !== undefined && input.episode !== null && input.episode !== '' && episode === null);
  if (row.type === 'series' && suppliedInvalid) {
    throw new ApiError(400, 'bad_request', 'Report season/episode are invalid.');
  }
  const providerId = input.providerId ? String(input.providerId).slice(0, 60) : null;
  const info = run(
    'INSERT INTO reports (client_id, title_id, season, episode, provider_id, note, created_at) VALUES (?,?,?,?,?,?,?)',
    cid,
    row.id,
    season,
    episode,
    providerId,
    note,
    Date.now(),
  );
  return { id: Number(info.lastInsertRowid), titleId: row.id };
}

export function listReports({ resolved = null } = {}) {
  const where = resolved === null ? '' : 'WHERE r.resolved = ?';
  const params = resolved === null ? [] : [resolved ? 1 : 0];
  return all(
    `SELECT r.*, t.title AS title_name, t.slug AS title_slug FROM reports r
     LEFT JOIN titles t ON t.id = r.title_id ${where} ORDER BY r.resolved ASC, r.created_at DESC LIMIT 200`,
    ...params,
  ).map((r) => ({
    id: r.id,
    titleId: r.title_id,
    title: r.title_name || r.title_id,
    slug: r.title_slug,
    season: r.season,
    episode: r.episode,
    providerId: r.provider_id,
    note: r.note,
    createdAt: r.created_at,
    resolved: Boolean(r.resolved),
  }));
}

export function resolveReport(id) {
  const info = run('UPDATE reports SET resolved = 1 WHERE id = ?', id);
  if (!info.changes) throw new ApiError(404, 'not_found', 'Report not found.');
  return { id, resolved: true };
}

/* ------------------------------------------------------------------ */
/* TMDB import / admin helpers                                         */
/* ------------------------------------------------------------------ */

export async function importTmdb(type, tmdbId) {
  if (type !== 'movie' && type !== 'series') throw new ApiError(400, 'bad_request', 'Type must be movie or series.');
  const id = toInt(tmdbId, null);
  if (!id || id <= 0) throw new ApiError(400, 'bad_request', 'tmdbId must be a positive integer.');
  const apiType = type === 'movie' ? 'movie' : 'tv';
  const raw = await tmdb.detail(apiType, id);
  const mapped = mapTmdb(raw, type);
  if (!mapped) throw new ApiError(502, 'tmdb_error', 'TMDB returned an unexpected payload.');
  // Atomic: upsert + season stubs + fresh stamp commit together, so a
  // mid-loop failure cannot leave a "fresh" title with partial seasons.
  const row = transaction(() => {
    const saved = upsertTitle(mapped);
    if (type === 'series' && Array.isArray(raw?.seasons)) {
      const incomingSeasons = [];
      for (const s of raw.seasons) {
        if (s?.season_number == null || !Number.isInteger(Number(s.season_number)) || Number(s.season_number) < 0) continue;
        incomingSeasons.push(Number(s.season_number));
        run(
          `INSERT INTO seasons (title_id, season, name, overview, air_date, episode_count, poster_path, synced_at)
           VALUES (?,?,?,?,?,?,?,0)
           ON CONFLICT(title_id, season) DO UPDATE SET
             name = excluded.name,
             overview = CASE WHEN excluded.overview != '' THEN excluded.overview ELSE seasons.overview END,
             air_date = COALESCE(excluded.air_date, seasons.air_date),
             episode_count = CASE WHEN excluded.episode_count > 0 THEN excluded.episode_count ELSE seasons.episode_count END,
             poster_path = COALESCE(excluded.poster_path, seasons.poster_path)`,
          saved.id,
          Number(s.season_number),
          s.name || `Season ${s.season_number}`,
          s.overview || '',
          s.air_date || null,
          Number(s.episode_count) || 0,
          s.poster_path || null,
        );
      }
      if (incomingSeasons.length) {
        const marks = incomingSeasons.map(() => '?').join(',');
        run(`DELETE FROM episodes WHERE title_id = ? AND season NOT IN (${marks})`, saved.id, ...incomingSeasons);
        run(`DELETE FROM seasons WHERE title_id = ? AND season NOT IN (${marks})`, saved.id, ...incomingSeasons);
      }
    }
    // Stamp the detail sync that this fetch just performed; force-refetching
    // here would burn a second TMDB call per import (M1).
    run('UPDATE titles SET detail_synced_at = ? WHERE id = ?', Date.now(), saved.id);
    return saved;
  });
  return getTitleDetail(row.slug);
}

function stremioTitlePayload(row) {
  return { slug: row.slug, title: serializeCard(row) };
}

const STREMIO_MISS_TTL_MS = 5 * 60 * 1000;
const STREMIO_MISS_MAX = 512;
const stremioMisses = new Map(); // `${type}:${kind}:${id}` -> expiresAt

function stremioMissKeys(type, imdb, tmdbNum, tvdbNum = null) {
  const keys = [];
  if (imdb) keys.push(`${type}:imdb:${imdb}`);
  if (tmdbNum !== null) keys.push(`${type}:tmdb:${tmdbNum}`);
  if (tvdbNum !== null) keys.push(`${type}:tvdb:${tvdbNum}`);
  return keys;
}

function stremioMissed(keys) {
  const now = Date.now();
  for (const key of keys) {
    const expiresAt = stremioMisses.get(key);
    if (!expiresAt) continue;
    if (expiresAt > now) return true;
    stremioMisses.delete(key);
  }
  return false;
}

function rememberStremioMiss(keys) {
  const expiresAt = Date.now() + STREMIO_MISS_TTL_MS;
  for (const key of keys) {
    stremioMisses.delete(key);
    while (stremioMisses.size >= STREMIO_MISS_MAX) {
      stremioMisses.delete(stremioMisses.keys().next().value);
    }
    stremioMisses.set(key, expiresAt);
  }
}

const STREMIO_GENERIC_UNSUPPORTED = new Set(['mal', 'kitsu']);

/**
 * Maps a Stremio catalog item id (IMDb `tt...`, `tmdb:<id>`, or `tvdb:<id>`) to a
 * local title slug, importing from TMDB on a miss. Only imports metadata for the
 * matching movie/series type. `mal:`/`kitsu:` are rejected as unsupported (no
 * TMDB external-source mapping exists for them; the client tries addon meta first).
 */
export async function resolveStremioTitle({ type, imdbId = '', tmdbId = null, genericId = '' } = {}) {
  if (type !== 'movie' && type !== 'series') throw new ApiError(400, 'bad_request', 'Type must be movie or series.');
  const imdb = String(imdbId || '').trim().toLowerCase();
  const tmdbNum = tmdbId === null || tmdbId === undefined || tmdbId === '' ? null : toInt(tmdbId, null);
  const generic = String(genericId || '').trim().toLowerCase();
  const genericMatch = /^([a-z][a-z0-9-]*):(\d{1,12})$/.exec(generic);
  if (imdb && !/^tt\d{5,12}$/.test(imdb)) throw new ApiError(400, 'bad_request', 'imdbId must look like tt1234567.');
  if (tmdbNum !== null && tmdbNum <= 0) throw new ApiError(400, 'bad_request', 'tmdbId must be a positive integer.');
  if (generic && !genericMatch) throw new ApiError(400, 'bad_request', 'genericId must look like tvdb:12345.');
  // A generic id is only a fallback: when an IMDb or TMDB id is supplied, use it
  // and ignore wrapper namespaces (e.g. mal:5114 + tt1355642) that TMDB cannot map.
  const useGeneric = !imdb && tmdbNum === null && Boolean(genericMatch);
  const genericNs = useGeneric ? genericMatch[1] : '';
  if (useGeneric && STREMIO_GENERIC_UNSUPPORTED.has(genericNs)) {
    throw new ApiError(400, 'unsupported_id', `Stremio ${genericNs}: ids cannot be matched to TMDB titles yet.`);
  }
  if (useGeneric && genericNs !== 'tvdb') {
    throw new ApiError(400, 'unsupported_id', `Stremio ${genericNs}: ids are not supported.`);
  }
  const tvdbNum = useGeneric && genericNs === 'tvdb' ? Number(genericMatch[2]) : null;
  if (tvdbNum !== null && (!Number.isInteger(tvdbNum) || tvdbNum <= 0)) {
    throw new ApiError(400, 'bad_request', 'genericId must look like tvdb:12345.');
  }
  if (tvdbNum !== null && type !== 'series') {
    throw new ApiError(400, 'bad_request', 'tvdb ids only resolve for series.');
  }
  if (!imdb && tmdbNum === null && tvdbNum === null) throw new ApiError(400, 'bad_request', 'Provide imdbId, tmdbId or tvdbId.');

  // Every candidate row (local/meta-cache/imported) must agree with a supplied
  // IMDb id; a stale/wrong tmdb id must not silently open a different title.
  const imdbMismatch = (r) => Boolean(imdb && r?.imdb_id && String(r.imdb_id).toLowerCase() !== imdb);
  let row = null;
  if (tmdbNum !== null) {
    row = get('SELECT * FROM titles WHERE id = ?', `tmdb:${type}:${tmdbNum}`);
    if (row && !imdbMismatch(row)) {
      return stremioTitlePayload(row);
    }
    if (row) row = null;
  }
  if (imdb) {
    row = get('SELECT * FROM titles WHERE imdb_id = ? AND type = ? LIMIT 1', imdb, type);
    if (row) return stremioTitlePayload(row);
    const cached = getMeta(`stremio_imdb:${type}:${imdb}`)?.value;
    if (cached) {
      row = getTitleRow(cached);
      if (row && !imdbMismatch(row)) return stremioTitlePayload(row);
      row = null;
    }
  }
  if (tmdbNum !== null) {
    const cached = getMeta(`stremio_tmdb:${type}:${tmdbNum}`)?.value;
    if (cached) {
      row = getTitleRow(cached);
      if (row && !imdbMismatch(row)) return stremioTitlePayload(row);
      row = null;
    }
  }
  if (tvdbNum !== null) {
    const cached = getMeta(`stremio_tvdb:${type}:${tvdbNum}`)?.value;
    if (cached) {
      row = getTitleRow(cached);
      if (row) return stremioTitlePayload(row);
    }
  }

  if (!tmdbConfigured()) {
    throw new ApiError(503, 'tmdb_unavailable', 'TMDB is not configured, so that Stremio title cannot be matched locally.');
  }
  const missKeys = stremioMissKeys(type, imdb, tmdbNum, tvdbNum);
  if (stremioMissed(missKeys)) {
    throw new ApiError(404, 'not_found', 'That Stremio title has no matching TMDB entry.');
  }

  let resolvedId = tmdbNum;
  let resolvedViaImdb = false;
  try {
    if (resolvedId === null && imdb) {
      const found = await tmdb.find(imdb);
      const results = type === 'series' ? found?.tv_results : found?.movie_results;
      const hit = Array.isArray(results) ? results.find((r) => Number.isInteger(Number(r?.id)) && Number(r.id) > 0) : null;
      if (!hit) throw new ApiError(404, 'not_found', 'That Stremio title has no matching TMDB entry.');
      resolvedId = Number(hit.id);
      resolvedViaImdb = true;
    } else if (resolvedId === null && tvdbNum !== null) {
      if (type !== 'series') throw new ApiError(400, 'bad_request', 'tvdb ids only resolve for series.');
      const found = await tmdb.findTvdb(tvdbNum);
      const results = found?.tv_results;
      const hit = Array.isArray(results) ? results.find((r) => Number.isInteger(Number(r?.id)) && Number(r.id) > 0) : null;
      if (!hit) throw new ApiError(404, 'not_found', 'That Stremio title has no matching TMDB entry.');
      resolvedId = Number(hit.id);
    }
    const imported = await importTmdb(type, resolvedId);
    row = getTitleRow(imported.id);
    if (!row) throw new ApiError(502, 'tmdb_error', 'TMDB import did not produce a title.');
    if (imdbMismatch(row)) {
      // Imported by tmdb id but TMDB says it is a different IMDb title: IMDb
      // wins — resolve by IMDb instead of returning/caching the wrong title.
      if (!resolvedViaImdb && imdb) {
        const found = await tmdb.find(imdb);
        const results = type === 'series' ? found?.tv_results : found?.movie_results;
        const hit = Array.isArray(results) ? results.find((r) => Number.isInteger(Number(r?.id)) && Number(r.id) > 0) : null;
        if (!hit) throw new ApiError(404, 'not_found', 'That Stremio title has no matching TMDB entry.');
        resolvedViaImdb = true;
        const reimported = await importTmdb(type, Number(hit.id));
        row = getTitleRow(reimported.id);
        if (!row) throw new ApiError(502, 'tmdb_error', 'TMDB import did not produce a title.');
      }
      if (imdbMismatch(row)) throw new ApiError(404, 'not_found', 'That Stremio title has no matching TMDB entry.');
    }
  } catch (err) {
    let mapped = err;
    if (err instanceof TmdbError) {
      if (err.status === 503) mapped = new ApiError(503, 'tmdb_unavailable', 'TMDB is not configured.');
      else if (err.status === 404) mapped = new ApiError(404, 'not_found', 'That Stremio title has no matching TMDB entry.');
      else mapped = new ApiError(502, 'tmdb_error', err.message || 'TMDB could not resolve that title.');
    }
    // Cache definitive "no matching TMDB title" misses briefly so repeated
    // lookups cannot burn TMDB quota; transient 5xx/network failures stay retryable.
    if (mapped instanceof ApiError && mapped.status === 404) rememberStremioMiss(missKeys);
    throw mapped;
  }
  if (imdb && !imdbMismatch(row)) setMeta(`stremio_imdb:${type}:${imdb}`, row.slug);
  if (row.tmdb_id) setMeta(`stremio_tmdb:${type}:${row.tmdb_id}`, row.slug);
  if (tvdbNum !== null) setMeta(`stremio_tvdb:${type}:${tvdbNum}`, row.slug);
  return stremioTitlePayload(row);
}

export async function adminTmdbSearch(q) {
  const query = String(q || '').trim().slice(0, 80);
  if (!query) return [];
  const raw = await tmdb.searchMulti(query);
  const mappedItems = raw.slice(0, 12).map((item) => {
    const type = item.media_type === 'tv' ? 'series' : 'movie';
    const mapped = mapTmdb(item, type);
    if (!mapped) return null;
    return {
      tmdbId: mapped.tmdb_id,
      type,
      title: mapped.title,
      year: mapped.year,
      rating: mapped.rating,
      overview: mapped.overview,
      poster: mapped.poster_path
        ? `${config.tmdbImageBase}/w185${mapped.poster_path}`
        : `/api/art/poster/${encodeURIComponent(mapped.id)}.svg`,
    };
  });
  return mappedItems.filter(Boolean);
}

export function catalogStats() {
  const counts = get(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN type = 'movie' THEN 1 ELSE 0 END) AS movies,
            SUM(CASE WHEN type = 'series' THEN 1 ELSE 0 END) AS series,
            SUM(CASE WHEN source = 'tmdb' THEN 1 ELSE 0 END) AS tmdb
     FROM titles`,
  );
  const episodes = get('SELECT COUNT(*) AS n FROM episodes').n;
  return {
    total: counts.total || 0,
    movies: counts.movies || 0,
    series: counts.series || 0,
    tmdb: counts.tmdb || 0,
    episodes,
  };
}
