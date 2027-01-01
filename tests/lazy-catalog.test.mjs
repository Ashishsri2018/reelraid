import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startTestServer, Session } from './helpers.mjs';

// Proves Home falls back to TMDB: a cold Home syncs every collection once, and
// repeat Home, browse, genres and anime requests inside the TTL use the cache.
const hits = [];
const stremioFindHits = [];
const detailAppends = [];
let failMoviePopular = false;
let mock;
let srv;

const movie = (id, title, genreIds = [28]) => ({
  id,
  title,
  original_title: title,
  overview: `${title} overview`,
  release_date: '2024-01-01',
  genre_ids: genreIds,
  popularity: 100 - id,
  vote_average: 7.5,
  vote_count: 100,
  poster_path: `/m${id}.jpg`,
  backdrop_path: `/mb${id}.jpg`,
});

const show = (id, name, genreIds = [10765]) => ({
  id,
  name,
  original_name: name,
  overview: `${name} overview`,
  first_air_date: '2024-02-01',
  genre_ids: genreIds,
  popularity: 90 - id,
  vote_average: 8,
  vote_count: 50,
  poster_path: `/s${id}.jpg`,
  backdrop_path: `/sb${id}.jpg`,
});

before(async () => {
  mock = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const { pathname } = url;
    hits.push(pathname);
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (pathname === '/trending/movie/week') return send(200, { results: [movie(101, 'TMDB Movie A'), movie(102, 'TMDB Movie B')] });
    if (pathname === '/movie/popular') {
      if (failMoviePopular) return send(500, { status_message: 'temporary failure' });
      return send(200, { results: [movie(102, 'TMDB Movie B'), movie(103, 'TMDB Movie C')] });
    }
    if (pathname === '/find/tt0000001') {
      stremioFindHits.push('miss');
      return send(200, { movie_results: [], tv_results: [] });
    }
    if (pathname === '/find/tt0000002') {
      stremioFindHits.push('flaky');
      return send(500, { status_message: 'temporary failure' });
    }
    if (pathname === '/movie/top_rated') return send(200, { results: [movie(104, 'TMDB Movie D')] });
    if (pathname === '/movie/101') {
      detailAppends.push({ path: pathname, append: url.searchParams.get('append_to_response') });
      return send(200, {
        ...movie(101, 'TMDB Movie A'),
        runtime: 111,
        credits: {
          cast: [
            { id: 1005, name: 'Cast 5', order: 5, character: 'Role 5', profile_path: '/cast5.jpg' },
            { id: 1001, name: 'Cast 1', order: 0, character: 'Role 1', profile_path: '/cast1.jpg' },
            { id: 1012, name: 'Cast 12', order: 12, character: 'Role 12', profile_path: '/cast12.jpg' },
            { id: 1002, name: 'Cast 2', order: 2, character: 'Role 2', profile_path: '/cast2.jpg' },
            { id: 1003, name: 'Cast 3', order: 3, character: 'Role 3', profile_path: '/cast3.jpg' },
            { id: 1004, name: 'Cast 4', order: 4, character: 'Role 4', profile_path: '/cast4.jpg' },
            { id: 1011, name: 'Cast 11', order: 11, character: 'Role 11', profile_path: '/cast11.jpg' },
            { id: 1099, name: '', order: 1, character: 'Nobody', profile_path: '/castx.jpg' },
            { id: 1006, name: 'Cast 6', order: 6, character: 'Role 6', profile_path: '/cast6.jpg' },
            { id: 1007, name: 'Cast 7', order: 7, character: 'Role 7', profile_path: '/cast7.jpg' },
            { id: 1008, name: 'Cast 8', order: 8, character: 'Role 8', profile_path: '/cast8.jpg' },
            { id: 1009, name: 'Cast 9', order: 9, character: 'Role 9', profile_path: '/cast9.jpg' },
            { id: 1010, name: 'Cast 10', order: 10, character: 'Role 10', profile_path: '/cast10.jpg' },
            { id: 1001, name: 'Cast 1', order: 13, character: 'Role 1 (voice)', profile_path: '/cast1.jpg' },
          ],
        },
      });
    }
    if (pathname === '/tv/201') {
      detailAppends.push({ path: pathname, append: url.searchParams.get('append_to_response') });
      return send(200, {
        ...show(201, 'TMDB Show A'),
        number_of_seasons: 1,
        seasons: [{ season_number: 1, name: 'Season 1', episode_count: 2, air_date: '2024-02-01' }],
        credits: { cast: [{ name: 'Credits Fallback', order: 0 }] },
        aggregate_credits: {
          cast: [
            { id: 2002, name: 'Show Second', order: 1, profile_path: '/second.jpg', roles: [{ character: 'Sidekick' }] },
            { id: 2001, name: 'Show Lead', order: 0, profile_path: '/lead.jpg', roles: [{ character: 'Hero' }] },
          ],
        },
      });
    }
    if (pathname === '/person/1001') {
      return send(200, {
        id: 1001,
        name: 'Cast 1',
        profile_path: '/cast1.jpg',
        biography: 'A test biography.',
        birthday: '1990-01-02',
        place_of_birth: 'Testville',
        known_for_department: 'Acting',
        movie_credits: { cast: [{ ...movie(101, 'TMDB Movie A'), character: 'Role 1' }] },
        tv_credits: { cast: [{ ...show(201, 'TMDB Show A'), character: 'Lead' }] },
      });
    }
    if (pathname === '/tv/201/season/1') {
      return send(200, {
        season_number: 1,
        name: 'Season 1',
        episodes: [
          { season_number: 1, episode_number: 1, name: 'Pilot', air_date: '2024-02-01', runtime: 42, vote_average: 8, overview: 'p' },
          { season_number: 1, episode_number: 2, name: 'Two', air_date: '2024-02-08', runtime: 42, vote_average: 8, overview: 'q' },
        ],
      });
    }
    if (pathname === '/trending/tv/week') return send(200, { results: [show(201, 'TMDB Show A'), show(202, 'TMDB Show B')] });
    if (pathname === '/tv/popular') return send(200, { results: [show(202, 'TMDB Show B'), show(203, 'TMDB Show C')] });
    if (pathname === '/tv/top_rated') return send(200, { results: [show(204, 'TMDB Show D')] });
    if (pathname === '/discover/tv' || pathname === '/discover/movie') {
      const okFilter =
        url.searchParams.get('with_genres') === '16' && url.searchParams.get('with_original_language') === 'ja';
      if (!okFilter) return send(400, { status_message: 'discover filter missing' });
      const sort = url.searchParams.get('sort_by');
      hits[hits.length - 1] = `${pathname}?sort_by=${sort}`;
      if (pathname === '/discover/tv' && sort === 'popularity.desc') {
        return send(200, {
          results: [
            show(301, 'Anime Show A', [16, 10759]),
            show(302, 'Anime Show B', [16]),
          ],
        });
      }
      if (pathname === '/discover/tv' && sort === 'vote_average.desc') {
        return send(200, {
          results: [show(301, 'Anime Show A', [16, 10759]), show(303, 'Anime Show C', [16])],
        });
      }
      if (pathname === '/discover/movie' && sort === 'popularity.desc') {
        return send(200, { results: [movie(401, 'Anime Film A', [16])] });
      }
      return send(400, { status_message: 'unexpected discover query' });
    }
    return send(404, { status_message: 'not found' });
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const { port } = mock.address();
  srv = await startTestServer({
    TMDB_API_KEY: 'test-key',
    TMDB_API_BASE: `http://127.0.0.1:${port}`,
  });
});

