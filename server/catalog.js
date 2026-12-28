import { config, tmdbConfigured } from './config.js';
import { all, get, run, transaction, getMeta, setMeta } from './db.js';
import { ApiError, slugify, parseJson, clamp, toInt } from './util.js';
import { tmdb, mapTmdb, mapTmdbSeason, TmdbError } from './tmdb.js';
import { DEMO_TITLES } from './demo.js';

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
  const tail = t.tmdb_id ? `${t.type === 'movie' ? 'm' : 's'}${t.tmdb_id}` : `d${slugify(t.id.replace(/^demo:/, ''))}`;
  return `${slugify(t.title)}-${t.year || 'na'}-${tail}`;
}

export function upsertTitle(t) {
  const existing = get('SELECT id, slug FROM titles WHERE id = ?', t.id);
  const slug = existing?.slug || uniqueSlug(t.slug || slugFor(t), t.id);
  run(
    `INSERT INTO titles (
       id, tmdb_id, imdb_id, type, slug, title, original_title, overview, tagline,
       release_date, year, runtime, rating, votes, genres, poster_path, backdrop_path,
       trailer_key, status, popularity, source, seasons_count, detail_synced_at, added_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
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
       poster_path = COALESCE(excluded.poster_path, titles.poster_path),
       backdrop_path = COALESCE(excluded.backdrop_path, titles.backdrop_path),
       trailer_key = COALESCE(excluded.trailer_key, titles.trailer_key),
       status = excluded.status,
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
    // Cards render at ≤184 CSS px wide; w780 backdrops were only needed by the
    // billboard/detail hero, where createPlayer/poster slots override with w1280.
    backdrop: backdropUrl(row, 'w780'),
    seasonsCount: row.seasons_count,
    source: row.source,
  };
}

export function serializeTitle(row) {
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
/* Demo seeding                                                        */
/* ------------------------------------------------------------------ */

export function seedDemoCatalog() {
  const baseTime = Date.now();
  transaction(() => {
    DEMO_TITLES.forEach((d, index) => {
      const id = `demo:${d.key}`;
      const existing = get('SELECT id, slug, added_at FROM titles WHERE id = ?', id);
      const slug = existing?.slug || uniqueSlug(d.slug, id);
      const type = d.type === 'series' ? 'series' : 'movie';
      const eps = d.episodes || [];
      const seasonsCount = type === 'series' ? new Set(eps.map((e) => e.season)).size : 0;

      run(
        `INSERT INTO titles (
           id, tmdb_id, imdb_id, type, slug, title, original_title, overview, tagline,
           release_date, year, runtime, rating, votes, genres, poster_path, backdrop_path,
           trailer_key, status, popularity, source, seasons_count, detail_synced_at, added_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title, original_title = excluded.original_title, overview = excluded.overview,
           tagline = excluded.tagline, release_date = excluded.release_date, year = excluded.year,
           runtime = excluded.runtime, rating = excluded.rating, votes = excluded.votes,
           genres = excluded.genres, popularity = excluded.popularity, type = excluded.type,
           seasons_count = excluded.seasons_count, source = 'demo'`,
        id,
        null,
        null,
        type,
        slug,
        d.title,
        d.title,
        d.overview || '',
        d.tagline || '',
        d.releaseDate || null,
        d.year || Number.parseInt(String(d.releaseDate || '').slice(0, 4), 10) || null,
        d.runtime ?? null,
        d.rating ?? 0,
        d.votes ?? 0,
        JSON.stringify(d.genres || []),
        null,
        null,
        null,
        'Released',
        d.popularity ?? 50,
        'demo',
        seasonsCount,
        baseTime,
        existing?.added_at || baseTime - index * 60_000,
      );

      if (type === 'series') {
        run('DELETE FROM episodes WHERE title_id = ?', id);
        run('DELETE FROM seasons WHERE title_id = ?', id);
        const bySeason = new Map();
        for (const ep of eps) {
          if (!bySeason.has(ep.season)) bySeason.set(ep.season, []);
          bySeason.get(ep.season).push(ep);
        }
        for (const [season, list] of bySeason) {
          run(
            `INSERT INTO seasons (title_id, season, name, overview, air_date, episode_count, poster_path, synced_at)
             VALUES (?,?,?,?,?,?,?,?)`,
            id,
            season,
            `Season ${season}`,
            '',
            list[0]?.airDate || null,
            list.length,
            null,
            baseTime,
          );
          for (const ep of list) {
            run(
              `INSERT INTO episodes (title_id, season, episode, name, overview, air_date, runtime, still_path, rating)
               VALUES (?,?,?,?,?,?,?,?,?)`,
              id,
              ep.season,
              ep.episode,
              ep.name,
              ep.overview || '',
              ep.airDate || null,
              ep.runtime ?? null,
              null,
              null,
            );
          }
        }
      }
    });
  });
}

/* ------------------------------------------------------------------ */
/* TMDB collections and home                                           */
/* ------------------------------------------------------------------ */

function typeSyncKey(type) {
  return `collections_synced_at:${type}`;
}

// Databases synced before per-type timestamps existed have one shared marker covering
// movies and series only (anime joined later and always needs its own marker).
function lastSyncedFor(type) {
  const typed = getMeta(typeSyncKey(type));
  if (typed) return typed;
  return type === 'anime' ? null : getMeta('collections_synced_at');
}

function typeIsFresh(type) {
  const meta = lastSyncedFor(type);
  return Boolean(meta && Date.now() - meta.updatedAt < config.collectionsTtlMs);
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
    for (const def of defs) {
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
        succeeded += 1;
      } catch (err) {
        errors.push({ collection: def.key, error: err.message });
        console.error(`[tmdb] collection ${def.key}: ${err.message}`);
      }
    }
    if (errors.length === 0 && succeeded > 0) setMeta(typeSyncKey(type), Date.now());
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

  const results = [];
  for (const t of due) {
    results.push(await syncCollectionType(t));
  }
  return {
    succeeded: results.reduce((n, r) => n + r.succeeded, 0),
    errors: results.flatMap((r) => r.errors),
  };
}

function demoHomeRows() {
  const rows = [];
  const push = (key, label, sql, params = []) => {
    const items = all(sql, ...params).map(serializeCard);
    if (items.length) rows.push({ key, title: label, items });
  };
  push('demo_movies', 'Featured Movies', "SELECT * FROM titles WHERE type = 'movie' ORDER BY popularity DESC, rating DESC LIMIT 14");
  push('demo_series', 'Series to Binge', "SELECT * FROM titles WHERE type = 'series' ORDER BY popularity DESC, rating DESC LIMIT 14");
  push('demo_shorts', 'Quick Watches', "SELECT * FROM titles WHERE type = 'movie' AND runtime IS NOT NULL AND runtime <= 15 ORDER BY rating DESC, popularity DESC LIMIT 14");
  push('demo_new', 'Fresh on the Shelf', 'SELECT * FROM titles ORDER BY added_at DESC LIMIT 14');
  push('demo_top', 'Top Rated', 'SELECT * FROM titles WHERE rating > 0 ORDER BY rating DESC, votes DESC LIMIT 14');
  return rows;
}

// Home reads whatever collection rows are already cached; it never calls TMDB.
// Collections are filled lazily when Movies or Series is opened (or via admin sync).
export async function getHome() {
  let rows = [];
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
  const demoItems = all(
    "SELECT * FROM titles WHERE source = 'demo' ORDER BY popularity DESC, rating DESC LIMIT 14",
  ).map(serializeCard);
  if (!rows.length) {
    rows = demoHomeRows();
  } else if (demoItems.length) {
    // Keep the bundled, always-playable library one scroll away even when TMDB rows are live.
    rows.push({ key: 'demo_library', title: 'Open Library — Play Now', items: demoItems });
  }
  const pool = rows.find((r) => r.key === 'trending_movies')?.items || rows[0]?.items || [];
  // The billboard renders full-width heroes: upgrade its backdrops to w1280
  // (card rows keep the smaller w780 from serializeCard).
  const billboard = pool
    .filter((i) => i.backdrop && i.overview)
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

const SORTS = new Map([
  ['popular', 'popularity DESC, rating DESC, title COLLATE NOCASE ASC'],
  ['rating', 'rating DESC, votes DESC'],
  ['newest', 'added_at DESC'],
  ['release', 'release_date DESC NULLS LAST, popularity DESC'],
  ['title', 'title COLLATE NOCASE ASC'],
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
    where.push('EXISTS (SELECT 1 FROM json_each(titles.genres) je WHERE je.value = ?)');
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
  // request until the TTL boundary (L3 residue).
  const missedAt = detailMisses.get(row.id);
  if (!force && missedAt && Date.now() - missedAt < config.detailTtlMs) return row;
  const inFlightKey = row.id;
  if (!force && detailInFlight.has(inFlightKey)) return detailInFlight.get(inFlightKey);
  const job = ensureDetailInner(row, { force });
  if (!force) {
    detailInFlight.set(inFlightKey, job);
    job.finally(() => detailInFlight.delete(inFlightKey)).catch(() => {});
  }
  return job;
}

async function ensureDetailInner(row, { force = false } = {}) {

  const apiType = row.type === 'movie' ? 'movie' : 'tv';
  try {
    const raw = await tmdb.detail(apiType, row.tmdb_id);
    const updated = upsertTitle(mapTmdb(raw, row.type));
    transaction(() => {
      if (row.type === 'series' && Array.isArray(raw.seasons)) {
        for (const s of raw.seasons) {
          if (!Number.isInteger(Number(s.season_number))) continue;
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
      }
      run('UPDATE titles SET detail_synced_at = ? WHERE id = ?', Date.now(), updated.id);
    });
    return get('SELECT * FROM titles WHERE id = ?', updated.id);
  } catch (err) {
    console.error(`[tmdb] detail ${row.id}: ${err.message}`);
    detailMisses.set(row.id, Date.now());
    return row;
  }
}

export async function ensureSeason(titleRow, season, { force = false } = {}) {
  if (!titleRow) throw new ApiError(404, 'not_found', 'Title not found.');
  if (titleRow.type !== 'series') throw new ApiError(400, 'bad_request', 'Title is not a series.');
  if (!Number.isInteger(season) || season < 0) throw new ApiError(400, 'bad_request', 'Invalid season number.');
  if (titleRow.source !== 'tmdb') return listEpisodes(titleRow, season);

  const seasonRow = get('SELECT * FROM seasons WHERE title_id = ? AND season = ?', titleRow.id, season);
  const fresh = seasonRow && seasonRow.synced_at && Date.now() - seasonRow.synced_at < config.seasonTtlMs;
  if (fresh && !force) return listEpisodes(titleRow, season);
  const missedAt = seasonMisses.get(`${titleRow.id}:${season}`);
  if (!force && missedAt && Date.now() - missedAt < config.seasonTtlMs) return listEpisodes(titleRow, season);
  if (!force && seasonInFlight.has(`${titleRow.id}:${season}`)) {
    return seasonInFlight.get(`${titleRow.id}:${season}`);
  }
  const job = ensureSeasonInner(titleRow, season, { force });
  if (!force) {
    seasonInFlight.set(`${titleRow.id}:${season}`, job);
    job.finally(() => seasonInFlight.delete(`${titleRow.id}:${season}`)).catch(() => {});
  }
  return job;
}

async function ensureSeasonInner(titleRow, season, { force = false } = {}) {
  // Negative cache (L3): a failed/missing season is retried only after the season TTL.
  if (!force) {
    const missedAt = seasonMisses.get(`${titleRow.id}:${season}`);
    if (missedAt && Date.now() - missedAt < config.seasonTtlMs) return listEpisodes(titleRow, season);
  }

  try {
    const raw = await tmdb.season(titleRow.tmdb_id, season);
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
    seasonMisses.set(`${titleRow.id}:${season}`, Date.now());
  }
  return listEpisodes(titleRow, season);
}

function nextEpisodeRef(titleRow, season, episode, seasons) {
  const same = seasons.find((s) => s.season === season);
  if (same && (same.episode_count || 0) > 0 && episode + 1 <= same.episode_count) {
    return { season, episode: episode + 1 };
  }
  if (same && (same.episode_count || 0) === 0) {
    const nextEp = get(
      'SELECT episode FROM episodes WHERE title_id = ? AND season = ? AND episode > ? ORDER BY episode ASC LIMIT 1',
      titleRow.id,
      season,
      episode,
    );
    if (nextEp) return { season, episode: nextEp.episode };
  }
  const later = seasons
    .filter((s) => s.season !== 0 && s.season > season && (s.episode_count || 0) > 0)
    .sort((a, b) => a.season - b.season)[0];
  if (later) return { season: later.season, episode: 1 };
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
  const progress = latestProgress(cid, row, seasons);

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
  const rows = all(
    `SELECT p.season, p.episode, p.position, p.duration, p.updated_at, t.*
     FROM progress p JOIN titles t ON t.id = p.title_id
     WHERE p.client_id = ? ORDER BY p.updated_at DESC LIMIT 60`,
    cid,
  );
  const out = [];
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    const percent = r.duration > 0 ? (r.position / r.duration) * 100 : 0;
    if (r.duration > 0 && percent >= 95) continue; // finished — drop from continue row
    seen.add(r.id);
    out.push({
      ...serializeCard(r),
      progress: {
        season: r.season,
        episode: r.episode,
        position: r.position,
        duration: r.duration,
        percent: clamp(percent, 0, 100),
        updatedAt: r.updated_at,
      },
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function saveProgress(cid, input) {
  const row = getTitleRow(input.titleId);
  if (!row) throw new ApiError(404, 'not_found', 'Title not found.');
  const isSeries = row.type === 'series';
  // Strict validation (L6): missing/garbage season/episode must 400, not default to 1.
  // Clients always send numbers for series; numeric strings are accepted for compatibility.
  const strictInt = (v) => {
    if (typeof v === 'number') return Number.isInteger(v) ? v : null;
    if (typeof v === 'string' && v.trim() !== '') return toInt(v, null);
    return null;
  };
  const season = isSeries ? strictInt(input.season) : 0;
  const episode = isSeries ? strictInt(input.episode) : 0;
  if (isSeries && (season === null || episode === null || season < 0 || episode < 1 || season > 500 || episode > 10000)) {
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
  const season = seasonRaw !== null && seasonRaw >= 0 && seasonRaw <= 500 ? seasonRaw : null;
  const episode = episodeRaw !== null && episodeRaw >= 1 && episodeRaw <= 10000 ? episodeRaw : null;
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
  const row = upsertTitle(mapped);
  // Stamp the detail sync that this fetch just performed; force-refetching
  // here would burn a second TMDB call per import (M1).
  run('UPDATE titles SET detail_synced_at = ? WHERE id = ?', Date.now(), row.id);
  if (type === 'series' && Array.isArray(raw?.seasons)) {
    for (const s of raw.seasons) {
      if (!Number.isInteger(Number(s?.season_number))) continue;
      run(
        `INSERT INTO seasons (title_id, season, name, overview, air_date, episode_count, poster_path, synced_at)
         VALUES (?,?,?,?,?,?,?,0)
         ON CONFLICT(title_id, season) DO UPDATE SET
           name = excluded.name,
           overview = CASE WHEN excluded.overview != '' THEN excluded.overview ELSE seasons.overview END,
           air_date = COALESCE(excluded.air_date, seasons.air_date),
           episode_count = CASE WHEN excluded.episode_count > 0 THEN excluded.episode_count ELSE seasons.episode_count END,
           poster_path = COALESCE(excluded.poster_path, seasons.poster_path)`,
        row.id,
        Number(s.season_number),
        s.name || `Season ${s.season_number}`,
        s.overview || '',
        s.air_date || null,
        Number(s.episode_count) || 0,
        s.poster_path || null,
      );
    }
  }
  return getTitleDetail(row.slug);
}

function stremioTitlePayload(row) {
  return { slug: row.slug, title: serializeCard(row) };
}

/**
 * Maps a Stremio catalog item id (IMDb `tt...` or `tmdb:<id>`) to a local title slug,
 * importing from TMDB on a miss. Only imports metadata for the matching movie/series type.
 */
export async function resolveStremioTitle({ type, imdbId = '', tmdbId = null } = {}) {
  if (type !== 'movie' && type !== 'series') throw new ApiError(400, 'bad_request', 'Type must be movie or series.');
  const imdb = String(imdbId || '').trim().toLowerCase();
  const tmdbNum = tmdbId === null || tmdbId === undefined || tmdbId === '' ? null : toInt(tmdbId, null);
  if (imdb && !/^tt\d{5,12}$/.test(imdb)) throw new ApiError(400, 'bad_request', 'imdbId must look like tt1234567.');
  if (tmdbNum !== null && tmdbNum <= 0) throw new ApiError(400, 'bad_request', 'tmdbId must be a positive integer.');
  if (!imdb && tmdbNum === null) throw new ApiError(400, 'bad_request', 'Provide imdbId or tmdbId.');

  let row = null;
  if (tmdbNum !== null) {
    row = get('SELECT * FROM titles WHERE id = ?', `tmdb:${type}:${tmdbNum}`);
    if (row) return stremioTitlePayload(row);
  }
  if (imdb) {
    row = get('SELECT * FROM titles WHERE imdb_id = ? AND type = ? LIMIT 1', imdb, type);
    if (row) return stremioTitlePayload(row);
    const cached = getMeta(`stremio_imdb:${type}:${imdb}`)?.value;
    if (cached) {
      row = getTitleRow(cached);
      if (row) return stremioTitlePayload(row);
    }
  }
  if (tmdbNum !== null) {
    const cached = getMeta(`stremio_tmdb:${type}:${tmdbNum}`)?.value;
    if (cached) {
      row = getTitleRow(cached);
      if (row) return stremioTitlePayload(row);
    }
  }

  if (!tmdbConfigured()) {
    throw new ApiError(503, 'tmdb_unavailable', 'TMDB is not configured, so that Stremio title cannot be matched locally.');
  }

  let resolvedId = tmdbNum;
  try {
    if (resolvedId === null && imdb) {
      const found = await tmdb.find(imdb);
      const results = type === 'series' ? found?.tv_results : found?.movie_results;
      const hit = Array.isArray(results) ? results.find((r) => Number.isInteger(Number(r?.id)) && Number(r.id) > 0) : null;
      if (!hit) throw new ApiError(404, 'not_found', 'That Stremio title has no matching TMDB entry.');
      resolvedId = Number(hit.id);
    }
    const imported = await importTmdb(type, resolvedId);
    row = getTitleRow(imported.id);
    if (!row) throw new ApiError(502, 'tmdb_error', 'TMDB import did not produce a title.');
  } catch (err) {
    if (err instanceof TmdbError) {
      if (err.status === 503) throw new ApiError(503, 'tmdb_unavailable', 'TMDB is not configured.');
      if (err.status === 404) throw new ApiError(404, 'not_found', 'That Stremio title has no matching TMDB entry.');
      throw new ApiError(502, 'tmdb_error', err.message || 'TMDB could not resolve that title.');
    }
    throw err;
  }
  if (imdb) setMeta(`stremio_imdb:${type}:${imdb}`, row.slug);
  if (row.tmdb_id) setMeta(`stremio_tmdb:${type}:${row.tmdb_id}`, row.slug);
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
            SUM(CASE WHEN source = 'demo' THEN 1 ELSE 0 END) AS demo,
            SUM(CASE WHEN source = 'tmdb' THEN 1 ELSE 0 END) AS tmdb
     FROM titles`,
  );
  const episodes = get('SELECT COUNT(*) AS n FROM episodes').n;
  return {
    total: counts.total || 0,
    movies: counts.movies || 0,
    series: counts.series || 0,
    demo: counts.demo || 0,
    tmdb: counts.tmdb || 0,
    episodes,
  };
}
