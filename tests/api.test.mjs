import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startTestServer, seedCatalogFixture, Session } from './helpers.mjs';

let srv;

function insertStremioRow({ id, tmdbId = null, imdbId = null, type = 'movie', slug, title, meta = null }) {
  const db = new DatabaseSync(path.join(srv.dataDir, 'reelraid.db'));
  try {
    db.prepare(
      `INSERT INTO titles (id, tmdb_id, imdb_id, type, slug, title, original_title, overview, genres, source, added_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', 'tmdb', ?)`,
    ).run(id, tmdbId, imdbId, type, slug, title, title, `${title} overview`, Date.now());
    if (meta) {
      db.prepare('INSERT OR REPLACE INTO meta (key, value, updated_at) VALUES (?, ?, ?)').run(
        meta.key,
        meta.value,
        Date.now(),
      );
    }
  } finally {
    db.close();
  }
}

before(async () => {
  srv = await startTestServer();
  seedCatalogFixture(srv.dataDir);
});

after(async () => {
  await srv?.stop();
});

function decodeProxyToken(url, secret = 'test-secret') {
  const m = String(url).match(/^\/api\/proxy\?t=([^&]+)$/);
  assert.ok(m, `expected a /api/proxy?t=... URL, got: ${url}`);
  const [body, sig] = m[1].split('.');
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  assert.equal(sig, expected, 'proxy token signature should verify with the configured SECRET');
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  assert.ok(payload.exp > Date.now(), 'proxy token should not be expired');
  return payload;
}

/* ------------------------------------------------------------------ */
/* Shell, headers, static assets                                       */
/* ------------------------------------------------------------------ */

