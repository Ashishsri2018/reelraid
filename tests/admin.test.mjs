import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startTestServer, Session } from './helpers.mjs';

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

  const routes = [
    ['GET', '/api/admin/overview'],
    ['GET', '/api/admin/providers'],
    ['POST', '/api/admin/providers'],
    ['POST', '/api/admin/providers/test'],
    ['POST', '/api/admin/providers/demo/test'],
    ['DELETE', '/api/admin/providers/demo'],
    ['GET', '/api/admin/reports'],
    ['POST', '/api/admin/reports/1/resolve'],
    ['POST', '/api/admin/sync'],
    ['GET', '/api/admin/tmdb/search?q=matrix'],
    ['POST', '/api/admin/import'],
  ];
  for (const [method, pathname] of routes) {
    const noToken = await anon.request(pathname, { method, body: method === 'POST' ? {} : undefined });
    assert.equal(noToken.status, 401, `${method} ${pathname} without token`);
    assert.equal(noToken.json.error.code, 'unauthorized');
    assert.equal(noToken.json.error.message, 'Admin token required.');

    const badToken = await new Session(srv.base, { token: 'wrong' }).request(pathname, {
      method,
      body: method === 'POST' ? {} : undefined,
    });
    assert.equal(badToken.status, 401, `${method} ${pathname} with wrong token`);
  }

  // A Basic header or a bare token is not accepted.
  for (const header of [`Basic ${ADMIN_TOKEN}`, ADMIN_TOKEN, `Bearer`]) {
    const res = await anon.get('/api/admin/overview', { headers: { Authorization: header } });
    assert.equal(res.status, 401, `Authorization: ${header}`);
  }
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
  assert.deepEqual(res.json.catalog, { total: 10, movies: 8, series: 2, demo: 10, tmdb: 0, episodes: 5 });
  assert.deepEqual(res.json.providers, { total: 18, enabled: 18, direct: 0, embed: 17 });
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
  assert.equal(list.json.providers.length, 18);
  const demo = list.json.providers[0];
  assert.equal(demo.id, 'demo');
  assert.equal(demo.name, 'Open Library');
  assert.equal(demo.kind, 'demo');
  assert.equal(demo.enabled, true);
  assert.equal(demo.builtin, true);
  assert.equal(demo.priority, 1);
  assert.equal(demo.movieUrl, '');
  assert.equal(demo.seriesUrl, '');
  assert.deepEqual(demo.headers, {});
  assert.equal(demo.language, 'en');
  assert.deepEqual(demo.subtitleLanguages, []);
  assert.ok(demo.note.length > 0);

  const seeded = list.json.providers.slice(1);
  assert.deepEqual(
    seeded.map((p) => [p.id, p.kind, p.enabled, p.builtin, p.priority]),
    [
      ['vidfast', 'embed', true, false, 10],
      ['vidnest', 'embed', true, false, 20],
      ['vidrift', 'embed', true, false, 30],
      ['vidcine', 'embed', true, false, 40],
      ['cinezo', 'embed', true, false, 50],
      ['vidcore', 'embed', true, false, 60],
      ['vidy', 'embed', true, false, 70],
      ['videm', 'embed', true, false, 80],
      ['vidbolt', 'embed', true, false, 90],
      ['vidsrc', 'embed', true, false, 100],
      ['vidlink', 'embed', true, false, 110],
      ['2embed', 'embed', true, false, 120],
      ['autoembed', 'embed', true, false, 130],
      ['vixsrc', 'embed', true, false, 140],
      ['multiembed', 'embed', true, false, 150],
      ['vidprime', 'embed', true, false, 160],
      ['anyembed', 'embed', true, false, 170],
    ],
  );
  for (const p of seeded) {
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
    [{ name: 'X', kind: 'embed', id: 'demo', movieUrl: 'https://example.com/{tmdb}' }, 'The id "demo" is reserved.'],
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
  assert.equal(p.builtin, false);

  let list = await admin.get('/api/admin/providers');
  assert.equal(list.json.providers.length, 19);
  assert.equal(list.json.providers[0].id, 'demo');
  assert.equal(list.json.providers.filter((x) => x.id === 'my-embeds').length, 1);
  let overview = await admin.get('/api/admin/overview');
  assert.deepEqual(overview.json.providers, { total: 19, enabled: 19, direct: 0, embed: 18 });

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
  assert.deepEqual(overview.json.providers, { total: 19, enabled: 18, direct: 0, embed: 18 });

  // Disabled providers disappear from the public settings list, then return with updated metadata.
  const pubSession = new Session(srv.base);
  let publicProviders = await pubSession.get('/api/providers');
  assert.equal(publicProviders.json.providers.length, 18);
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
  assert.equal(publicProviders.json.providers.length, 19);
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
  assert.equal(still.json.providers.length, 19);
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
  assert.deepEqual(overview.json.providers, { total: 18, enabled: 18, direct: 0, embed: 17 });
});

