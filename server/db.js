import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

fs.mkdirSync(path.dirname(config.dbFile), { recursive: true });

export const db = new DatabaseSync(config.dbFile);

// The DB holds provider headers/reports/progress: match the 0600 used for
// secret.key/admin-token.txt instead of inheriting the umask default.
try {
  fs.chmodSync(config.dbFile, 0o600);
} catch {
  /* best-effort */
}

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS titles (
    id TEXT PRIMARY KEY,
    tmdb_id INTEGER,
    imdb_id TEXT,
    type TEXT NOT NULL CHECK (type IN ('movie', 'series')),
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    original_title TEXT,
    overview TEXT NOT NULL DEFAULT '',
    tagline TEXT NOT NULL DEFAULT '',
    release_date TEXT,
    year INTEGER,
    runtime INTEGER,
    rating REAL NOT NULL DEFAULT 0,
    votes INTEGER NOT NULL DEFAULT 0,
    genres TEXT NOT NULL DEFAULT '[]',
    cast_members TEXT NOT NULL DEFAULT '[]',
    poster_path TEXT,
    backdrop_path TEXT,
    trailer_key TEXT,
    status TEXT NOT NULL DEFAULT 'Released',
    popularity REAL NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'tmdb',
    seasons_count INTEGER NOT NULL DEFAULT 0,
    detail_synced_at INTEGER NOT NULL DEFAULT 0,
    added_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_titles_type_pop ON titles(type, popularity DESC);
  CREATE INDEX IF NOT EXISTS idx_titles_type_rating ON titles(type, rating DESC);
  CREATE INDEX IF NOT EXISTS idx_titles_added ON titles(added_at DESC);
  CREATE INDEX IF NOT EXISTS idx_titles_tmdb ON titles(tmdb_id);
  CREATE INDEX IF NOT EXISTS idx_titles_source ON titles(source);

  CREATE TABLE IF NOT EXISTS persons (
    tmdb_id INTEGER PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    profile_path TEXT,
    biography TEXT NOT NULL DEFAULT '',
    birthday TEXT,
    deathday TEXT,
    place_of_birth TEXT,
    known_for_department TEXT,
    imdb_id TEXT,
    detail_synced_at INTEGER NOT NULL DEFAULT 0,
    added_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS seasons (
    title_id TEXT NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
    season INTEGER NOT NULL,
    name TEXT,
    overview TEXT,
    air_date TEXT,
    episode_count INTEGER NOT NULL DEFAULT 0,
    poster_path TEXT,
    synced_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (title_id, season)
  );

  CREATE TABLE IF NOT EXISTS episodes (
    title_id TEXT NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
    season INTEGER NOT NULL,
    episode INTEGER NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    overview TEXT NOT NULL DEFAULT '',
    air_date TEXT,
    runtime INTEGER,
    still_path TEXT,
    rating REAL,
    PRIMARY KEY (title_id, season, episode)
  );

  CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('direct', 'embed')),
    enabled INTEGER NOT NULL DEFAULT 1,
    priority INTEGER NOT NULL DEFAULT 100,
    movie_url TEXT,
    series_url TEXT,
    headers TEXT NOT NULL DEFAULT '{}',
    note TEXT NOT NULL DEFAULT '',
    language TEXT NOT NULL DEFAULT '',
    subtitle_languages TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS collections (
    name TEXT NOT NULL,
    title_id TEXT NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
    rank INTEGER NOT NULL,
    PRIMARY KEY (name, title_id)
  );

  CREATE TABLE IF NOT EXISTS watchlist (
    client_id TEXT NOT NULL,
    title_id TEXT NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (client_id, title_id)
  );

  CREATE TABLE IF NOT EXISTS progress (
    client_id TEXT NOT NULL,
    title_id TEXT NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
    season INTEGER NOT NULL DEFAULT 0,
    episode INTEGER NOT NULL DEFAULT 0,
    position REAL NOT NULL DEFAULT 0,
    duration REAL NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (client_id, title_id, season, episode)
  );
  CREATE INDEX IF NOT EXISTS idx_progress_client ON progress(client_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id TEXT,
    title_id TEXT,
    season INTEGER,
    episode INTEGER,
    provider_id TEXT,
    note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    resolved INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS stream_checks (
    url_hash TEXT PRIMARY KEY,
    ok INTEGER NOT NULL,
    kind TEXT,
    detail TEXT,
    codecs TEXT,
    checked_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS embed_checks (
    url_hash TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    payload TEXT NOT NULL,
    checked_at INTEGER NOT NULL
  );
`);

// Existing databases created before the language columns existed get them added in place.
{
  const providerCols = new Set(db.prepare('PRAGMA table_info(providers)').all().map((c) => c.name));
  if (!providerCols.has('language')) db.exec("ALTER TABLE providers ADD COLUMN language TEXT NOT NULL DEFAULT ''");
  if (!providerCols.has('subtitle_languages')) db.exec("ALTER TABLE providers ADD COLUMN subtitle_languages TEXT NOT NULL DEFAULT '[]'");
  const checkCols = new Set(db.prepare('PRAGMA table_info(stream_checks)').all().map((c) => c.name));
  if (!checkCols.has('codecs')) db.exec('ALTER TABLE stream_checks ADD COLUMN codecs TEXT');
  const titleCols = new Set(db.prepare('PRAGMA table_info(titles)').all().map((c) => c.name));
  if (!titleCols.has('cast_members')) {
    db.exec("ALTER TABLE titles ADD COLUMN cast_members TEXT NOT NULL DEFAULT '[]'");
    // Existing TMDB rows predate cast storage: clear their detail marker so the next
    // title visit refetches credits and backfills cast names.
    db.exec("UPDATE titles SET detail_synced_at = 0 WHERE source = 'tmdb' AND tmdb_id IS NOT NULL");
  }
}

// Rich cast (person id + character + profile) replaces name-only cast_members.
// One-time backfill: clear fresh detail markers so titles re-sync credits with
// person ids/photos on their next visit (legacy string entries still serialize).
{
  const done = db.prepare("SELECT value FROM meta WHERE key = 'cast_members_v2'").get();
  if (!done) {
    db.exec("UPDATE titles SET detail_synced_at = 0 WHERE source = 'tmdb' AND tmdb_id IS NOT NULL AND detail_synced_at != 0");
    db.prepare("INSERT OR REPLACE INTO meta (key, value, updated_at) VALUES ('cast_members_v2', '1', ?)").run(Date.now());
  }
}

// Legacy databases carried a builtin flag and a demo provider kind. Rebuild the table without
// either, dropping demo rows and any invalid kinds, then purge demo titles/reports.
// The rebuild runs in ONE transaction: a crash mid-rebuild must not leave an empty
// `providers` table with the copied rows orphaned in `providers_new`.
{
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'providers'").get()?.sql || '';
  if (/builtin/i.test(sql) || /'demo'/.test(sql)) {
    db.exec(`
      BEGIN IMMEDIATE;
      DROP TABLE IF EXISTS providers_new;
      CREATE TABLE providers_new (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('direct', 'embed')),
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 100,
        movie_url TEXT,
        series_url TEXT,
        headers TEXT NOT NULL DEFAULT '{}',
        note TEXT NOT NULL DEFAULT '',
        language TEXT NOT NULL DEFAULT '',
        subtitle_languages TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO providers_new (id, name, kind, enabled, priority, movie_url, series_url, headers, note, language, subtitle_languages, created_at, updated_at)
        SELECT id, name, kind, enabled, priority, movie_url, series_url, headers, note, language, subtitle_languages, created_at, updated_at
        FROM providers
        WHERE id != 'demo' AND kind IN ('direct', 'embed');
      DROP TABLE providers;
      ALTER TABLE providers_new RENAME TO providers;
      COMMIT;
    `);
  }
  // Recover from an interrupted pre-transactional rebuild (older builds): if a leftover
  // providers_new holds rows but providers is missing/empty, restore it.
  const leftover = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'providers_new'").get();
  if (leftover) {
    const current = db.prepare('SELECT COUNT(*) AS n FROM providers').get()?.n || 0;
    const staged = db.prepare('SELECT COUNT(*) AS n FROM providers_new').get()?.n || 0;
    if (current === 0 && staged > 0) {
      db.exec(`
        BEGIN IMMEDIATE;
        DROP TABLE providers;
        ALTER TABLE providers_new RENAME TO providers;
        COMMIT;
      `);
    } else {
      db.exec('DROP TABLE IF EXISTS providers_new');
    }
  }
  db.exec(`
    DELETE FROM reports WHERE provider_id = 'demo' OR title_id LIKE 'demo:%';
    DELETE FROM providers WHERE id = 'demo' OR kind NOT IN ('direct', 'embed');
    DELETE FROM titles WHERE source = 'demo' OR id LIKE 'demo:%';
  `);
}

export function all(sql, ...params) {
  return db.prepare(sql).all(...params);
}

export function get(sql, ...params) {
  return db.prepare(sql).get(...params) ?? null;
}

export function run(sql, ...params) {
  return db.prepare(sql).run(...params);
}

/** Synchronous-only transaction helper. fn must NOT be async or nested (L16b):
 *  an async fn would COMMIT immediately; a nested call would roll back the outer tx. */
let inTransaction = false;
export function transaction(fn) {
  if (inTransaction) throw new Error('transaction() must not be nested');
  inTransaction = true;
  try {
    db.exec('BEGIN IMMEDIATE');
    const result = fn();
    if (result && typeof result.then === 'function') {
      // Async fn: statements already ran before the first await would COMMIT
      // below. Roll back what ran, then refuse loudly (L16b).
      result.catch(() => {});
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw new Error('transaction() fn must not be async');
    }
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* connection may already have rolled back */
    }
    throw err;
  } finally {
    inTransaction = false;
  }
}

export function getMeta(key) {
  const row = get('SELECT value, updated_at FROM meta WHERE key = ?', key);
  return row ? { value: row.value, updatedAt: row.updated_at } : null;
}

export function setMeta(key, value) {
  run(
    `INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key,
    value == null ? null : String(value),
    Date.now(),
  );
}

export function closeDb() {
  try {
    db.close();
  } catch {
    /* already closed */
  }
}