test('health, config, security headers and SPA shell', async () => {
  const s = new Session(srv.base);

  const health = await s.get('/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true, site: 'Reelraid', version: '1.0.0', tmdb: false });

  const cfg = await s.get('/api/config');
  assert.equal(cfg.status, 200);
  assert.deepEqual(cfg.json, {
    siteName: 'Reelraid',
    tagline: 'Movies and series. Press play.',
    tmdb: false,
    version: '1.0.0',
  });

  const home = await s.get('/');
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /^text\/html/);
  assert.equal(home.headers.get('cache-control'), 'no-cache');
  assert.match(home.headers.get('vary') || '', /Accept-Encoding/);
  assert.ok(home.headers.get('etag'), 'shell has an ETag');
  assert.match(home.text, /<div id="app">/);
  // The full app stylesheet is inlined once; no deferred/duplicate CSS sheets.
  assert.match(home.text, /<style>[\s\S]*:root[\s\S]*\.player-video[\s\S]*<\/style>/);
  assert.doesNotMatch(home.text, /data-defer-css|defer-css\.js|<link\b[^>]*\brel=["']stylesheet["']/i);
  // hls.js is no longer eager-loaded in the shell; player.js injects it lazily.
  assert.doesNotMatch(home.text, /<script[^>]*hls\.min\.js/);
  assert.match(home.text, /\/js\/app\.js/);

  // Shell gzip + ETag/304 revalidation (sensitive to Accept-Encoding representation).
  const homeGzip = await fetch(`${srv.base}/`, { headers: { 'accept-encoding': 'gzip' }, decompress: false });
  assert.equal(homeGzip.status, 200);
  assert.equal(homeGzip.headers.get('content-encoding'), 'gzip');
  assert.equal(homeGzip.headers.get('cache-control'), 'no-cache');
  const homeEtag = homeGzip.headers.get('etag');
  assert.ok(homeEtag);
  await homeGzip.arrayBuffer();
  const home304 = await fetch(`${srv.base}/`, {
    headers: { 'accept-encoding': 'gzip', 'if-none-match': homeEtag },
    decompress: false,
  });
  assert.equal(home304.status, 304);
  assert.equal((await home304.arrayBuffer()).byteLength, 0);

  // Explicit /index.html goes through the shell stamping too.
  const indexShell = await s.get('/index.html');
  assert.equal(indexShell.status, 200);
  assert.equal(indexShell.headers.get('cache-control'), 'no-cache');
  assert.ok(indexShell.text.includes('.player-video'));
  assert.ok(!indexShell.text.includes('INLINE_APP_CSS'));
  const csp = home.headers.get('content-security-policy');
  assert.ok(csp.includes("script-src 'self'"));
  assert.ok(csp.includes("object-src 'none'"));
  assert.ok(csp.includes("frame-ancestors 'self'"));
  assert.ok(csp.includes("base-uri 'none'"));
  // Stremio addons load images and media from addon hosts and are fetched by the browser.
  assert.ok(csp.includes("img-src 'self' data: https:"));
  assert.ok(csp.includes("media-src 'self' blob: https:"));
  assert.ok(csp.includes("connect-src 'self' https:"));
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(home.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(home.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(home.headers.get('x-powered-by'), null);

  // Client-side routes fall back to index.html with no-cache.
  for (const route of ['/movies', '/series', '/search?q=sintel', '/title/sintel-2010', '/watch/pioneer-one-2011?season=1&episode=1', '/list', '/admin']) {
    const res = await s.get(route);
    assert.equal(res.status, 200, `${route} status`);
    assert.equal(res.headers.get('cache-control'), 'no-cache', `${route} cache-control`);
    assert.match(res.text, /<div id="app">/, `${route} should serve the SPA shell`);
  }

  const assets = [
    ['/favicon.svg', /^image\/svg\+xml/],
    ['/css/app.css', /^text\/css/],
    ['/js/app.js', /^text\/javascript|^application\/javascript/],
    ['/js/player.js', /^text\/javascript|^application\/javascript/],
    ['/vendor/hls.min.js', /^text\/javascript|^application\/javascript/],
  ];
  for (const [asset, type] of assets) {
    const res = await s.get(asset);
    assert.equal(res.status, 200, `${asset} status`);
    assert.match(res.headers.get('content-type'), type, `${asset} content-type`);
    assert.ok(res.text.length > 100, `${asset} should be non-empty`);
  }

  // Unhashed text assets: gzip + ETag/304 revalidation, not a long max-age.
  const css = await fetch(`${srv.base}/css/app.css`, { headers: { 'accept-encoding': 'gzip' }, decompress: false });
  assert.equal(css.status, 200);
  assert.equal(css.headers.get('content-encoding'), 'gzip');
  assert.equal(css.headers.get('cache-control'), 'no-cache');
  const cssEtag = css.headers.get('etag');
  assert.ok(cssEtag, 'gzip CSS has an ETag');
  await css.arrayBuffer();
  const css304 = await fetch(`${srv.base}/css/app.css`, {
    headers: { 'accept-encoding': 'gzip', 'if-none-match': cssEtag },
    decompress: false,
  });
  assert.equal(css304.status, 304);
  assert.equal((await css304.arrayBuffer()).byteLength, 0);

  const cssPlain = await fetch(`${srv.base}/css/app.css`, { headers: { 'accept-encoding': 'identity' } });
  assert.equal(cssPlain.status, 200);
  assert.notEqual(cssPlain.headers.get('content-encoding'), 'gzip');
  const cssPlainEtag = cssPlain.headers.get('etag');
  assert.ok(cssPlainEtag);
  assert.notEqual(cssPlainEtag, cssEtag, 'each encoding has its own ETag');
  const cssPlain304 = await fetch(`${srv.base}/css/app.css`, {
    headers: { 'accept-encoding': 'identity', 'if-none-match': cssPlainEtag },
  });
  assert.equal(cssPlain304.status, 304);
  assert.equal(cssPlain304.headers.get('cache-control'), 'no-cache');
  // A gzip ETag does not validate the identity representation.
  const cssMismatch = await fetch(`${srv.base}/css/app.css`, {
    headers: { 'accept-encoding': 'identity', 'if-none-match': cssEtag },
  });
  assert.equal(cssMismatch.status, 200);

  const vendor = await s.get('/vendor/hls.min.js');
  assert.equal(vendor.headers.get('cache-control'), 'no-cache');
  assert.ok(vendor.headers.get('etag'));

  const api404 = await s.get('/api/nope');
  assert.equal(api404.status, 404);
  assert.deepEqual(api404.json, { error: { code: 'not_found', message: 'API route not found.' } });

  const bareApi = await s.get('/api');
  assert.equal(bareApi.status, 404);
  assert.equal(bareApi.json.error.code, 'not_found');

  const file404 = await s.get('/does-not-exist.js');
  assert.equal(file404.status, 404);
  assert.equal(file404.text, 'Not found');
});

test('generated poster/backdrop art serves SVG for known and unknown ids', async () => {
  const s = new Session(srv.base);
  const poster = await s.get('/api/art/poster/tmdb%3Amovie%3A7002.svg');
  assert.equal(poster.status, 200);
  assert.match(poster.headers.get('content-type'), /^image\/svg\+xml/);
  assert.match(poster.text, /^<svg/);
  assert.match(poster.text, /Sintel/);
  // Static dot pattern instead of a full-canvas feTurbulence filter (battery).
  assert.match(poster.text, /<pattern id="grain"/);
  assert.doesNotMatch(poster.text, /feTurbulence/);

  const backdrop = await s.get('/api/art/backdrop/unknown-title.svg');
  assert.equal(backdrop.status, 200);
  assert.match(backdrop.text, /^<svg/);
  assert.doesNotMatch(backdrop.text, /feTurbulence/);

  const badKind = await s.get('/api/art/banner/anything.svg');
  assert.equal(badKind.status, 404);
  assert.equal(badKind.json.error.message, 'Unknown art kind.');
});

/* ------------------------------------------------------------------ */
/* Home, browse, genres, search                                        */
/* ------------------------------------------------------------------ */

test('home returns an empty TMDB fallback when TMDB is disabled and sets an anonymous client cookie', async () => {
  const s = new Session(srv.base);
  const res = await s.get('/api/home');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { billboard: [], rows: [], tmdb: false });

  assert.equal(res.setCookies.length, 1);
  assert.match(res.setCookies[0], /^rr_cid=[0-9a-f-]{36}\.[A-Za-z0-9_-]+;/); // signed cookie: <uuid>.<hmac> (L8)
  assert.match(res.setCookies[0], /HttpOnly/);
  assert.match(res.setCookies[0], /SameSite=Lax/);
  assert.match(res.setCookies[0], /Path=\//);
  assert.match(res.setCookies[0], /Max-Age=31536000/);

  // Reusing the cookie must not mint a new one.
  const again = await s.get('/api/home');
  assert.equal(again.setCookies.length, 0);
});

test('browse filters by type, genre, query and clamps paging and sorting', async () => {
  const s = new Session(srv.base);
  await s.get('/api/list');

  const movies = await s.get('/api/titles?type=movie');
  assert.equal(movies.status, 200);
  assert.equal(movies.json.total, 8);
  assert.equal(movies.json.items.length, 8);
  assert.equal(movies.json.page, 1);
  assert.equal(movies.json.pages, 1);
  assert.ok(movies.json.items.every((i) => i.type === 'movie'));

  const series = await s.get('/api/titles?type=series');
  assert.equal(series.json.total, 2);
  assert.deepEqual(series.json.items.map((i) => i.title).sort(), ['Caminandes', 'Pioneer One']);

  const paged = await s.get('/api/titles?type=movie&perPage=3&page=2');
  assert.equal(paged.json.perPage, 3);
  assert.equal(paged.json.pages, 3);
  assert.equal(paged.json.page, 2);
  assert.equal(paged.json.items.length, 3);

  const clamped = await s.get('/api/titles?type=movie&perPage=999&page=99');
  assert.equal(clamped.json.perPage, 60);
  assert.equal(clamped.json.pages, 1);
  assert.equal(clamped.json.page, 1);

  const byTitle = await s.get('/api/titles?type=movie&sort=title');
  assert.equal(byTitle.json.items[0].title, 'Agent 327: Operation Barbershop');
  assert.deepEqual(
    byTitle.json.items.map((i) => i.title),
    [
      'Agent 327: Operation Barbershop',
      'Big Buck Bunny',
      'Coffee Run',
      'Cosmos Laundromat: First Cycle',
      'Elephants Dream',
      'Sintel',
      'Sprite Fright',
      'Tears of Steel',
    ],
  );

  const byRating = await s.get('/api/titles?type=movie&sort=rating');
  assert.equal(byRating.json.items[0].title, 'Sintel');

  const animatedMovies = await s.get('/api/titles?type=movie&genre=Animation');
  assert.equal(animatedMovies.json.total, 7);
  assert.ok(animatedMovies.json.items.every((i) => i.genres.includes('Animation')));
  assert.ok(!animatedMovies.json.items.some((i) => i.title === 'Tears of Steel'));

  const animatedSeries = await s.get('/api/titles?type=series&genre=Animation');
  assert.equal(animatedSeries.json.total, 1);
  assert.equal(animatedSeries.json.items[0].title, 'Caminandes');

  const none = await s.get('/api/titles?genre=NoSuchGenre');
  assert.equal(none.json.total, 0);
  assert.deepEqual(none.json.items, []);

  const q = await s.get('/api/titles?q=sintel');
  assert.equal(q.json.total, 1);
  assert.equal(q.json.items[0].title, 'Sintel');

  const qCase = await s.get('/api/titles?type=series&q=PIONEER');
  assert.equal(qCase.json.total, 1);
  assert.equal(qCase.json.items[0].title, 'Pioneer One');

  const qNone = await s.get('/api/titles?q=llama');
  assert.equal(qNone.json.total, 0);

  const genres = await s.get('/api/genres?type=movie');
  assert.equal(genres.status, 200);
  const movieAnimation = genres.json.genres.find((g) => g.name === 'Animation');
  assert.equal(movieAnimation.count, 7);
  assert.ok(genres.json.genres.every((g) => typeof g.name === 'string' && Number.isInteger(g.count)));

  const seriesGenres = await s.get('/api/genres?type=series');
  assert.equal(seriesGenres.json.genres.find((g) => g.name === 'Animation').count, 1);
  assert.equal(seriesGenres.json.genres.find((g) => g.name === 'Science Fiction').count, 1);

  const allGenres = await s.get('/api/genres');
  const bogusGenres = await s.get('/api/genres?type=bogus');
  assert.ok(allGenres.json.genres.length >= genres.json.genres.length);
  assert.deepEqual(bogusGenres.json, allGenres.json);
});

test('search matches local titles case-insensitively and handles empty queries', async () => {
  const s = new Session(srv.base);
  await s.get('/api/list');

  const hit = await s.get('/api/search?q=sintel');
  assert.equal(hit.status, 200);
  assert.equal(hit.json.query, 'sintel');
  assert.deepEqual(hit.json.items.map((i) => i.title), ['Sintel']);

  const upper = await s.get('/api/search?q=SINTEL');
  assert.deepEqual(upper.json.items.map((i) => i.title), ['Sintel']);

  const series = await s.get('/api/search?q=pioneer');
  assert.deepEqual(series.json.items.map((i) => i.title), ['Pioneer One']);

  const none = await s.get('/api/search?q=zzzzzz');
  assert.deepEqual(none.json.items, []);

  const empty = await s.get('/api/search?q=');
  assert.deepEqual(empty.json, { query: '', items: [] });
});

/* ------------------------------------------------------------------ */
/* Detail, seasons, episodes                                           */
/* ------------------------------------------------------------------ */

test('title detail serves movies and series with seasons and episodes', async () => {
  const s = new Session(srv.base);
  await s.get('/api/list');

  const movie = await s.get('/api/titles/sintel-2010');
  assert.equal(movie.status, 200);
  assert.equal(movie.json.id, 'tmdb:movie:7002');
  assert.equal(movie.json.title, 'Sintel');
  assert.equal(movie.json.type, 'movie');
  assert.equal(movie.json.year, 2010);
  assert.equal(movie.json.runtime, 15);
  assert.ok(movie.json.tagline.length > 0);
  assert.ok(movie.json.genres.includes('Animation'));
  assert.deepEqual(movie.json.cast, ['Mira Vale', 'Tomas Reed', 'Nadia Frost']);
  // Legacy name-only cast rows serialize as id-less, photo-less members.
  assert.deepEqual(movie.json.castMembers, [
    { id: null, name: 'Mira Vale', character: '', profile: null },
    { id: null, name: 'Tomas Reed', character: '', profile: null },
    { id: null, name: 'Nadia Frost', character: '', profile: null },
  ]);
  assert.equal(movie.json.inWatchlist, false);
  assert.equal(movie.json.progress, null);
  assert.deepEqual(movie.json.seasons, []);
  assert.deepEqual(movie.json.episodes, []);
  assert.ok(Array.isArray(movie.json.similar));
  assert.ok(movie.json.similar.length > 0);
  assert.ok(movie.json.similar.every((i) => i.type === 'movie' && i.id !== 'tmdb:movie:7002'));

  // Lookup by internal id works the same as by slug.
  const byId = await s.get('/api/titles/tmdb%3Amovie%3A7002');
  assert.equal(byId.status, 200);
  assert.equal(byId.json.slug, 'sintel-2010');

  const series = await s.get('/api/titles/pioneer-one-2011');
  assert.equal(series.status, 200);
  assert.equal(series.json.type, 'series');
  assert.deepEqual(series.json.cast, ['Elena Marsh', 'Caleb Stone']);
  assert.equal(series.json.initialSeason, 1);
  assert.deepEqual(
    series.json.seasons.map((x) => ({ season: x.season, name: x.name, episodeCount: x.episodeCount })),
    [{ season: 1, name: 'Season 1', episodeCount: 2 }],
  );
  assert.deepEqual(series.json.episodes.map((e) => [e.season, e.episode, e.name]), [
    [1, 1, 'Earthfall'],
    [1, 2, 'The Man from Mars'],
  ]);
  assert.match(series.json.episodes[0].still, /^\/api\/art\/backdrop\//);

  const missing = await s.get('/api/titles/no-such-title');
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.json, { error: { code: 'not_found', message: 'Title not found.' } });

  const season1 = await s.get('/api/titles/pioneer-one-2011/season/1');
  assert.equal(season1.status, 200);
  assert.equal(season1.json.titleId, 'tmdb:series:7101');
  assert.equal(season1.json.season, 1);
  assert.equal(season1.json.episodes.length, 2);

  const season9 = await s.get('/api/titles/pioneer-one-2011/season/9');
  assert.equal(season9.status, 200);
  assert.deepEqual(season9.json.episodes, []);

  const notSeries = await s.get('/api/titles/sintel-2010/season/1');
  assert.equal(notSeries.status, 400);
  assert.equal(notSeries.json.error.message, 'Title is not a series.');

  const badSeason = await s.get('/api/titles/pioneer-one-2011/season/abc');
  assert.equal(badSeason.status, 400);
  assert.equal(badSeason.json.error.message, 'Invalid season number.');

  const negativeSeason = await s.get('/api/titles/pioneer-one-2011/season/-1');
  assert.equal(negativeSeason.status, 400);

  const hugeSeason = await s.get('/api/titles/pioneer-one-2011/season/501');
  assert.equal(hugeSeason.status, 400);
  assert.equal(hugeSeason.json.error.message, 'Invalid season number.');

  const unknownSeason = await s.get('/api/titles/nope/season/1');
  assert.equal(unknownSeason.status, 404);
});

test('person endpoint without TMDB or a cached person is unavailable, and bad ids are rejected', async () => {
  const s = new Session(srv.base);
  const unavailable = await s.get('/api/person/555');
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.json.error.code, 'tmdb_unavailable');

  const badId = await s.get('/api/person/abc');
  assert.equal(badId.status, 400);
  assert.equal(badId.json.error.message, 'Person id must be a positive integer.');
});

/* ------------------------------------------------------------------ */
/* Sources                                                             */
/* ------------------------------------------------------------------ */

test('movie sources resolve to the seeded embed providers with TMDB ids', async () => {
  const s = new Session(srv.base);
  await s.get('/api/list');

  const res = await s.get('/api/titles/sintel-2010/sources');
  assert.equal(res.status, 200);
  assert.equal(res.json.titleId, 'tmdb:movie:7002');
  assert.equal(res.json.type, 'movie');
  assert.equal(res.json.season, null);
  assert.equal(res.json.episode, null);
  assert.deepEqual(res.json.skipped, []);
  assert.equal(res.json.sources.length, 24);
  assert.ok(
    res.json.sources.every(
      (x) =>
        x.mode === 'embed' &&
        x.kind === 'embed' &&
        x.label === 'External player' &&
        x.quality === 'Auto' &&
        x.verified === 'embed' &&
        x.language === '' &&
        Array.isArray(x.subtitleLanguages) &&
        x.subtitleLanguages.length === 0,
    ),
  );
  assert.equal(res.json.sources[0].providerId, 'vidfast');
  assert.equal(res.json.sources[0].providerName, 'VidFast');
  assert.equal(res.json.sources[0].url, 'https://vidfast.vc/movie/7002');
  assert.equal(res.json.sources.at(-1).providerId, 'rive');
  assert.equal(res.json.sources.at(-1).url, 'https://www.rivestream.app/embed?type=movie&id=7002');
});

test('public providers endpoint lists enabled providers with language metadata and no private fields', async () => {
  const s = new Session(srv.base);
  const res = await s.get('/api/providers');
  assert.equal(res.status, 200);
  assert.equal(res.json.providers.length, 24);
  assert.deepEqual(res.json.providers.map((p) => p.id), ['vidfast', 'vidnest', 'vidrift', 'vidcine', 'cinezo', 'vidcore', 'vidy', 'videm', 'vidbolt', 'vidsrc', 'vidlink', '2embed', 'autoembed', 'vixsrc', 'multiembed', 'vidprime', 'anyembed', 'cinesrc', 'mappletv', 'anthra', 'atlantic', 'vidgold', '1embed', 'rive']);
  for (const p of res.json.providers) {
    assert.deepEqual(Object.keys(p).sort(), ['id', 'kind', 'language', 'name', 'priority', 'subtitleLanguages']);
    assert.ok(!('movieUrl' in p) && !('seriesUrl' in p) && !('headers' in p) && !('note' in p));
    assert.ok(Array.isArray(p.subtitleLanguages));
  }
  assert.ok(res.json.providers.every((p) => p.kind === 'embed' && p.language === '' && p.subtitleLanguages.length === 0));
});

test('series sources require season and episode and resolve per episode', async () => {
  const s = new Session(srv.base);
  await s.get('/api/list');

  const missing = await s.get('/api/titles/pioneer-one-2011/sources');
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error.message, 'season and episode are required for a series.');

  const onlySeason = await s.get('/api/titles/pioneer-one-2011/sources?season=1');
  assert.equal(onlySeason.status, 400);

  const bad = await s.get('/api/titles/pioneer-one-2011/sources?season=abc&episode=1');
  assert.equal(bad.status, 400);

  for (const query of ['season=501&episode=1', 'season=1&episode=10001', 'season=0x1&episode=1', 'season=1&episode=1e2']) {
    const res = await s.get(`/api/titles/pioneer-one-2011/sources?${query}`);
    assert.equal(res.status, 400, query);
  }

  const ep1 = await s.get('/api/titles/pioneer-one-2011/sources?season=1&episode=1');
  assert.equal(ep1.status, 200);
  assert.equal(ep1.json.season, 1);
  assert.equal(ep1.json.episode, 1);
  assert.equal(ep1.json.sources.length, 24);
  assert.equal(ep1.json.sources[0].url, 'https://vidfast.vc/tv/7101/1/1');
  assert.equal(ep1.json.sources.at(-1).url, 'https://www.rivestream.app/embed?type=tv&id=7101&season=1&episode=1');

  const ep2 = await s.get('/api/titles/pioneer-one-2011/sources?season=1&episode=2');
  assert.equal(ep2.status, 200);
  assert.equal(ep2.json.sources.length, 24);
  assert.equal(ep2.json.sources[0].url, 'https://vidfast.vc/tv/7101/1/2');

  const ep99 = await s.get('/api/titles/pioneer-one-2011/sources?season=1&episode=99');
  assert.equal(ep99.status, 200);
  assert.equal(ep99.json.sources.length, 24);
  assert.equal(ep99.json.sources[0].url, 'https://vidfast.vc/tv/7101/1/99');

  const llm = await s.get('/api/titles/caminandes-2013/sources?season=1&episode=3');
  assert.equal(llm.status, 200);
  assert.equal(llm.json.sources.length, 24);
  assert.equal(llm.json.sources[0].url, 'https://vidfast.vc/tv/7102/1/3');

  const unknown = await s.get('/api/titles/nope/sources');
  assert.equal(unknown.status, 404);
});

/* ------------------------------------------------------------------ */
/* Watchlist, progress, reports                                        */
/* ------------------------------------------------------------------ */

test('watchlist is isolated per anonymous cookie and toggles cleanly', async () => {
  const a = new Session(srv.base);
  const b = new Session(srv.base);

  const initial = await a.get('/api/list');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.json, { watchlist: [], continue: [] });

  const on = await a.post('/api/watchlist/sintel-2010');
  assert.equal(on.status, 200);
  assert.deepEqual(on.json, { titleId: 'tmdb:movie:7002', inWatchlist: true });

  const listA = await a.get('/api/list');
  assert.equal(listA.json.watchlist.length, 1);
  assert.equal(listA.json.watchlist[0].title, 'Sintel');
  assert.equal(listA.json.watchlist[0].slug, 'sintel-2010');

  const detailA = await a.get('/api/titles/sintel-2010');
  assert.equal(detailA.json.inWatchlist, true);

  // A different browser gets its own cookie and sees nothing from A.
  const listB = await b.get('/api/list');
  assert.deepEqual(listB.json, { watchlist: [], continue: [] });
  const detailB = await b.get('/api/titles/sintel-2010');
  assert.equal(detailB.json.inWatchlist, false);

  const off = await a.post('/api/watchlist/sintel-2010');
  assert.deepEqual(off.json, { titleId: 'tmdb:movie:7002', inWatchlist: false });
  assert.deepEqual((await a.get('/api/list')).json.watchlist, []);

  const missing = await a.post('/api/watchlist/nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.message, 'Title not found.');

  // Series can be saved too, and a fresh client can save by slug.
  const series = await b.post('/api/watchlist/pioneer-one-2011');
  assert.deepEqual(series.json, { titleId: 'tmdb:series:7101', inWatchlist: true });
  assert.equal((await b.get('/api/list')).json.watchlist[0].title, 'Pioneer One');
});

test('progress tracks movies and series, resumes episodes and hides finished items', async () => {
  const s = new Session(srv.base);
  await s.get('/api/list');

  const saved = await s.post('/api/progress', { titleId: 'sintel-2010', position: 60, duration: 600 });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json, { titleId: 'tmdb:movie:7002', season: 0, episode: 0, position: 60, duration: 600 });

  let list = (await s.get('/api/list')).json;
  assert.equal(list.continue.length, 1);
  assert.equal(list.continue[0].title, 'Sintel');
  assert.equal(list.continue[0].slug, 'sintel-2010');
  assert.equal(list.continue[0].progress.position, 60);
  assert.equal(list.continue[0].progress.duration, 600);
  assert.equal(list.continue[0].progress.percent, 10);
  assert.equal(list.continue[0].progress.season, 0);
  assert.equal(list.continue[0].progress.episode, 0);

  let detail = (await s.get('/api/titles/sintel-2010')).json;
  assert.equal(detail.progress.position, 60);
  assert.equal(detail.progress.percent, 10);
  assert.equal(detail.progress.finished, false);

  // Saving again updates the same row instead of duplicating it.
  await s.post('/api/progress', { titleId: 'sintel-2010', position: 120, duration: 600 });
  list = (await s.get('/api/list')).json;
  assert.equal(list.continue.length, 1);
  assert.equal(list.continue[0].progress.percent, 20);

  // Series progress is per episode.
  const ep2 = await s.post('/api/progress', { titleId: 'pioneer-one-2011', season: 1, episode: 2, position: 150, duration: 1000 });
  assert.equal(ep2.status, 200);
  assert.deepEqual(ep2.json, { titleId: 'tmdb:series:7101', season: 1, episode: 2, position: 150, duration: 1000 });

  list = (await s.get('/api/list')).json;
  assert.equal(list.continue.length, 2);
  assert.equal(list.continue[0].title, 'Pioneer One');
  assert.equal(list.continue[0].progress.season, 1);
  assert.equal(list.continue[0].progress.episode, 2);
  assert.equal(list.continue[0].progress.percent, 15);

  detail = (await s.get('/api/titles/pioneer-one-2011')).json;
  assert.equal(detail.progress.season, 1);
  assert.equal(detail.progress.episode, 2);
  assert.equal(detail.progress.episodeName, 'The Man from Mars');
  assert.equal(detail.progress.finished, false);
  assert.equal(detail.progress.next, null);
  assert.equal(detail.initialSeason, 1);

  // Finishing episode 1 marks it finished, points at episode 2, and leaves ep 2 as the continue entry.
  await s.post('/api/progress', { titleId: 'pioneer-one-2011', season: 1, episode: 1, position: 990, duration: 1000 });
  detail = (await s.get('/api/titles/pioneer-one-2011')).json;
  assert.equal(detail.progress.finished, true);
  assert.deepEqual(detail.progress.next, { season: 1, episode: 2 });
  assert.equal(detail.progress.episodeName, 'Earthfall');

  list = (await s.get('/api/list')).json;
  const pioneerEntry = list.continue.find((i) => i.id === 'tmdb:series:7101');
  assert.equal(pioneerEntry.progress.season, 1);
  assert.equal(pioneerEntry.progress.episode, 2);
  assert.equal(pioneerEntry.progress.percent, 15);

  // A movie watched past 95% drops out of Continue Watching.
  await s.post('/api/progress', { titleId: 'sintel-2010', position: 590, duration: 600 });
  list = (await s.get('/api/list')).json;
  assert.deepEqual(list.continue.map((i) => i.id), ['tmdb:series:7101']);
  detail = (await s.get('/api/titles/sintel-2010')).json;
  assert.equal(detail.progress.finished, true);

  // Values are clamped to 24h.
  await s.post('/api/progress', { titleId: 'coffee-run-2020', position: 1e9, duration: 1e9 });
  const clamped = (await s.get('/api/titles/coffee-run-2020')).json;
  assert.equal(clamped.progress.position, 86400);
  assert.equal(clamped.progress.duration, 86400);
  assert.equal(clamped.progress.percent, 100);

  // Bad input fails closed with a clear error.
  const negative = await s.post('/api/progress', { titleId: 'sintel-2010', position: -1, duration: 600 });
  assert.equal(negative.status, 400);
  assert.equal(negative.json.error.message, 'Position and duration must be non-negative numbers.');

  const nan = await s.post('/api/progress', { titleId: 'sintel-2010', position: 'abc', duration: 600 });
  assert.equal(nan.status, 400);

  const noDuration = await s.post('/api/progress', { titleId: 'sintel-2010', position: 10 });
  assert.equal(noDuration.status, 400);

  const badEpisode = await s.post('/api/progress', { titleId: 'pioneer-one-2011', season: 1, episode: 0, position: 10, duration: 100 });
  assert.equal(badEpisode.status, 400);
  assert.equal(badEpisode.json.error.message, 'Season and episode are required for a series.');

  const badSeason = await s.post('/api/progress', { titleId: 'pioneer-one-2011', season: -1, episode: 1, position: 10, duration: 100 });
  assert.equal(badSeason.status, 400);

  for (const input of [
    { season: true, episode: 1 },
    { season: 1, episode: false },
    { season: '0x1', episode: 1 },
    { season: 1, episode: '1e2' },
    { season: '1.5', episode: 1 },
    { season: 501, episode: 1 },
    { season: 1, episode: 10001 },
  ]) {
    const res = await s.post('/api/progress', { titleId: 'pioneer-one-2011', ...input, position: 10, duration: 100 });
    assert.equal(res.status, 400, JSON.stringify(input));
  }

  const unknown = await s.post('/api/progress', { titleId: 'nope', position: 10, duration: 100 });
  assert.equal(unknown.status, 404);

  // Removing progress clears all episodes of the title for this client only.
  const removed = await s.del('/api/progress/pioneer-one-2011');
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.json, { titleId: 'tmdb:series:7101' });
  assert.deepEqual((await s.get('/api/list')).json.continue, []);
  assert.equal((await s.get('/api/titles/pioneer-one-2011')).json.progress, null);

  const removedMissing = await s.del('/api/progress/nope');
  assert.equal(removedMissing.status, 404);
});