/* ------------------------------------------------------------------ */
/* Built-in provider                                                   */
/* ------------------------------------------------------------------ */

test('built-in demo provider cannot be deleted or change kind, can be disabled and re-enabled', async () => {
  const kindChange = await admin.post('/api/admin/providers', { id: 'demo', kind: 'embed' });
  assert.equal(kindChange.status, 400);
  assert.equal(kindChange.json.error.message, 'Built-in provider kind cannot be changed.');

  const deleteBuiltin = await admin.del('/api/admin/providers/demo');
  assert.equal(deleteBuiltin.status, 400);
  assert.equal(deleteBuiltin.json.error.message, 'Built-in providers cannot be deleted — disable them instead.');

  const badPriority = await admin.post('/api/admin/providers', { id: 'demo', priority: 5000 });
  assert.equal(badPriority.status, 400);
  assert.equal(badPriority.json.error.message, 'Priority must be 0–1000.');

  const demoTest = await admin.post('/api/admin/providers/demo/test');
  assert.equal(demoTest.status, 200);
  assert.equal(demoTest.json.ok, true);
  assert.equal(demoTest.json.kind, 'demo');
  assert.equal(demoTest.json.results.length, 1);

  const pub = new Session(srv.base);
  await pub.get('/api/list');
  const before = await pub.get('/api/titles/sintel-2010/sources');
  assert.equal(before.json.sources.length, 2);

  // Disable the built-in provider: demo streams vanish; an enabled template provider explains why it has nothing for a demo title.
  const disabled = await admin.post('/api/admin/providers', { id: 'demo', enabled: false, priority: 7 });
  assert.equal(disabled.status, 201);
  assert.equal(disabled.json.provider.enabled, false);
  assert.equal(disabled.json.provider.priority, 7);
  assert.equal(disabled.json.provider.kind, 'demo');

  const embed = await admin.post('/api/admin/providers', {
    name: 'Template Only',
    kind: 'embed',
    movieUrl: 'https://embed.example.com/movie/{tmdb}',
  });
  assert.equal(embed.status, 201);

  const off = await pub.get('/api/titles/sintel-2010/sources');
  assert.equal(off.status, 200);
  assert.deepEqual(off.json.sources, []);
  assert.equal(off.json.skipped.length, 18);
  assert.deepEqual(off.json.skipped.find((s) => s.providerId === 'template-only'), {
    providerId: 'template-only',
    reason: 'needs a TMDB id',
  });
  assert.ok(off.json.skipped.filter((s) => s.providerId !== 'template-only').every((s) => s.reason === 'needs a TMDB id'));

  const overview = await admin.get('/api/admin/overview');
  assert.deepEqual(overview.json.providers, { total: 19, enabled: 18, direct: 0, embed: 18 });

  // Re-enable and clean up the extra provider.
  const enabled = await admin.post('/api/admin/providers', { id: 'demo', enabled: true, priority: 1 });
  assert.equal(enabled.json.provider.enabled, true);
  assert.equal(enabled.json.provider.priority, 1);
  await admin.del('/api/admin/providers/template-only');

  const after = await pub.get('/api/titles/sintel-2010/sources');
  assert.equal(after.json.sources.length, 2);
  assert.ok(after.json.skipped.every((s) => s.reason === 'needs a TMDB id' && s.providerId !== 'demo'));
});

/* ------------------------------------------------------------------ */
/* Reports                                                             */
/* ------------------------------------------------------------------ */

test('reports list, filter, resolve and update the overview counter', async () => {
  const pub = new Session(srv.base);
  await pub.get('/api/list');
  const r1 = await pub.post('/api/reports', { titleId: 'sintel-2010', providerId: 'demo', note: 'Audio drifts.' });
  const r2 = await pub.post('/api/reports', { titleId: 'pioneer-one-2011', season: 1, episode: 2, note: 'Wrong episode.' });
  assert.equal(r1.status, 201);
  assert.equal(r2.status, 201);

  let overview = await admin.get('/api/admin/overview');
  assert.equal(overview.json.reportsOpen, 2);

  const all = await admin.get('/api/admin/reports');
  assert.equal(all.status, 200);
  assert.equal(all.json.reports.length, 2);
  const first = all.json.reports.find((r) => r.id === r1.json.id);
  assert.equal(first.titleId, 'demo:sintel');
  assert.equal(first.title, 'Sintel');
  assert.equal(first.slug, 'sintel-2010');
  assert.equal(first.season, null);
  assert.equal(first.episode, null);
  assert.equal(first.providerId, 'demo');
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
