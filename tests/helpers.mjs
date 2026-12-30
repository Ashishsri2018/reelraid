import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Asks the OS for an unused TCP port on loopback. */
export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Starts the real server entry point in a child process with an isolated DATA_DIR,
 * TMDB disabled, and a known admin token. Waits until /api/health answers.
 */
export async function startTestServer(overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reelraid-test-'));
  const port = await getFreePort();
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    TMDB_API_KEY: '',
    TMDB_READ_TOKEN: '',
    ADMIN_TOKEN: 'test-admin-token',
    SECRET: 'test-secret',
    PROXY_ALLOW_HOSTS: '',
    // Tests always exercise readable sources, never a stale local dist build.
    PUBLIC_DIR: 'public',
    REELRAID_ALLOW_PRIVATE_FETCH: '1',
    ...overrides,
  };
  const child = spawn(process.execPath, ['--no-warnings', 'server/index.js'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => {
    logs += d;
  });
  child.stderr.on('data', (d) => {
    logs += d;
  });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  let up = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early (code ${child.exitCode}):\n${logs}`);
    }
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        up = true;
        break;
      }
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!up) {
    child.kill('SIGKILL');
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw new Error(`Server did not start in time:\n${logs}`);
  }

  return {
    base,
    port,
    dataDir,
    child,
    get logs() {
      return logs;
    },
    async stop() {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await Promise.race([
          new Promise((r) => child.once('exit', r)),
          new Promise((r) => setTimeout(r, 5000)),
        ]);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const FIXTURE_TITLES = [
  {
    tmdbId: 7001,
    type: 'movie',
    slug: 'big-buck-bunny-2008',
    title: 'Big Buck Bunny',
    tagline: 'A big rabbit. Three small bullies. One very elaborate lesson.',
    overview:
      'A gentle giant rabbit wakes up to a forest full of bullies and decides to teach three rodents a lesson with a series of increasingly elaborate traps.',
    releaseDate: '2008-05-10',
    runtime: 10,
    rating: 8.1,
    votes: 2140,
    genres: ['Animation', 'Comedy', 'Family'],
    popularity: 96,
  },
  {
    tmdbId: 7002,
    type: 'movie',
    slug: 'sintel-2010',
    title: 'Sintel',
    tagline: 'She went looking for a dragon. She found the price of the search.',
    overview:
      'A lone huntress crosses frozen wastes in search of the dragon hatchling she raised and lost, only to find the cost of her search written in the snow.',
    releaseDate: '2010-09-27',
    runtime: 15,
    rating: 8.2,
    votes: 3980,
    genres: ['Animation', 'Fantasy', 'Adventure'],
    cast: ['Mira Vale', 'Tomas Reed', 'Nadia Frost'],
    popularity: 92,
  },
  {
    tmdbId: 7003,
    type: 'movie',
    slug: 'elephants-dream-2006',
    title: 'Elephants Dream',
    tagline: 'The machine is real. The question is who built whom.',
    overview:
      'Two strangers share a vast mechanical contraption that rearranges itself around them. One wants to reach the center; the other insists it is safer to keep the machine running.',
    releaseDate: '2006-03-24',
    runtime: 11,
    rating: 7.8,
    votes: 1520,
    genres: ['Animation', 'Science Fiction', 'Fantasy'],
    popularity: 74,
  },
  {
    tmdbId: 7004,
    type: 'movie',
    slug: 'tears-of-steel-2012',
    title: 'Tears of Steel',
    tagline: 'One mistake. One last chance to unmake it.',
    overview:
      'In a ruined Amsterdam of the near future, a group of veterans and scientists attempt to rewrite a past mistake, with a lone android and a very stubborn memory standing in the way.',
    releaseDate: '2012-09-26',
    runtime: 12,
    rating: 7.5,
    votes: 3110,
    genres: ['Science Fiction', 'Action', 'Drama'],
    popularity: 90,
  },
  {
    tmdbId: 7005,
    type: 'movie',
    slug: 'cosmos-laundromat-first-cycle-2015',
    title: 'Cosmos Laundromat: First Cycle',
    tagline: 'A sheep, a salesman, and an offer too good to run twice.',
    overview:
      'A suicidal sheep on a remote island meets a salesman who promises him the life of his dreams — then makes the mistake of running the offer twice.',
    releaseDate: '2015-08-20',
    runtime: 12,
    rating: 7.9,
    votes: 1290,
    genres: ['Animation', 'Comedy', 'Drama'],
    popularity: 81,
  },
  {
    tmdbId: 7006,
    type: 'movie',
    slug: 'sprite-fright-2021',
    title: 'Sprite Fright',
    tagline: 'The forest is adorable. That is the problem.',
    overview:
      'A group of teenagers on a forest weekend learn that the cute glowing creatures of the woods have a much older, far less friendly rulebook than their tour guide suggested.',
    releaseDate: '2021-10-28',
    runtime: 10,
    rating: 7.4,
    votes: 1870,
    genres: ['Animation', 'Horror', 'Comedy'],
    popularity: 86,
  },
  {
    tmdbId: 7007,
    type: 'movie',
    slug: 'agent-327-operation-barbershop-2017',
    title: 'Agent 327: Operation Barbershop',
    tagline: 'A haircut, a lead, and a seriously overbooked barbershop.',
    overview:
      'Dutch secret agent Agent 327 drops into a quiet barbershop for a haircut and a lead, and gets a great deal more of both than he bargained for.',
    releaseDate: '2017-05-15',
    runtime: 4,
    rating: 7.2,
    votes: 980,
    genres: ['Animation', 'Action', 'Comedy'],
    popularity: 70,
  },
  {
    tmdbId: 7008,
    type: 'movie',
    slug: 'coffee-run-2020',
    title: 'Coffee Run',
    tagline: 'She runs on coffee. All the way down to the last drop.',
    overview:
      'A woman runs — literally — on a cup of coffee, burning through every drop of fuel it gives her and every memory it drags along in its wake.',
    releaseDate: '2020-11-12',
    runtime: 3,
    rating: 6.9,
    votes: 640,
    genres: ['Animation', 'Drama', 'Comedy'],
    popularity: 66,
  },
  {
    tmdbId: 7101,
    type: 'series',
    slug: 'pioneer-one-2011',
    title: 'Pioneer One',
    tagline: 'He says he was born on Mars. The cover-up is older than the crash.',
    overview:
      'When a capsule crashes on the US–Canada border, the man inside claims he was born on Mars. A disgraced journalist and a small-town sheriff get pulled into a cover-up that is already far older than the crash.',
    releaseDate: '2011-03-16',
    runtime: 35,
    rating: 7.6,
    votes: 540,
    genres: ['Science Fiction', 'Drama', 'Mystery'],
    cast: ['Elena Marsh', 'Caleb Stone'],
    popularity: 88,
    episodes: [
      {
        season: 1,
        episode: 1,
        name: 'Earthfall',
        overview:
          'A fiery object streaks over the border. The first person on scene finds a capsule, a survivor, and a lie he is asked to believe about where the visitor came from.',
        airDate: '2011-03-16',
        runtime: 31,
      },
      {
        season: 1,
        episode: 2,
        name: 'The Man from Mars',
        overview:
          'The stranger is moved to a safe house while the story spreads, and the first version of the truth starts to crack.',
        airDate: '2011-04-11',
        runtime: 38,
      },
    ],
  },
  {
    tmdbId: 7102,
    type: 'series',
    slug: 'caminandes-2013',
    title: 'Caminandes',
    tagline: 'One llama. The entire Patagonian outdoors against him.',
    overview:
      'A stubborn llama named Koro faces fences, traffic and winter itself in a series of short animated comedies set in Patagonia. Every episode is a new, very small, very determined adventure.',
    releaseDate: '2013-11-01',
    runtime: 3,
    rating: 7.5,
    votes: 420,
    genres: ['Animation', 'Comedy', 'Family'],
    popularity: 78,
    episodes: [
      {
        season: 1,
        episode: 1,
        name: 'Llama Drama',
        overview:
          'A llama spies a tempting red fruit across the road, and nothing so silly as traffic is going to keep him from it.',
        airDate: '2013-11-01',
        runtime: 2,
      },
      {
        season: 1,
        episode: 2,
        name: 'Gran Dillama',
        overview:
          'In the Patagonian winter, one very hungry llama discovers that a fence is only the first obstacle between him and the green grass on the other side.',
        airDate: '2013-12-18',
        runtime: 2,
      },
      {
        season: 1,
        episode: 3,
        name: 'Llamigos',
        overview:
          'A freezing llama finds a suspiciously warm-looking penguin and decides they are best friends now — whether the penguin agrees or not.',
        airDate: '2016-02-04',
        runtime: 3,
      },
    ],
  },
];

/**
 * Inserts a small TMDB-shaped catalog (8 movies, 2 series, 5 episodes) directly into an
 * isolated server database. Rows carry fresh detail/season sync markers so tests with TMDB
 * disabled never attempt a detail or season fetch.
 */
export function seedCatalogFixture(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'reelraid.db'));
  const now = Date.now();
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      const insertTitle = db.prepare(
        `INSERT INTO titles (
           id, tmdb_id, imdb_id, type, slug, title, original_title, overview, tagline,
           release_date, year, runtime, rating, votes, genres, cast_members, poster_path, backdrop_path,
           trailer_key, status, popularity, source, seasons_count, detail_synced_at, added_at
         ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 'Released', ?, 'tmdb', ?, ?, ?)`,
      );
      const insertSeason = db.prepare(
        `INSERT INTO seasons (title_id, season, name, overview, air_date, episode_count, poster_path, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
      );
      const insertEpisode = db.prepare(
        `INSERT INTO episodes (title_id, season, episode, name, overview, air_date, runtime, still_path, rating)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      );
      FIXTURE_TITLES.forEach((t, index) => {
        const id = `tmdb:${t.type}:${t.tmdbId}`;
        const episodes = t.episodes || [];
        insertTitle.run(
          id,
          t.tmdbId,
          t.type,
          t.slug,
          t.title,
          t.title,
          t.overview,
          t.tagline,
          t.releaseDate,
          Number(t.releaseDate.slice(0, 4)),
          t.runtime,
          t.rating,
          t.votes,
          JSON.stringify(t.genres),
          JSON.stringify(t.cast || []),
          t.popularity,
          t.type === 'series' ? 1 : 0,
          now,
          now + index,
        );
        if (episodes.length) {
          const first = episodes[0];
          insertSeason.run(id, 1, 'Season 1', '', first.airDate, episodes.length, now);
          for (const ep of episodes) {
            insertEpisode.run(id, ep.season, ep.episode, ep.name, ep.overview, ep.airDate, ep.runtime);
          }
        }
      });
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    db.close();
  }
}

/**
 * Minimal HTTP client with an rr_cid cookie jar and an optional admin bearer token.
 * Parses JSON responses opportunistically; non-JSON bodies are left in `text`.
 */
export class Session {
  constructor(base, { token = '' } = {}) {
    this.base = base;
    this.token = token;
    this.cookie = '';
  }

  async request(pathname, { method = 'GET', body, headers = {}, raw } = {}) {
    const h = { ...headers };
    if (this.cookie) h.Cookie = this.cookie;
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    let payload;
    if (raw !== undefined) {
      payload = raw;
      if (!h['Content-Type']) h['Content-Type'] = 'application/json';
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      h['Content-Type'] = 'application/json';
    }
    const res = await fetch(this.base + pathname, { method, headers: h, body: payload });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const [pair] = sc.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0 && pair.slice(0, eq).trim() === 'rr_cid') this.cookie = pair.trim();
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    return { status: res.status, headers: res.headers, text, json, setCookies };
  }

  get(pathname, opts) {
    return this.request(pathname, { ...opts, method: 'GET' });
  }

  post(pathname, body, opts = {}) {
    return this.request(pathname, { ...opts, method: 'POST', body });
  }

  del(pathname, opts) {
    return this.request(pathname, { ...opts, method: 'DELETE' });
  }
}