test('continue watching advances a finished series episode and drops finales and finished movies', async () => {
  const s = new Session(srv.base);
  await s.get('/api/list');

  await s.post('/api/progress', {
    titleId: 'caminandes-2013',
    season: 1,
    episode: 1,
    position: 990,
    duration: 1000,
  });
  let list = (await s.get('/api/list')).json;
  let entry = list.continue.find((item) => item.slug === 'caminandes-2013');
  assert.ok(entry, 'finished ep1 stays in Continue Watching as next-up ep2');
  assert.equal(entry.progress.season, 1);
  assert.equal(entry.progress.episode, 2);
  assert.equal(entry.progress.position, 0);
  assert.equal(entry.progress.duration, 0);
  assert.equal(entry.progress.percent, 0);
  assert.equal(entry.progress.episodeName, 'Gran Dillama');

  const detail1 = (await s.get('/api/titles/caminandes-2013')).json;
  assert.equal(detail1.progress.finished, true);
  assert.deepEqual(detail1.progress.next, { season: 1, episode: 2 });

  await s.post('/api/progress', {
    titleId: 'caminandes-2013',
    season: 1,
    episode: 2,
    position: 1000,
    duration: 1000,
  });
  list = (await s.get('/api/list')).json;
  entry = list.continue.find((item) => item.slug === 'caminandes-2013');
  assert.ok(entry);
  assert.equal(entry.progress.season, 1);
  assert.equal(entry.progress.episode, 3);
  assert.equal(entry.progress.percent, 0);
  assert.equal(entry.progress.episodeName, 'Llamigos');

  // Finishing the finale leaves no next episode, so the series drops out.
  await s.post('/api/progress', {
    titleId: 'caminandes-2013',
    season: 1,
    episode: 3,
    position: 1000,
    duration: 1000,
  });
  assert.deepEqual((await s.get('/api/list')).json.continue, []);

  // A finished movie also drops out.
  await s.post('/api/progress', { titleId: 'sintel-2010', position: 590, duration: 600 });
  assert.deepEqual((await s.get('/api/list')).json.continue, []);
});