after(async () => {
  await srv?.stop();
  if (mock) await new Promise((resolve) => mock.close(resolve));
});

const HOME_ROW_KEYS = [
  'trending_movies',
  'trending_series',
  'popular_movies',
  'popular_series',
  'top_movies',
  'top_series',
  'trending_anime',
  'popular_anime_movies',
  'top_anime',
];

const ALL_TMDB_ENDPOINTS = [
  '/discover/movie?sort_by=popularity.desc',
  '/discover/tv?sort_by=popularity.desc',
  '/discover/tv?sort_by=vote_average.desc',
  '/movie/popular',
  '/movie/top_rated',
  '/trending/movie/week',
  '/trending/tv/week',
  '/tv/popular',
  '/tv/top_rated',
];

test('home syncs all TMDB collections on cold start and repeat requests hit the cache', async () => {
  const s = new Session(srv.base);
  const admin = new Session(srv.base, { token: 'test-admin-token' });

  const overviewBefore = await admin.get('/api/admin/overview');
  assert.equal(overviewBefore.status, 200);
  assert.equal(overviewBefore.json.collectionsSyncedAt, null);

  // Cold Home syncs each movie, series and anime collection, then renders all nine rows.
  const homeCold = await s.get('/api/home');
  assert.equal(homeCold.status, 200);
  assert.equal(homeCold.json.tmdb, true);
  assert.deepEqual(homeCold.json.rows.map((r) => r.key), HOME_ROW_KEYS);
  assert.deepEqual(hits.slice().sort(), ALL_TMDB_ENDPOINTS);
  assert.ok(homeCold.json.rows.every((r) => r.items.every((i) => i.source === 'tmdb')));
  assert.ok(homeCold.json.rows.every((r) => r.items.every((i) => !('cast' in i))));
  assert.deepEqual(homeCold.json.billboard.map((i) => i.title), ['TMDB Movie A', 'TMDB Movie B']);

  // Repeat Home inside the TTL does not touch TMDB.
  hits.length = 0;
  const homeWarm = await s.get('/api/home');
  assert.equal(homeWarm.status, 200);
  assert.deepEqual(homeWarm.json.rows.map((r) => r.key), HOME_ROW_KEYS);
  assert.deepEqual(hits, [], 'warm Home should use cached collections');

  // Movies, Series and Anime all read the same cached collections.
  const movies = await s.get('/api/titles?type=movie&perPage=60');
  assert.equal(movies.status, 200);
  assert.equal(movies.json.total, 5); // 4 TMDB movies + 1 anime film
  assert.ok(movies.json.items.some((i) => i.title === 'TMDB Movie D' && i.source === 'tmdb'));
  assert.equal(movies.json.items.filter((i) => i.type === 'movie').length, 5);
  assert.deepEqual(hits, []);

  const moviesAgain = await s.get('/api/titles?type=movie&perPage=60');
  assert.equal(moviesAgain.json.total, 5);
  assert.deepEqual(hits, []);

  const genres = await s.get('/api/genres?type=series');
  assert.equal(genres.status, 200);
  const sciFi = genres.json.genres.find((g) => g.name === 'Sci-Fi & Fantasy');
  assert.equal(sciFi?.count, 4);
  assert.deepEqual(hits, []);

  const series = await s.get('/api/titles?type=series&perPage=60');
  assert.equal(series.status, 200);
  assert.equal(series.json.total, 7); // 4 TMDB series + 3 anime series
  assert.deepEqual(hits, []);

  const anime = await s.get('/api/titles?type=anime&perPage=60');
  assert.equal(anime.status, 200);
  assert.equal(anime.json.total, 4);
  assert.equal(anime.json.items.filter((i) => i.type === 'series').length, 3);
  assert.equal(anime.json.items.filter((i) => i.type === 'movie').length, 1);
  assert.ok(anime.json.items.every((i) => i.source === 'tmdb'));
  assert.deepEqual(hits, []);

  const animeAgain = await s.get('/api/titles?type=anime&perPage=60&genre=Animation');
  assert.equal(animeAgain.json.total, 4);
  const animeGenres = await s.get('/api/genres?type=anime');
  assert.equal(animeGenres.status, 200);
  assert.equal(animeGenres.json.genres.find((g) => g.name === 'Animation')?.count, 4);
  assert.equal(animeGenres.json.genres.find((g) => g.name === 'Action & Adventure')?.count, 1);
  assert.deepEqual(hits, [], 'cached collections should not refetch within TTL');

  const overviewAfter = await admin.get('/api/admin/overview');
  assert.ok(Number.isInteger(overviewAfter.json.collectionsSyncedAt));
});

