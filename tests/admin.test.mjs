import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startTestServer, seedCatalogFixture, Session } from './helpers.mjs';

const ADMIN_TOKEN = 'test-admin-token';

let srv;
let admin;
let htmlServer;
let htmlBase;
let embedServer;
let embedBase;
const embedProbeLog = [];

before(async () => {
  srv = await startTestServer();
  seedCatalogFixture(srv.dataDir);
  admin = new Session(srv.base, { token: ADMIN_TOKEN });

  // Deterministic non-video upstream for the direct-provider checkStream failure path.
  htmlServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body>not a video</body></html>');
  });
  await new Promise((resolve) => htmlServer.listen(0, '127.0.0.1', resolve));
  htmlBase = `http://127.0.0.1:${htmlServer.address().port}`;

  // Deterministic embed page that allows framing and has no WAF markers.
  embedServer = http.createServer((req, res) => {
    embedProbeLog.push({ url: req.url, ua: req.headers['user-agent'] });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Mock Player</title></head><body><div id="player">ready</div></body></html>');
  });
  await new Promise((resolve) => embedServer.listen(0, '127.0.0.1', resolve));
  embedBase = `http://127.0.0.1:${embedServer.address().port}`;
});

after(async () => {
  await new Promise((resolve) => htmlServer.close(resolve));
  await new Promise((resolve) => embedServer?.close(resolve));
  await srv?.stop();
});

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */

