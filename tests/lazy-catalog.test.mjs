import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startTestServer, Session } from './helpers.mjs';

// Proves TMDB collections are lazy: Home never calls TMDB, and each media type
// syncs only when its own browse/genres endpoint is requested.
const hits = [];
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
    if (pathname === '/movie/popular') return send(200, { results: [movie(102, 'TMDB Movie B'), movie(103, 'TMDB Movie C')] });
    if (pathname === '/movie/top_rated') return send(200, { results: [movie(104, 'TMDB Movie D')] });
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

test('home reads cached collections only; Movies and Series sync lazily per type', async () => {
  const s = new Session(srv.base);
  const admin = new Session(srv.base, { token: 'test-admin-token' });

  const overviewBefore = await admin.get('/api/admin/overview');
  assert.equal(overviewBefore.status, 200);
  assert.equal(overviewBefore.json.collectionsSyncedAt, null);

  // Cold Home: TMDB is configured, but nothing is fetched — demo rows are served.
  const homeCold = await s.get('/api/home');
  assert.equal(homeCold.status, 200);
  assert.equal(homeCold.json.tmdb, true);
  assert.deepEqual(
    homeCold.json.rows.map((r) => r.key),
    ['demo_movies', 'demo_series', 'demo_shorts', 'demo_new', 'demo_top'],
  );
  assert.deepEqual(hits, [], 'GET /api/home must not call TMDB');

  // Opening Movies syncs only the three movie collections.
  const movies = await s.get('/api/titles?type=movie&perPage=60');
  assert.equal(movies.status, 200);
  assert.equal(movies.json.total, 12); // 8 demo + 4 unique TMDB movies
  assert.ok(movies.json.items.some((i) => i.title === 'TMDB Movie D' && i.source === 'tmdb'));
  assert.deepEqual(hits.slice().sort(), ['/movie/popular', '/movie/top_rated', '/trending/movie/week']);

  // A second Movies request inside the TTL uses the cache.
  hits.length = 0;
  const moviesAgain = await s.get('/api/titles?type=movie&perPage=60');
  assert.equal(moviesAgain.json.total, 12);
  assert.deepEqual(hits, []);

  // Opening Series syncs only the three series collections (genres page triggers it too).
  hits.length = 0;
  const genres = await s.get('/api/genres?type=series');
  assert.equal(genres.status, 200);
  assert.deepEqual(hits.slice().sort(), ['/trending/tv/week', '/tv/popular', '/tv/top_rated']);
  const sciFi = genres.json.genres.find((g) => g.name === 'Sci-Fi & Fantasy');
  assert.equal(sciFi?.count, 4);

  hits.length = 0;
  const series = await s.get('/api/titles?type=series&perPage=60');
  assert.equal(series.status, 200);
  assert.equal(series.json.total, 6); // 2 demo + 4 unique TMDB series
  assert.deepEqual(hits, []);

  // Home now renders cached TMDB rows plus the demo row, still without touching TMDB.
  const homeWarm = await s.get('/api/home');
  assert.equal(homeWarm.status, 200);
  assert.deepEqual(
    homeWarm.json.rows.map((r) => r.key),
    [
      'trending_movies',
      'trending_series',
      'popular_movies',
      'popular_series',
      'top_movies',
      'top_series',
      'demo_library',
    ],
  );
  assert.equal(homeWarm.json.rows[0].items[0].title, 'TMDB Movie A');
  assert.equal(homeWarm.json.rows[1].items[0].title, 'TMDB Show A');
  assert.deepEqual(hits, []);

  // Opening Anime syncs only the three anime discover collections (series + anime films).
  hits.length = 0;
  const anime = await s.get('/api/titles?type=anime&perPage=60');
  assert.equal(anime.status, 200);
  assert.equal(anime.json.total, 4);
  assert.equal(anime.json.items.filter((i) => i.type === 'series').length, 3);
  assert.equal(anime.json.items.filter((i) => i.type === 'movie').length, 1);
  assert.ok(anime.json.items.every((i) => i.source === 'tmdb'));
  assert.deepEqual(hits.slice().sort(), [
    '/discover/movie?sort_by=popularity.desc',
    '/discover/tv?sort_by=popularity.desc',
    '/discover/tv?sort_by=vote_average.desc',
  ]);

  hits.length = 0;
  const animeAgain = await s.get('/api/titles?type=anime&perPage=60&genre=Animation');
  assert.equal(animeAgain.json.total, 4);
  const animeGenres = await s.get('/api/genres?type=anime');
  assert.equal(animeGenres.status, 200);
  assert.equal(animeGenres.json.genres.find((g) => g.name === 'Animation')?.count, 4);
  assert.equal(animeGenres.json.genres.find((g) => g.name === 'Action & Adventure')?.count, 1);
  assert.deepEqual(hits, [], 'cached anime collections should not refetch within TTL');

  // Cached anime rows join Home once synced, still without any TMDB call from Home.
  const homeWithAnime = await s.get('/api/home');
  assert.deepEqual(
    homeWithAnime.json.rows.map((r) => r.key),
    [
      'trending_movies',
      'trending_series',
      'popular_movies',
      'popular_series',
      'top_movies',
      'top_series',
      'trending_anime',
      'popular_anime_movies',
      'top_anime',
      'demo_library',
    ],
  );
  assert.deepEqual(hits, []);

  const overviewAfter = await admin.get('/api/admin/overview');
  assert.ok(Number.isInteger(overviewAfter.json.collectionsSyncedAt));
});