test('continue watching advances across seasons (episodeCount field regression)', async () => {
  const s = new Session(srv.base);
  await s.get('/api/list');
  // Add a second season to Caminandes directly in the DB.
  const db = new DatabaseSync(path.join(srv.dataDir, 'reelraid.db'));
  try {
    db.prepare(
      `INSERT INTO seasons (title_id, season, name, overview, air_date, episode_count, poster_path, synced_at)
       VALUES ('tmdb:series:7102', 2, 'Season 2', '', '2017-01-01', 1, NULL, ?)`,
    ).run(Date.now());
    db.prepare(
      `INSERT INTO episodes (title_id, season, episode, name, overview, air_date, runtime, still_path, rating)
       VALUES ('tmdb:series:7102', 2, 1, 'Return', '', '2017-01-01', 3, NULL, NULL)`,
    ).run();
  } finally {
    db.close();
  }

  await s.post('/api/progress', { titleId: 'caminandes-2013', season: 1, episode: 3, position: 1000, duration: 1000 });
  const list = (await s.get('/api/list')).json;
  const entry = list.continue.find((i) => i.slug === 'caminandes-2013');
  assert.ok(entry, 'finished S1 finale must advance to S2E1, not drop out');
  assert.deepEqual({ season: entry.progress.season, episode: entry.progress.episode }, { season: 2, episode: 1 });

  const detail = (await s.get('/api/titles/caminandes-2013')).json;
  assert.deepEqual(detail.progress.next, { season: 2, episode: 1 });
});