test('partial collection sync failure backs off retries for that type until force sync', async () => {
  failMoviePopular = true;
  hits.length = 0;
  const fresh = await startTestServer({
    TMDB_API_KEY: 'test-key',
    TMDB_API_BASE: `http://127.0.0.1:${mock.address().port}`,
  });
  try {
    const s = new Session(fresh.base);
    const first = await s.get('/api/home');
    assert.equal(first.status, 200);
    assert.ok(first.json.rows.some((r) => r.key === 'trending_movies'));
    assert.equal(hits.filter((p) => p === '/movie/popular').length, 1);
    assert.equal(hits.length, 9, 'cold home syncs all nine collections once');

    hits.length = 0;
    const second = await s.get('/api/home');
    assert.equal(second.status, 200);
    assert.deepEqual(hits, [], 'failed type backs off instead of hammering TMDB');
    assert.ok(second.json.rows.some((r) => r.key === 'trending_movies'));

    failMoviePopular = false;
    const admin = new Session(fresh.base, { token: 'test-admin-token' });
    const sync = await admin.post('/api/admin/sync');
    assert.equal(sync.status, 200);
    assert.equal(sync.json.errors.length, 0);
    assert.equal(hits.filter((p) => p === '/movie/popular').length, 1);
    assert.equal(hits.length, 9, 'force sync retries even during backoff');

    hits.length = 0;
    const third = await s.get('/api/home');
    assert.equal(third.status, 200);
    assert.deepEqual(hits, [], 'success clears the retry marker and restores TTL freshness');
  } finally {
    failMoviePopular = false;
    await fresh.stop();
  }
});