test('admin auth checks the token and every admin route demands a bearer header', async () => {
  const anon = new Session(srv.base);

  // /auth is the only unauthenticated admin route, and it validates the token.
  const right = await anon.post('/api/admin/auth', { token: ADMIN_TOKEN });
  assert.equal(right.status, 200);
  assert.deepEqual(right.json, { ok: true });

  const wrong = await anon.post('/api/admin/auth', { token: 'not-the-token' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.json.error.code, 'unauthorized');
  assert.equal(wrong.json.error.message, 'That admin token is not right.');

  const empty = await anon.post('/api/admin/auth', {});
  assert.equal(empty.status, 401);
  assert.equal(empty.json.error.code, 'unauthorized');

  // A correct token clears the failure count recorded above.
  assert.equal((await anon.post('/api/admin/auth', { token: ADMIN_TOKEN })).status, 200);

  const routes = [
    ['GET', '/api/admin/overview'],
    ['GET', '/api/admin/providers'],
    ['POST', '/api/admin/providers'],
    ['POST', '/api/admin/providers/test'],
    ['POST', '/api/admin/providers/vidfast/test'],
    ['DELETE', '/api/admin/providers/vidfast'],
    ['GET', '/api/admin/reports'],
    ['POST', '/api/admin/reports/1/resolve'],
    ['POST', '/api/admin/sync'],
    ['GET', '/api/admin/tmdb/search?q=matrix'],
    ['POST', '/api/admin/import'],
  ];
  // Every failed guess feeds the shared per-IP backoff, so probing all routes
  // unauthenticated would throttle this loopback test client for the rest of the
  // suite. A correct token always clears the slate, so probe a few representative
  // routes and reset with /auth between probes. The hard-block path (10 failures)
  // is covered by the throttling test at the end of this file.
  for (const [method, pathname] of routes.slice(0, 2)) {
    const noToken = await anon.request(pathname, { method, body: method === 'POST' ? {} : undefined });
    assert.equal(noToken.status, 401, `${method} ${pathname} without token`);
    assert.equal(noToken.json.error.code, 'unauthorized');
    assert.equal(noToken.json.error.message, 'Admin token required.');
    assert.equal((await anon.post('/api/admin/auth', { token: ADMIN_TOKEN })).status, 200);
  }
  assert.equal(
    (await new Session(srv.base, { token: 'wrong' }).get('/api/admin/providers')).status,
    401,
    'wrong bearer token rejected',
  );
  assert.equal((await anon.post('/api/admin/auth', { token: ADMIN_TOKEN })).status, 200);

  // A Basic header is not accepted.
  assert.equal(
    (await anon.get('/api/admin/overview', { headers: { Authorization: `Basic ${ADMIN_TOKEN}` } })).status,
    401,
    'Basic header rejected',
  );
  assert.equal((await anon.post('/api/admin/auth', { token: ADMIN_TOKEN })).status, 200);
});

/* ------------------------------------------------------------------ */
/* Overview and provider listing                                       */
/* ------------------------------------------------------------------ */

test('overview reports catalog, provider, report and client counters', async () => {
  const res = await admin.get('/api/admin/overview');
  assert.equal(res.status, 200);
  assert.equal(res.json.siteName, 'Reelraid');
  assert.equal(res.json.version, '1.0.0');
  assert.equal(res.json.tmdb, false);
  assert.equal(typeof res.json.ffprobe, 'boolean');
  assert.equal(res.json.adminTokenFromEnv, true);
  assert.deepEqual(res.json.catalog, { total: 10, movies: 8, series: 2, tmdb: 10, episodes: 5 });
  assert.deepEqual(res.json.providers, { total: 24, enabled: 24, direct: 0, embed: 24 });
  assert.equal(res.json.reportsOpen, 0);
  assert.equal(res.json.watchlistEntries, 0);
  assert.equal(res.json.progressEntries, 0);
  assert.equal(res.json.collectionsSyncedAt, null);

  // Memory snapshot powers the admin overview cards and System rows.
  const mem = res.json.memory;
  assert.ok(mem && typeof mem === 'object');
  for (const key of ['rss', 'heapTotal', 'heapUsed', 'external', 'arrayBuffers']) {
    assert.equal(typeof mem.process[key], 'number');
    assert.ok(mem.process[key] >= 0);
  }
  for (const key of ['total', 'free', 'available', 'used']) {
    assert.equal(typeof mem.system[key], 'number');
    assert.ok(mem.system[key] >= 0);
  }
  assert.ok(mem.system.total > 0);
  assert.equal(mem.system.used, mem.system.total - mem.system.available);
  assert.ok(mem.container === null || typeof mem.container === 'object');
  assert.ok(['system', 'container'].includes(mem.effective.scope));
  assert.ok(mem.effective.total > 0 && mem.effective.used >= 0 && mem.effective.available >= 0);
  assert.equal(typeof mem.effective.percentUsed, 'number');
  assert.ok(Math.abs(mem.sampledAt - Date.now()) < 60_000);

  const list = await admin.get('/api/admin/providers');
  assert.equal(list.status, 200);
  assert.equal(list.json.providers.length, 24);
  const seeded = list.json.providers;
  assert.deepEqual(
    seeded.map((p) => [p.id, p.kind, p.enabled, p.priority]),
    [
      ['vidfast', 'embed', true, 10],
      ['vidnest', 'embed', true, 20],
      ['vidrift', 'embed', true, 30],
      ['vidcine', 'embed', true, 40],
      ['cinezo', 'embed', true, 50],
      ['vidcore', 'embed', true, 60],
      ['vidy', 'embed', true, 70],
      ['videm', 'embed', true, 80],
      ['vidbolt', 'embed', true, 90],
      ['vidsrc', 'embed', true, 100],
      ['vidlink', 'embed', true, 110],
      ['2embed', 'embed', true, 120],
      ['autoembed', 'embed', true, 130],
      ['vixsrc', 'embed', true, 140],
      ['multiembed', 'embed', true, 150],
      ['vidprime', 'embed', true, 160],
      ['anyembed', 'embed', true, 170],
      ['cinesrc', 'embed', true, 180],
      ['mappletv', 'embed', true, 190],
      ['anthra', 'embed', true, 200],
      ['atlantic', 'embed', true, 210],
      ['vidgold', 'embed', true, 220],
      ['1embed', 'embed', true, 230],
      ['rive', 'embed', true, 240],
    ],
  );
  for (const p of seeded) {
    assert.equal(Object.hasOwn(p, 'builtin'), false);
    assert.match(p.movieUrl, /\{tmdb\}/);
    assert.match(p.seriesUrl, /\{tmdb\}/);
    assert.match(p.seriesUrl, /\{season\}/);
    assert.match(p.seriesUrl, /\{episode\}/);
    assert.equal(p.language, '');
    assert.deepEqual(p.subtitleLanguages, []);
    assert.ok(p.note.length > 0);
  }
});

/* ------------------------------------------------------------------ */
/* Provider draft validation and template testing                      */
/* ------------------------------------------------------------------ */

test('provider drafts fail closed with specific validation errors', async () => {
  const cases = [
    [{}, 'Provider name is required.'],
    [{ name: 'X', kind: 'ftp', movieUrl: 'https://example.com/{tmdb}.mp4' }, 'Kind must be "direct" (playable MP4/HLS through the proxy) or "embed" (third-party iframe).'],
    [{ name: 'X', kind: 'embed' }, 'At least one of Movie URL or Series URL is required.'],
    [{ name: 'X', kind: 'embed', movieUrl: 'https://example.com/watch' }, 'Movie URL must identify the title with {tmdb}, {imdb} or {id}.'],
    [{ name: 'X', kind: 'embed', seriesUrl: 'https://example.com/watch/{tmdb}' }, 'Series URL must contain {season} and {episode}.'],
    [{ name: 'X', kind: 'embed', movieUrl: 'https://example.com/watch/{TMDB}' }, 'Movie URL must identify the title with {tmdb}, {imdb} or {id}.'],
    [{ name: 'X', kind: 'embed', movieUrl: 'https://example.com/watch/{tmdb}/{bogus}' }, 'Movie URL: unknown placeholder {bogus}. Allowed: {tmdb}, {imdb}, {season}, {episode}, {type}, {id}, {title}.'],
    [{ name: 'X', kind: 'embed', movieUrl: 'ftp://example.com/{tmdb}' }, 'Movie URL: only http:// and https:// templates are allowed.'],
    [{ name: 'X', kind: 'embed', movieUrl: 'not a url {tmdb}' }, 'Movie URL: not a valid URL template.'],
    [{ name: 'X', kind: 'embed', movieUrl: 'https://example.com/{tmdb}', headers: '{oops' }, 'Headers must be a JSON object, e.g. {"Referer":"https://example.com/"}.'],
    [{ name: 'X', kind: 'embed', movieUrl: 'https://example.com/{tmdb}', headers: '[1,2]' }, 'Headers must be a JSON object.'],
    [{ name: 'X', kind: 'embed', movieUrl: 'https://example.com/{tmdb}', headers: 'Referer' }, 'Headers must be a JSON object, e.g. {"Referer":"https://example.com/"}.'],
    [{ name: 'X', kind: 'embed', movieUrl: 'https://example.com/{tmdb}', headers: 'null' }, 'Headers must be a JSON object.'],
    [{ name: 'X', kind: 'embed', movieUrl: 'https://example.com/{tmdb}', priority: 1001 }, 'Priority must be an integer between 0 and 1000 (lower runs first).'],
    [{ name: 'X', kind: 'embed', movieUrl: 'https://example.com/{tmdb}', priority: -1 }, 'Priority must be an integer between 0 and 1000 (lower runs first).'],
    [{ name: 'X', kind: 'embed', movieUrl: 'https://example.com/{tmdb}', priority: 'soon' }, 'Priority must be an integer between 0 and 1000 (lower runs first).'],
  ];
  for (const [draft, message] of cases) {
    const res = await admin.post('/api/admin/providers/test', draft);
    assert.equal(res.status, 400, `${JSON.stringify(draft)} → ${res.status} ${res.text}`);
    assert.equal(res.json.error.code, 'bad_request');
    assert.equal(res.json.error.message, message, JSON.stringify(draft));
  }
});

test('embed draft template test probes the sample page and reports framing/WAF status', async () => {
  const res = await admin.post('/api/admin/providers/test', {
    name: 'Sample Embeds',
    kind: 'embed',
    movieUrl: `${embedBase}/movie/{tmdb}?imdb={imdb}&slug={title}`,
    seriesUrl: `${embedBase}/series/{tmdb}/{season}/{episode}?type={type}`,
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.kind, 'embed');
  assert.equal(res.json.results.length, 2);

  assert.equal(res.json.results[0].target, 'Movie template');
  assert.equal(res.json.results[0].ok, true);
  assert.equal(res.json.results[0].url, `${embedBase}/movie/550?imdb=tt0137523&slug=fight-club-1999-m550`);
  assert.equal(res.json.results[0].status, 'ok');
  assert.equal(res.json.results[0].frameBlocked, false);
  assert.match(res.json.results[0].detail, /Embed page responded 200/);

  assert.equal(res.json.results[1].target, 'Series template');
  assert.equal(res.json.results[1].ok, true);
  assert.equal(res.json.results[1].url, `${embedBase}/series/1399/1/1?type=series`);
  assert.ok(embedProbeLog.some((e) => e.url === '/movie/550?imdb=tt0137523&slug=fight-club-1999-m550'));
  assert.ok(embedProbeLog.some((e) => e.url === '/series/1399/1/1?type=series'));
});

test('direct draft template test probes the URL and reports a web page as not playable', async () => {
  const res = await admin.post('/api/admin/providers/test', {
    name: 'Broken Direct',
    kind: 'direct',
    movieUrl: `${htmlBase}/watch/{tmdb}.mp4`,
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.kind, 'direct');
  assert.equal(res.json.results.length, 1);
  assert.equal(res.json.results[0].target, 'Movie template');
  assert.equal(res.json.results[0].url, `${htmlBase}/watch/550.mp4`);
  assert.equal(res.json.results[0].ok, false);
  assert.equal(res.json.results[0].detail, 'URL returned a web page, not a video stream');
});

/* ------------------------------------------------------------------ */
/* Provider CRUD                                                       */
/* ------------------------------------------------------------------ */

test('creating a provider by name refuses to overwrite an existing derived id', async () => {
  const before = await admin.get('/api/admin/providers');
  const seeded = before.json.providers.find((p) => p.id === 'vidfast');
  assert.ok(seeded);
  assert.equal(seeded.kind, 'embed');

  const collision = await admin.post('/api/admin/providers', {
    name: 'VidFast',
    kind: 'direct',
    movieUrl: 'https://example.com/{tmdb}.mp4',
    priority: 1,
    note: 'should not replace seeded row',
  });
  assert.equal(collision.status, 409);
  assert.equal(collision.json.error.code, 'conflict');
  assert.match(collision.json.error.message, /vidfast/);

  const after = await admin.get('/api/admin/providers');
  assert.equal(after.json.providers.length, before.json.providers.length);
  assert.deepEqual(after.json.providers.find((p) => p.id === 'vidfast'), seeded);
});

test('embed providers can be added, updated in place and deleted with sanitized headers and ids', async () => {
  const created = await admin.post('/api/admin/providers', {
    name: '  My Embeds!  ',
    kind: 'embed',
    movieUrl: `${embedBase}/movie/{tmdb}`,
    seriesUrl: `${embedBase}/series/{tmdb}/{season}/{episode}`,
    headers: {
      Referer: 'https://embed.example.com/\r\nX-Injected: 1',
      'User-Agent': 'ReelraidTest/1.0',
      'X-Not-Allowed': 'nope',
      Origin: 42,
    },
    priority: 20,
    note: '  mirror one  ',
    enabled: true,
    language: ' ES ',
    subtitleLanguages: 'EN, es, pt-BR, es',
  });
  assert.equal(created.status, 201);
  const p = created.json.provider;
  assert.equal(p.id, 'my-embeds');
  assert.equal(p.name, 'My Embeds!');
  assert.equal(p.kind, 'embed');
  assert.equal(p.enabled, true);
  assert.equal(p.priority, 20);
  assert.equal(p.language, 'es');
  assert.deepEqual(p.subtitleLanguages, ['en', 'es', 'pt-br']);
  assert.equal(p.movieUrl, `${embedBase}/movie/{tmdb}`);
  assert.equal(p.seriesUrl, `${embedBase}/series/{tmdb}/{season}/{episode}`);
  // CR and LF each collapse to a space, so header injection cannot survive.
  assert.deepEqual(p.headers, {
    Referer: 'https://embed.example.com/  X-Injected: 1',
    'User-Agent': 'ReelraidTest/1.0',
  });
  assert.equal(p.note, 'mirror one');
  assert.equal(Object.hasOwn(p, 'builtin'), false);

  let list = await admin.get('/api/admin/providers');
  assert.equal(list.json.providers.length, 25);
  assert.equal(list.json.providers.filter((x) => x.id === 'my-embeds').length, 1);
  let overview = await admin.get('/api/admin/overview');
  assert.deepEqual(overview.json.providers, { total: 25, enabled: 25, direct: 0, embed: 25 });

  // Unknown provider in a test call is a 404.
  const unknownTest = await admin.post('/api/admin/providers/nope/test');
  assert.equal(unknownTest.status, 404);
  assert.equal(unknownTest.json.error.message, 'Provider not found.');

  // Testing a saved embed provider probes the built URLs and forwards sanitized provider headers.
  embedProbeLog.length = 0;
  const tested = await admin.post('/api/admin/providers/my-embeds/test');
  assert.equal(tested.status, 200);
  assert.equal(tested.json.ok, true);
  assert.equal(tested.json.kind, 'embed');
  assert.deepEqual(tested.json.results.map((r) => r.url), [
    `${embedBase}/movie/550`,
    `${embedBase}/series/1399/1/1`,
  ]);
  assert.ok(tested.json.results.every((r) => r.status === 'ok' && !r.frameBlocked));
  assert.deepEqual(embedProbeLog.map((e) => e.url).sort(), ['/movie/550', '/series/1399/1/1']);
  assert.ok(embedProbeLog.some((e) => e.ua === 'ReelraidTest/1.0'));

  // Updating by id edits in place; fields omitted from the body keep their stored values.
  const updated = await admin.post('/api/admin/providers', {
    id: 'my-embeds',
    name: 'My Embeds v2',
    kind: 'embed',
    movieUrl: `${embedBase}/v2/movie/{id}`,
    priority: 5,
    enabled: false,
  });
  assert.equal(updated.status, 201);
  assert.equal(updated.json.provider.id, 'my-embeds');
  assert.equal(updated.json.provider.name, 'My Embeds v2');
  assert.equal(updated.json.provider.movieUrl, `${embedBase}/v2/movie/{id}`);
  assert.equal(updated.json.provider.seriesUrl, `${embedBase}/series/{tmdb}/{season}/{episode}`);
  assert.equal(updated.json.provider.priority, 5);
  assert.equal(updated.json.provider.enabled, false);
  assert.equal(updated.json.provider.note, 'mirror one');
  assert.equal(updated.json.provider.language, 'es');
  assert.deepEqual(updated.json.provider.subtitleLanguages, ['en', 'es', 'pt-br']);
  assert.deepEqual(updated.json.provider.headers, {
    Referer: 'https://embed.example.com/  X-Injected: 1',
    'User-Agent': 'ReelraidTest/1.0',
  });

  list = await admin.get('/api/admin/providers');
  assert.equal(list.json.providers.filter((x) => x.id === 'my-embeds').length, 1);
  overview = await admin.get('/api/admin/overview');
  assert.deepEqual(overview.json.providers, { total: 25, enabled: 24, direct: 0, embed: 25 });

  // Disabled providers disappear from the public settings list, then return with updated metadata.
  const pubSession = new Session(srv.base);
  let publicProviders = await pubSession.get('/api/providers');
  assert.equal(publicProviders.json.providers.length, 24);
  assert.ok(!publicProviders.json.providers.some((x) => x.id === 'my-embeds'));
  assert.ok(!('headers' in publicProviders.json.providers[0]) && !('movieUrl' in publicProviders.json.providers[0]));

  // Updating with a partial body keeps the existing fields it did not mention.
  const partial = await admin.post('/api/admin/providers', {
    id: 'my-embeds',
    enabled: true,
    language: 'FR',
    subtitleLanguages: ['fr', 'en', 'fr'],
  });
  assert.equal(partial.status, 201);
  assert.equal(partial.json.provider.name, 'My Embeds v2');
  assert.equal(partial.json.provider.movieUrl, `${embedBase}/v2/movie/{id}`);
  assert.equal(partial.json.provider.enabled, true);
  assert.equal(partial.json.provider.language, 'fr');
  assert.deepEqual(partial.json.provider.subtitleLanguages, ['fr', 'en']);

  publicProviders = await pubSession.get('/api/providers');
  assert.equal(publicProviders.json.providers.length, 25);
  const publicMine = publicProviders.json.providers.find((x) => x.id === 'my-embeds');
  assert.deepEqual(publicMine, { id: 'my-embeds', name: 'My Embeds v2', kind: 'embed', priority: 5, language: 'fr', subtitleLanguages: ['fr', 'en'] });
  assert.deepEqual(Object.keys(publicMine).sort(), ['id', 'kind', 'language', 'name', 'priority', 'subtitleLanguages']);

  // Validation failures never persist anything — including bad language codes.
  const bad = await admin.post('/api/admin/providers', { name: 'Bad', kind: 'embed', movieUrl: 'not-a-url' });
  assert.equal(bad.status, 400);
  const badLanguage = await admin.post('/api/admin/providers', { id: 'my-embeds', language: 'english!' });
  assert.equal(badLanguage.status, 400);
  assert.match(badLanguage.json.error.message, /^Language must be a language code/);
  const badSubtitles = await admin.post('/api/admin/providers', { id: 'my-embeds', subtitleLanguages: 'en, not a code!' });
  assert.equal(badSubtitles.status, 400);
  assert.match(badSubtitles.json.error.message, /^Subtitle languages must be/);
  const still = await admin.get('/api/admin/providers');
  assert.equal(still.json.providers.length, 25);
  const stillMine = still.json.providers.find((x) => x.id === 'my-embeds');
  assert.equal(stillMine.language, 'fr');
  assert.deepEqual(stillMine.subtitleLanguages, ['fr', 'en']);
  assert.equal(stillMine.name, 'My Embeds v2');

  const removed = await admin.del('/api/admin/providers/my-embeds');
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.json, { id: 'my-embeds' });

  const gone = await admin.del('/api/admin/providers/my-embeds');
  assert.equal(gone.status, 404);
  assert.equal(gone.json.error.message, 'Provider not found.');

  overview = await admin.get('/api/admin/overview');
  assert.deepEqual(overview.json.providers, { total: 24, enabled: 24, direct: 0, embed: 24 });
});

/* ------------------------------------------------------------------ */
/* Seeded providers                                                    */
/* ------------------------------------------------------------------ */

test('seeded embed providers can be disabled and re-enabled and sources follow', async () => {
  const pub = new Session(srv.base);
  await pub.get('/api/list');
  const before = await pub.get('/api/titles/sintel-2010/sources');
  assert.equal(before.status, 200);
  assert.equal(before.json.sources.length, 24);
  assert.equal(before.json.sources[0].providerId, 'vidfast');
  assert.deepEqual(before.json.skipped, []);

  const badPriority = await admin.post('/api/admin/providers', { id: 'vidfast', priority: 5000 });
  assert.equal(badPriority.status, 400);
  assert.equal(badPriority.json.error.message, 'Priority must be an integer between 0 and 1000 (lower runs first).');

  const disabled = await admin.post('/api/admin/providers', { id: 'vidfast', enabled: false, priority: 5 });
  assert.equal(disabled.status, 201);
  assert.equal(disabled.json.provider.enabled, false);
  assert.equal(disabled.json.provider.priority, 5);
  assert.equal(disabled.json.provider.kind, 'embed');

  const off = await pub.get('/api/titles/sintel-2010/sources');
  assert.equal(off.status, 200);
  assert.equal(off.json.sources.length, 23);
  assert.ok(!off.json.sources.some((s) => s.providerId === 'vidfast'));
  assert.deepEqual(off.json.skipped, []);

  const overview = await admin.get('/api/admin/overview');
  assert.deepEqual(overview.json.providers, { total: 24, enabled: 23, direct: 0, embed: 24 });

  const enabled = await admin.post('/api/admin/providers', { id: 'vidfast', enabled: true, priority: 10 });
  assert.equal(enabled.status, 201);
  assert.equal(enabled.json.provider.enabled, true);
  assert.equal(enabled.json.provider.priority, 10);

  const after = await pub.get('/api/titles/sintel-2010/sources');
  assert.equal(after.json.sources.length, 24);
  assert.equal(after.json.sources[0].providerId, 'vidfast');
  assert.deepEqual(after.json.skipped, []);
});

/* ------------------------------------------------------------------ */
/* Reports                                                             */
/* ------------------------------------------------------------------ */

test('reports list, filter, resolve and update the overview counter', async () => {
  const pub = new Session(srv.base);
  await pub.get('/api/list');
  const r1 = await pub.post('/api/reports', { titleId: 'sintel-2010', providerId: 'vidfast', note: 'Audio drifts.' });
  const r2 = await pub.post('/api/reports', { titleId: 'pioneer-one-2011', season: 1, episode: 2, note: 'Wrong episode.' });
  assert.equal(r1.status, 201);
  assert.equal(r2.status, 201);

  let overview = await admin.get('/api/admin/overview');
  assert.equal(overview.json.reportsOpen, 2);

  const all = await admin.get('/api/admin/reports');
  assert.equal(all.status, 200);
  assert.equal(all.json.reports.length, 2);
  const first = all.json.reports.find((r) => r.id === r1.json.id);
  assert.equal(first.titleId, 'tmdb:movie:7002');
  assert.equal(first.title, 'Sintel');
  assert.equal(first.slug, 'sintel-2010');
  assert.equal(first.season, null);
  assert.equal(first.episode, null);
  assert.equal(first.providerId, 'vidfast');
  assert.equal(first.note, 'Audio drifts.');
  assert.equal(first.resolved, false);
  assert.ok(first.createdAt > 0);

  const ep = all.json.reports.find((r) => r.id === r2.json.id);
  assert.equal(ep.title, 'Pioneer One');
  assert.equal(ep.season, 1);
  assert.equal(ep.episode, 2);
  assert.equal(ep.providerId, null);

  const open = await admin.get('/api/admin/reports?resolved=0');
  assert.equal(open.json.reports.length, 2);
  const resolved = await admin.get('/api/admin/reports?resolved=1');
  assert.deepEqual(resolved.json.reports, []);

  const badId = await admin.post('/api/admin/reports/abc/resolve');
  assert.equal(badId.status, 400);
  assert.equal(badId.json.error.message, 'Invalid report id.');

  const zeroId = await admin.post('/api/admin/reports/0/resolve');
  assert.equal(zeroId.status, 400);

  const unknown = await admin.post('/api/admin/reports/99999/resolve');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error.message, 'Report not found.');

  const done = await admin.post(`/api/admin/reports/${r1.json.id}/resolve`);
  assert.equal(done.status, 200);
  assert.deepEqual(done.json, { id: r1.json.id, resolved: true });

  overview = await admin.get('/api/admin/overview');
  assert.equal(overview.json.reportsOpen, 1);

  const openNow = await admin.get('/api/admin/reports?resolved=0');
  assert.deepEqual(openNow.json.reports.map((r) => r.id), [r2.json.id]);
  const resolvedNow = await admin.get('/api/admin/reports?resolved=1');
  assert.deepEqual(resolvedNow.json.reports.map((r) => r.id), [r1.json.id]);

  await admin.post(`/api/admin/reports/${r2.json.id}/resolve`);
  overview = await admin.get('/api/admin/overview');
  assert.equal(overview.json.reportsOpen, 0);

  // The public payload cannot set the resolved flag or spoof the client.
  const spoof = await pub.post('/api/reports', { titleId: 'sintel-2010', note: 'x', resolved: true, clientId: 'attacker' });
  assert.equal(spoof.status, 201);
  const rows = (await admin.get('/api/admin/reports')).json.reports;
  const spoofed = rows.find((r) => r.id === spoof.json.id);
  assert.equal(spoofed.resolved, false);
  assert.equal(spoofed.note, 'x');
  assert.equal((await admin.get('/api/admin/overview')).json.reportsOpen, 1);
});

/* ------------------------------------------------------------------ */
/* TMDB-disabled behaviour                                             */
/* ------------------------------------------------------------------ */

test('TMDB routes fail with tmdb_not_configured when no TMDB credentials exist', async () => {
  const sync = await admin.post('/api/admin/sync');
  assert.equal(sync.status, 400);
  assert.equal(sync.json.error.code, 'tmdb_not_configured');
  assert.equal(sync.json.error.message, 'Set TMDB_API_KEY or TMDB_READ_TOKEN to sync TMDB collections.');

  const search = await admin.get('/api/admin/tmdb/search?q=matrix');
  assert.equal(search.status, 400);
  assert.equal(search.json.error.code, 'tmdb_not_configured');
  assert.equal(search.json.error.message, 'TMDB is not configured.');

  const imp = await admin.post('/api/admin/import', { type: 'movie', tmdbId: 603 });
  assert.equal(imp.status, 400);
  assert.equal(imp.json.error.code, 'tmdb_not_configured');
  assert.equal(imp.json.error.message, 'TMDB is not configured.');
});

test('admin backoff throttles bearer-route guessing, not just /auth', async () => {
  // Guessing against a bearer-protected route feeds the same backoff as /auth:
  // wrong guesses start getting 429 after a few failures and a hard block after 10
  // (previously only /auth recorded failures, so other routes allowed unlimited
  // guesses). Declared last in this file: it leaves the shared loopback IP blocked.
  const attacker = new Session(srv.base, { token: 'guess' });
  const statuses = [];
  for (let i = 0; i < 12; i++) {
    const guess = await attacker.get('/api/admin/overview');
    statuses.push(guess.status);
  }
  assert.ok(statuses.includes(401), `early guesses answered 401: ${statuses}`);
  assert.ok(statuses.includes(429), `later guesses throttled: ${statuses}`);
  const throttled = await new Session(srv.base).post('/api/admin/auth', { token: 'guess' });
  assert.equal(throttled.status, 429);
  assert.equal(throttled.json.error.code, 'too_many_requests');
});