test('reports accept movie and series feedback and validate the payload', async () => {
  const s = new Session(srv.base);
  await s.get('/api/list');

  const movieReport = await s.post('/api/reports', {
    titleId: 'sintel-2010',
    providerId: 'vidfast',
    note: '  Audio drifts around the five minute mark.  ',
  });
  assert.equal(movieReport.status, 201);
  assert.equal(movieReport.json.titleId, 'tmdb:movie:7002');
  assert.ok(Number.isInteger(movieReport.json.id) && movieReport.json.id > 0);

  const seriesReport = await s.post('/api/reports', {
    titleId: 'pioneer-one-2011',
    season: 1,
    episode: 2,
    note: 'Subtitles out of sync.',
  });
  assert.equal(seriesReport.status, 201);
  assert.equal(seriesReport.json.titleId, 'tmdb:series:7101');
  assert.ok(seriesReport.json.id > movieReport.json.id);

  const missingTitle = await s.post('/api/reports', { titleId: 'nope', note: 'x' });
  assert.equal(missingTitle.status, 404);

  const malformed = await s.request('/api/reports', { method: 'POST', raw: '{"titleId": ' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json.error.code, 'bad_json');

  const tooLarge = await s.request('/api/reports', {
    method: 'POST',
    raw: JSON.stringify({ titleId: 'sintel-2010', note: 'a'.repeat(140_000) }),
  });
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.json.error.code, 'too_large');
});