test('Stremio resolve negative-caches definitive TMDB misses but not transient errors', async () => {
  stremioFindHits.length = 0;
  const s = new Session(srv.base);
  const miss1 = await s.post('/api/stremio/resolve', { type: 'movie', imdbId: 'tt0000001' });
  assert.equal(miss1.status, 404);
  const miss2 = await s.post('/api/stremio/resolve', { type: 'movie', imdbId: 'tt0000001' });
  assert.equal(miss2.status, 404);
  assert.equal(stremioFindHits.filter((x) => x === 'miss').length, 1, 'definitive miss cached');

  const flaky1 = await s.post('/api/stremio/resolve', { type: 'movie', imdbId: 'tt0000002' });
  assert.equal(flaky1.status, 502);
  const flaky2 = await s.post('/api/stremio/resolve', { type: 'movie', imdbId: 'tt0000002' });
  assert.equal(flaky2.status, 502);
  assert.equal(stremioFindHits.filter((x) => x === 'flaky').length, 2, 'transient failure retried');
});

test('TMDB detail captures top 10 unique cast names and prefers TV aggregate credits', async () => {
  detailAppends.length = 0;
  const s = new Session(srv.base);

  const movie = await s.get('/api/titles/tmdb-movie-a-2024-m101');
  assert.equal(movie.status, 200);
  assert.deepEqual(movie.json.cast, [
    'Cast 1', 'Cast 2', 'Cast 3', 'Cast 4', 'Cast 5',
    'Cast 6', 'Cast 7', 'Cast 8', 'Cast 9', 'Cast 10',
  ]);
  assert.equal(movie.json.castMembers.length, 10);
  assert.deepEqual(movie.json.castMembers[0], {
    id: 1001,
    name: 'Cast 1',
    character: 'Role 1',
    profile: 'https://image.tmdb.org/t/p/w45/cast1.jpg',
  });
  assert.ok(movie.json.castMembers.every((m) => m.profile.startsWith('https://image.tmdb.org/t/p/w45/')), 'cast faces use the low-quality w45 profile size');
  assert.deepEqual(detailAppends.find((x) => x.path === '/movie/101'), {
    path: '/movie/101',
    append: 'videos,external_ids,credits',
  });

  const showDetail = await s.get('/api/titles/tmdb-show-a-2024-s201');
  assert.equal(showDetail.status, 200);
  assert.deepEqual(showDetail.json.cast, ['Show Lead', 'Show Second']);
  assert.deepEqual(showDetail.json.castMembers.map((m) => [m.id, m.name, m.character]), [
    [2001, 'Show Lead', 'Hero'],
    [2002, 'Show Second', 'Sidekick'],
  ]);
  assert.equal(
    detailAppends.find((x) => x.path === '/tv/201')?.append,
    'videos,external_ids,aggregate_credits,credits',
  );
  assert.equal(showDetail.json.episodes.length, 2);
});

test('person endpoint serves bio and imported filmography, validates ids and caches fresh detail', async () => {
  const s = new Session(srv.base);
  const personHits = () => hits.filter((p) => p === '/person/1001').length;

  const person = await s.get('/api/person/1001');
  assert.equal(person.status, 200);
  assert.equal(person.json.id, 1001);
  assert.equal(person.json.name, 'Cast 1');
  assert.equal(person.json.profile, 'https://image.tmdb.org/t/p/w185/cast1.jpg');
  assert.equal(person.json.knownForDepartment, 'Acting');
  assert.deepEqual(person.json.movies.map((i) => [i.title, i.character, i.slug]), [
    ['TMDB Movie A', 'Role 1', 'tmdb-movie-a-2024-m101'],
  ]);
  assert.deepEqual(person.json.series.map((i) => [i.title, i.character]), [['TMDB Show A', 'Lead']]);
  assert.equal(person.json.filmography.length, 2);
  assert.equal(personHits(), 1);

  // Fresh detail is served from the persons table without another TMDB call.
  const again = await s.get('/api/person/1001');
  assert.equal(again.status, 200);
  assert.equal(again.json.name, 'Cast 1');
  assert.equal(personHits(), 1);

  const badId = await s.get('/api/person/abc');
  assert.equal(badId.status, 400);
  const zeroId = await s.get('/api/person/0');
  assert.equal(zeroId.status, 400);
  const missing = await s.get('/api/person/999999');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'not_found');
});