test('Stremio resolve maps catalog ids to local titles and validates input', async () => {
  const s = new Session(srv.base);
  insertStremioRow({
    id: 'tmdb:movie:987654',
    tmdbId: 987654,
    imdbId: 'tt9876543',
    type: 'movie',
    slug: 'stremio-local-987654',
    title: 'Stremio Local Movie',
  });
  insertStremioRow({
    id: 'tmdb:series:987655',
    tmdbId: 987655,
    imdbId: 'tt9876553',
    type: 'series',
    slug: 'stremio-local-series-987655',
    title: 'Stremio Local Series',
  });
  insertStremioRow({
    id: 'tmdb:movie:987656',
    tmdbId: 987656,
    type: 'movie',
    slug: 'stremio-cache-987656',
    title: 'Stremio Cached Movie',
    meta: { key: 'stremio_imdb:movie:tt9876569', value: 'stremio-cache-987656' },
  });

  const byImdb = await s.post('/api/stremio/resolve', { type: 'movie', imdbId: 'TT9876543' });
  assert.equal(byImdb.status, 200);
  assert.equal(byImdb.json.slug, 'stremio-local-987654');
  assert.equal(byImdb.json.title.title, 'Stremio Local Movie');
  assert.equal(byImdb.json.title.type, 'movie');

  const byTmdb = await s.post('/api/stremio/resolve', { type: 'series', tmdbId: 987655 });
  assert.equal(byTmdb.status, 200);
  assert.equal(byTmdb.json.slug, 'stremio-local-series-987655');
  assert.equal(byTmdb.json.title.type, 'series');

  // An id hit wins before needing TMDB; the type still excludes mismatched rows.
  const imdbPreferred = await s.post('/api/stremio/resolve', { type: 'movie', imdbId: 'tt9876543', tmdbId: 1 });
  assert.equal(imdbPreferred.status, 200);
  assert.equal(imdbPreferred.json.slug, 'stremio-local-987654');

  // A wrapper generic id must not veto actionable IMDb/TMDB ids (AIO MAL cards
  // can post mal:5114 alongside tt1355642/_tmdbId 31911).
  for (const body of [
    { type: 'movie', imdbId: 'TT9876543', genericId: 'mal:5114' },
    { type: 'series', tmdbId: 987655, genericId: 'kitsu:123' },
  ]) {
    const res = await s.post('/api/stremio/resolve', body);
    assert.equal(res.status, 200, JSON.stringify(body));
  }
  const combinedImdb = await s.post('/api/stremio/resolve', {
    type: 'movie',
    imdbId: 'TT9876543',
    genericId: 'mal:5114',
  });
  assert.equal(combinedImdb.json.slug, 'stremio-local-987654');
  const combinedTmdb = await s.post('/api/stremio/resolve', {
    type: 'series',
    tmdbId: 987655,
    genericId: 'kitsu:123',
  });
  assert.equal(combinedTmdb.json.slug, 'stremio-local-series-987655');

  const cached = await s.post('/api/stremio/resolve', { type: 'movie', imdbId: 'tt9876569' });
  assert.equal(cached.status, 200);
  assert.equal(cached.json.slug, 'stremio-cache-987656');

  // Without TMDB configured, an unmatched or type-mismatched id cannot be imported.
  for (const body of [
    { type: 'movie', imdbId: 'tt9876553' },
    { type: 'movie', tmdbId: 987655 },
    { type: 'series', tmdbId: 999999 },
  ]) {
    const res = await s.post('/api/stremio/resolve', body);
    assert.equal(res.status, 503, JSON.stringify(body));
    assert.equal(res.json.error.code, 'tmdb_unavailable', JSON.stringify(body));
  }

  // tvdb: generic ids resolve only for series (and need TMDB); mal:/kitsu: are unsupported.
  const tvdbMovie = await s.post('/api/stremio/resolve', { type: 'movie', genericId: 'tvdb:12345' });
  assert.equal(tvdbMovie.status, 400);
  const tvdbSeries = await s.post('/api/stremio/resolve', { type: 'series', genericId: 'tvdb:12345' });
  assert.equal(tvdbSeries.status, 503, 'tvdb series needs TMDB import when uncached');
  for (const genericId of ['mal:21', 'kitsu:123', 'foo:9']) {
    const res = await s.post('/api/stremio/resolve', { type: 'series', genericId });
    assert.equal(res.status, 400, genericId);
    assert.equal(res.json.error.code, 'unsupported_id', genericId);
  }
  const badGeneric = await s.post('/api/stremio/resolve', { type: 'series', genericId: 'tvdb:abc' });
  assert.equal(badGeneric.status, 400);

  for (const body of [
    {},
    { type: 'tv', imdbId: 'tt9876543' },
    { type: 'movie' },
    { type: 'movie', imdbId: 'bad' },
    { type: 'movie', tmdbId: 'abc' },
    { type: 'movie', tmdbId: 0 },
    { type: 'movie', tmdbId: -5 },
  ]) {
    const res = await s.post('/api/stremio/resolve', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.json.error.code, 'bad_request', JSON.stringify(body));
  }
});

test('Stremio proxy route signs direct links and keeps per-item failures', async () => {
  const s = new Session(srv.base);

  for (const body of [
    {},
    { items: [] },
    { items: 'nope' },
    { items: null },
    { items: Array.from({ length: 21 }, (_, i) => ({ url: `https://93.184.216.34/${i}.mp4` })) },
  ]) {
    const res = await s.post('/api/stremio/proxy', body);
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'bad_request');
  }

  const res = await s.post('/api/stremio/proxy', {
    items: [
      {
        url: 'https://93.184.216.34/movie.mkv',
        headers: { Referer: 'https://ref.example/\r\nX-Evil: 1', Cookie: 'drop', 'User-Agent': 'Agent/1.0' },
      },
      { url: 'https://93.184.216.34/master.m3u8', resolve: false },
      { url: 'ftp://93.184.216.34/file.mp4' },
      { url: 'https://93.184.216.34/stream.avi' },
      { url: 'https://93.184.216.34/arch.mp4', resolve: false, headers: { Origin: 'https://site.example' } },
      { url: 'https://93.184.216.34/dash.mpd', resolve: false },
      {
        url: 'https://93.184.216.34/protected.mpd',
        resolve: false,
        headers: { Referer: 'https://dash.example/' },
      },
    ],
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.results.length, 7);

  const [mkv, hls, badScheme, unsupported, mp4, dash, dashHeaders] = res.json.results;
  assert.equal(mkv.ok, true);
  assert.equal(mkv.kind, 'mkv');
  const mkvPayload = decodeProxyToken(mkv.url);
  assert.equal(mkvPayload.u, 'https://93.184.216.34/movie.mkv');
  assert.equal(mkvPayload.x, 1);
  assert.equal(mkvPayload.m, undefined);
  assert.deepEqual(mkvPayload.h, { Referer: 'https://ref.example/  X-Evil: 1', 'User-Agent': 'Agent/1.0' });
  assert.equal(Object.hasOwn(mkv, 'directUrl'), false);
  assert.equal(Object.hasOwn(mkv, 'manifestProxyUrl'), false);

  assert.equal(hls.ok, true);
  assert.equal(hls.kind, 'hls');
  const hlsPayload = decodeProxyToken(hls.url);
  assert.equal(hlsPayload.u, 'https://93.184.216.34/master.m3u8');
  assert.equal(hlsPayload.x, 1);
  assert.equal(hlsPayload.m, undefined);
  assert.deepEqual(hlsPayload.h, {});
  assert.equal(hls.directUrl, 'https://93.184.216.34/master.m3u8');
  const hlsManifest = decodeProxyToken(hls.manifestProxyUrl);
  assert.equal(hlsManifest.u, 'https://93.184.216.34/master.m3u8');
  assert.equal(hlsManifest.x, 1);
  assert.equal(hlsManifest.m, 1);
  assert.deepEqual(hlsManifest.h, {});

  assert.deepEqual(badScheme, { ok: false, error: 'Invalid stream link.' });
  assert.deepEqual(unsupported, { ok: false, error: 'Unsupported stream link.' });

  assert.equal(mp4.ok, true);
  assert.equal(mp4.kind, 'mp4');
  const mp4Payload = decodeProxyToken(mp4.url);
  assert.deepEqual(mp4Payload.h, { Origin: 'https://site.example' });
  assert.equal(mp4Payload.x, 1);
  assert.equal(mp4Payload.m, undefined);
  assert.equal(Object.hasOwn(mp4, 'directUrl'), false);
  assert.equal(Object.hasOwn(mp4, 'manifestProxyUrl'), false);

  assert.equal(dash.ok, true);
  assert.equal(dash.kind, 'dash');
  const dashPayload = decodeProxyToken(dash.url);
  assert.equal(dashPayload.u, 'https://93.184.216.34/dash.mpd');
  assert.equal(dashPayload.x, 1);
  assert.equal(dashPayload.m, undefined);
  assert.deepEqual(dashPayload.h, {});
  assert.equal(dash.directUrl, 'https://93.184.216.34/dash.mpd');
  const dashManifest = decodeProxyToken(dash.manifestProxyUrl);
  assert.equal(dashManifest.u, 'https://93.184.216.34/dash.mpd');
  assert.equal(dashManifest.x, 1);
  assert.equal(dashManifest.m, 1);
  assert.deepEqual(dashManifest.h, {});

  assert.equal(dashHeaders.ok, true);
  assert.equal(dashHeaders.kind, 'dash');
  const dashHeadersPayload = decodeProxyToken(dashHeaders.url);
  assert.equal(dashHeadersPayload.u, 'https://93.184.216.34/protected.mpd');
  assert.equal(dashHeadersPayload.x, 1);
  assert.equal(dashHeadersPayload.m, undefined);
  assert.deepEqual(dashHeadersPayload.h, { Referer: 'https://dash.example/' });
  assert.equal(Object.hasOwn(dashHeaders, 'directUrl'), false);
  const dashHeadersManifest = decodeProxyToken(dashHeaders.manifestProxyUrl);
  assert.equal(dashHeadersManifest.u, 'https://93.184.216.34/protected.mpd');
  assert.equal(dashHeadersManifest.x, 1);
  assert.equal(dashHeadersManifest.m, 1);
  assert.deepEqual(dashHeadersManifest.h, { Referer: 'https://dash.example/' });
});

test('proxy route is mounted on the public API and rejects unsigned requests', async () => {
  const s = new Session(srv.base);
  const res = await s.get('/api/proxy?t=unsigned');
  assert.equal(res.status, 403);
  assert.equal(res.json.error.code, 'bad_token');
});

test('Stremio proxy and embedProbe routes enforce per-IP rate limits', async () => {
  // Fresh server process gives this test a clean per-IP limiter state.
  const fresh = await startTestServer();
  try {
    const s = new Session(fresh.base);
    const proxyBody = { items: [{ url: 'ftp://93.184.216.34/file.mp4' }] };
    for (let i = 0; i < 120; i += 1) {
      const res = await s.post('/api/stremio/proxy', proxyBody);
      assert.equal(res.status, 200, `proxy request ${i + 1}`);
    }
    const proxyLimited = await s.post('/api/stremio/proxy', proxyBody);
    assert.equal(proxyLimited.status, 429);
    assert.equal(proxyLimited.json.error.code, 'too_many_requests');
    const proxyRetry = Number(proxyLimited.headers.get('retry-after'));
    assert.ok(Number.isInteger(proxyRetry) && proxyRetry >= 1 && proxyRetry <= 60);

    // Only ?embedProbe=1 requests consume the embed-probe budget (404 avoids any outbound probe).
    for (let i = 0; i < 30; i += 1) {
      const res = await s.get('/api/titles/nope/sources?embedProbe=1');
      assert.equal(res.status, 404, `embedProbe request ${i + 1}`);
    }
    const probeLimited = await s.get('/api/titles/nope/sources?embedProbe=1');
    assert.equal(probeLimited.status, 429);
    assert.equal(probeLimited.json.error.code, 'too_many_requests');
    const probeRetry = Number(probeLimited.headers.get('retry-after'));
    assert.ok(Number.isInteger(probeRetry) && probeRetry >= 1 && probeRetry <= 60);

    const unprompted = await s.get('/api/titles/nope/sources');
    assert.equal(unprompted.status, 404);
  } finally {
    await fresh.stop();
  }
});
