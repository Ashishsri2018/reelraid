import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// Point config at a throwaway database before importing any server module.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reelraid-providers-'));
process.env.DATA_DIR = dataDir;
process.env.TMDB_API_KEY = '';
process.env.TMDB_READ_TOKEN = '';
process.env.ADMIN_TOKEN = 'test-admin-token';
process.env.SECRET = 'test-secret';
process.env.REELRAID_ALLOW_PRIVATE_FETCH = '1'; // probe tests target a local mock server
process.env.FFPROBE_PATH = path.join(dataDir, 'missing-ffprobe'); // force container/content-type checks

const providers = await import('../server/providers.js');
const { verifyProxyToken } = await import('../server/auth.js');
const { mapWithConcurrency } = await import('../server/util.js');
const {
  DEFAULT_EMBED_PROVIDERS,
  seedProviders,
  listProviders,
  getProvider,
  listPublicProviders,
  saveProvider,
  deleteProvider,
  resolveSources,
} = providers;

seedProviders();

test.after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const movieRow = {
  id: 'tmdb:movie:550',
  tmdb_id: 550,
  imdb_id: 'tt0137523',
  type: 'movie',
  slug: 'fight-club-1999-m550',
  source: 'tmdb',
};

const seriesRow = {
  id: 'tmdb:series:1399',
  tmdb_id: 1399,
  imdb_id: 'tt0944947',
  type: 'series',
  slug: 'game-of-thrones-2011-s1399',
  source: 'tmdb',
};

test('default embed providers are seeded once as editable embed rows in priority order', () => {
  const list = listProviders();
  assert.equal(list[0].id, 'vidfast');
  assert.equal(list[0].kind, 'embed');
  assert.equal(list[0].language, '');
  assert.deepEqual(list[0].subtitleLanguages, []);
  const embeds = list.filter((p) => p.kind === 'embed');
  assert.equal(embeds.length, 24);
  assert.deepEqual(embeds.map((p) => p.id), DEFAULT_EMBED_PROVIDERS.map((p) => p.id));
  assert.deepEqual(embeds.map((p) => p.priority), [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160, 170, 180, 190, 200, 210, 220, 230, 240]);
  for (const p of embeds) {
    assert.equal(p.enabled, true);
    assert.equal(Object.hasOwn(p, 'builtin'), false);
    assert.match(p.movieUrl, /^https:\/\//);
    assert.match(p.movieUrl, /\{tmdb\}/);
    assert.match(p.seriesUrl, /\{tmdb\}/);
    assert.match(p.seriesUrl, /\{season\}/);
    assert.match(p.seriesUrl, /\{episode\}/);
    assert.deepEqual(p.headers, {});
    assert.equal(p.language, '');
    assert.deepEqual(p.subtitleLanguages, []);
  }
});

test('provider language metadata validates, persists, stays private where needed and reaches sources', async () => {
  const created = saveProvider({
    id: 'lang-test',
    name: 'Language Test',
    kind: 'embed',
    movieUrl: 'https://lang.example.com/movie/{tmdb}',
    seriesUrl: 'https://lang.example.com/tv/{tmdb}/{season}/{episode}',
    priority: 35,
    language: ' ES ',
    subtitleLanguages: 'EN, es, pt-BR, es',
  });
  assert.equal(created.language, 'es');
  assert.deepEqual(created.subtitleLanguages, ['en', 'es', 'pt-br']);
  assert.deepEqual(getProvider('lang-test').subtitleLanguages, ['en', 'es', 'pt-br']);

  // Array input, uppercase codes and empty values all normalize cleanly.
  const updated = saveProvider({ id: 'lang-test', language: 'PT-BR', subtitleLanguages: ['FR', 'pt-br', ''] });
  assert.equal(updated.language, 'pt-br');
  assert.deepEqual(updated.subtitleLanguages, ['fr', 'pt-br']);
  // Omitting language fields keeps the stored values on later updates.
  const partial = saveProvider({ id: 'lang-test', priority: 36 });
  assert.equal(partial.language, 'pt-br');
  assert.deepEqual(partial.subtitleLanguages, ['fr', 'pt-br']);

  const invalidLanguage = (value, field = 'language') => {
    assert.throws(
      () =>
        saveProvider({
          id: 'lang-test',
          [field]: value,
        }),
      (err) =>
        err.status === 400 &&
        (field === 'language'
          ? /^Language must be/.test(err.message)
          : /^Subtitle languages (must be|can list at most)/.test(err.message)),
    );
  };
  invalidLanguage('english!');
  invalidLanguage('e');
  invalidLanguage(['en', 'not a code!'], 'subtitleLanguages');
  invalidLanguage({ en: true }, 'subtitleLanguages');
  invalidLanguage(Array.from({ length: 33 }, (_, i) => `x${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`).join(','), 'subtitleLanguages');
  // Failed writes never clobber the stored row.
  assert.equal(getProvider('lang-test').language, 'pt-br');

  // Public provider list only includes enabled rows and omits templates, headers and notes.
  const disabled = saveProvider({
    id: 'lang-hidden',
    name: 'Hidden Language',
    kind: 'embed',
    movieUrl: 'https://hidden.example.com/{tmdb}',
    enabled: false,
    language: 'ja',
  });
  assert.equal(disabled.enabled, false);
  const pub = listPublicProviders();
  const pubRow = pub.find((p) => p.id === 'lang-test');
  assert.deepEqual(pubRow, { id: 'lang-test', name: 'Language Test', kind: 'embed', priority: 36, language: 'pt-br', subtitleLanguages: ['fr', 'pt-br'] });
  for (const p of pub) {
    for (const secret of ['movieUrl', 'seriesUrl', 'headers', 'note']) {
      assert.equal(Object.hasOwn(p, secret), false, `public provider leaks ${secret}`);
    }
  }
  assert.ok(!pub.some((p) => p.id === 'lang-hidden'));

  // Resolved embed sources carry the provider's language metadata.
  const { sources } = await resolveSources(movieRow);
  const tagged = sources.filter((s) => s.providerId === 'lang-test');
  assert.equal(tagged.length, 1);
  assert.equal(tagged[0].language, 'pt-br');
  assert.deepEqual(tagged[0].subtitleLanguages, ['fr', 'pt-br']);
  assert.ok(!sources.some((s) => s.providerId === 'lang-hidden'));
  assert.ok(sources.filter((s) => s.providerId === 'vidfast').every((s) => s.language === '' && Array.isArray(s.subtitleLanguages)));

  deleteProvider('lang-test');
  deleteProvider('lang-hidden');
});

test('movie sources resolve to twenty-four embed iframe URLs in priority order', async () => {
  const { sources, skipped } = await resolveSources(movieRow);
  assert.deepEqual(skipped, []);
  assert.equal(sources.length, 24);
  assert.ok(sources.every((s) => s.mode === 'embed' && s.kind === 'embed' && s.label === 'External player' && s.quality === 'Auto' && s.verified === 'embed'));
  assert.deepEqual(
    sources.map((s) => [s.providerId, s.url]),
    [
      ['vidfast', 'https://vidfast.vc/movie/550'],
      ['vidnest', 'https://vidnest.fun/movie/550'],
      ['vidrift', 'https://embed.vidrift.net/embed/movie/550'],
      ['vidcine', 'https://player.vidcine.net/embed/movie/550'],
      ['cinezo', 'https://player.cinezo.live/embed/movie/550'],
      ['vidcore', 'https://vidcore.org/embed/movie/550'],
      ['vidy', 'https://vidy.st/movie/550'],
      ['videm', 'https://videm.cc/embed/movie/550'],
      ['vidbolt', 'https://vidbolt.xyz/movie/550'],
      ['vidsrc', 'https://vidsrc.sh/embed/movie/550'],
      ['vidlink', 'https://vidlink.pro/movie/550'],
      ['2embed', 'https://www.2embed.cc/embed/550'],
      ['autoembed', 'https://autoembed.me/movie/tmdb/550'],
      ['vixsrc', 'https://vixsrc.to/movie/550'],
      ['multiembed', 'https://multiembed.mov/?video_id=550&tmdb=1'],
      ['vidprime', 'https://vidprime.top/movie/550'],
      ['anyembed', 'https://anyembed.xyz/embed/tmdb-movie-550'],
      ['cinesrc', 'https://cinesrc.st/embed/movie/550'],
      ['mappletv', 'https://mapple.rip/watch/movie/550?autoPlay=true&theme=%239900ff'],
      ['anthra', 'https://player.anthra.to/movie/550'],
      ['atlantic', 'https://embed.atlantic.st/embed/movie/550'],
      ['vidgold', 'https://player.vidgold.net/embed/movie/550'],
      ['1embed', 'https://1embed.lol/movie/550'],
      ['rive', 'https://www.rivestream.app/embed?type=movie&id=550'],
    ],
  );
  assert.deepEqual(sources.map((s) => s.id), DEFAULT_EMBED_PROVIDERS.map((p) => `${p.id}:embed`));
  // Names come from the database rows, not hard-coded in resolveSources.
  assert.deepEqual(sources.map((s) => s.providerName), ['VidFast', 'VidNest', 'VidRift', 'VidCine', 'Cinezo', 'VidCore', 'Vidy', 'Videm', 'VidBolt', 'VidSrc', 'VidLink', '2Embed', 'AutoEmbed', 'VixSrc', 'MultiEmbed', 'VidPrime', 'AnyEmbed', 'CineSRC', 'MappleTV', 'Anthra', 'Atlantic', 'VidGold', '1Embed', 'Rive']);
});

test('series sources substitute season and episode into every embed template', async () => {
  const { sources, skipped } = await resolveSources(seriesRow, { season: 2, episode: 5 });
  assert.deepEqual(skipped, []);
  assert.equal(sources.length, 24);
  const byId = Object.fromEntries(sources.map((s) => [s.providerId, s.url]));
  assert.equal(byId.vidfast, 'https://vidfast.vc/tv/1399/2/5');
  assert.equal(byId.vidnest, 'https://vidnest.fun/tv/1399/2/5');
  assert.equal(byId.vidrift, 'https://embed.vidrift.net/embed/tv/1399/2/5');
  assert.equal(byId.vidcine, 'https://player.vidcine.net/embed/tv/1399/2/5');
  assert.equal(byId.cinezo, 'https://player.cinezo.live/embed/tv/1399/2/5');
  assert.equal(byId.vidcore, 'https://vidcore.org/embed/tv/1399/2/5');
  assert.equal(byId.vidy, 'https://vidy.st/tv/1399/2/5');
  assert.equal(byId.videm, 'https://videm.cc/embed/tv/1399/2/5');
  assert.equal(byId.vidbolt, 'https://vidbolt.xyz/tv/1399/2/5');
  assert.equal(byId.vidsrc, 'https://vidsrc.sh/embed/tv/1399/2/5');
  assert.equal(byId.vidlink, 'https://vidlink.pro/tv/1399/2/5');
  assert.equal(byId['2embed'], 'https://www.2embed.cc/embedtv/1399&s=2&e=5');
  assert.equal(byId.autoembed, 'https://autoembed.me/tv/tmdb/1399-2-5');
  assert.equal(byId.vixsrc, 'https://vixsrc.to/tv/1399/2/5');
  assert.equal(byId.multiembed, 'https://multiembed.mov/?video_id=1399&tmdb=1&s=2&e=5');
  assert.equal(byId.vidprime, 'https://vidprime.top/tv/1399/2/5');
  assert.equal(byId.anyembed, 'https://anyembed.xyz/embed/tmdb-tv-1399-2-5');
  assert.equal(byId.cinesrc, 'https://cinesrc.st/embed/tv/1399-2-5');
  assert.equal(byId.mappletv, 'https://mapple.rip/watch/tv/1399-2-5?nextButton=true&autoPlay=true&theme=%239900ff');
  assert.equal(byId.anthra, 'https://player.anthra.to/tv/1399/2/5');
  assert.equal(byId.atlantic, 'https://embed.atlantic.st/embed/tv/1399/2/5');
  assert.equal(byId.vidgold, 'https://player.vidgold.net/embed/tv/1399/2/5');
  assert.equal(byId['1embed'], 'https://1embed.lol/tv/1399/2/5');
  assert.equal(byId.rive, 'https://www.rivestream.app/embed?type=tv&id=1399&season=2&episode=5');
});

test('seeded providers stay editable and are not recreated after an admin deletes them', async () => {
  // Disabling one sticks across seeding runs.
  saveProvider({ id: 'vidy', enabled: false });
  seedProviders();
  assert.equal(getProvider('vidy').enabled, false);
  saveProvider({ id: 'vidy', enabled: true });
  assert.equal(getProvider('vidy').enabled, true);

  // Deleting one sticks: the meta marker stops the seed from running again.
  deleteProvider('vidy');
  assert.equal(getProvider('vidy'), null);
  seedProviders();
  assert.equal(getProvider('vidy'), null);
  const { sources } = await resolveSources(movieRow);
  assert.equal(sources.length, 23);
  assert.ok(!sources.some((s) => s.providerId === 'vidy'));
});

test('custom embed providers join resolution by priority and titles without a TMDB id are skipped', async () => {
  const created = saveProvider({
    id: 'priority-zero',
    name: 'Priority Zero',
    kind: 'embed',
    movieUrl: 'https://zero.example.com/{tmdb}',
    seriesUrl: 'https://zero.example.com/{tmdb}/{season}/{episode}',
    priority: 0,
  });
  assert.equal(created.priority, 0);
  const { sources } = await resolveSources(movieRow);
  assert.equal(sources[0].providerId, 'priority-zero');
  assert.equal(sources[0].url, 'https://zero.example.com/550');
  assert.equal(sources.length, 24); // 23 remaining seeded + custom
  deleteProvider('priority-zero');

  const noId = await resolveSources({ id: 'tmdb:movie:999999', tmdb_id: null, type: 'movie', slug: 'no-tmdb-id', source: 'tmdb' });
  assert.deepEqual(noId.sources, []);
  assert.equal(noId.skipped.length, 23);
  assert.ok(noId.skipped.every((s) => s.reason === 'needs a TMDB id'));
});

test('direct providers expose directUrl only when no upstream headers are required', async () => {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/plain.mp4') || req.url.startsWith('/headers.mp4')) {
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Range': 'bytes 0-3/4',
        'Content-Length': '4',
      });
      res.end(Buffer.from([0, 0, 0, 0]));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('missing');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    saveProvider({
      id: 'direct-plain',
      name: 'Direct Plain',
      kind: 'direct',
      movieUrl: `${base}/plain.mp4?tmdb={tmdb}`,
      priority: 5,
    });
    saveProvider({
      id: 'direct-headers',
      name: 'Direct Headers',
      kind: 'direct',
      movieUrl: `${base}/headers.mp4?tmdb={tmdb}`,
      priority: 6,
      headers: { Referer: 'https://ref.example/' },
    });
    const { sources, skipped } = await resolveSources(movieRow);
    const plain = sources.find((s) => s.providerId === 'direct-plain');
    const withHeaders = sources.find((s) => s.providerId === 'direct-headers');
    assert.equal(skipped.some((s) => s.providerId === 'direct-plain' || s.providerId === 'direct-headers'), false);
    assert.ok(plain && withHeaders);
    assert.equal(plain.url.startsWith('/api/proxy?t='), true);
    assert.equal(plain.directUrl, `${base}/plain.mp4?tmdb=550`);
    assert.equal(withHeaders.url.startsWith('/api/proxy?t='), true);
    assert.equal(Object.hasOwn(withHeaders, 'directUrl'), false);
    assert.equal(Object.hasOwn(plain, 'manifestProxyUrl'), false);
    assert.equal(Object.hasOwn(withHeaders, 'manifestProxyUrl'), false);
    // Direct providers sort ahead of embeds by priority.
    assert.deepEqual(sources.slice(0, 2).map((s) => s.providerId), ['direct-plain', 'direct-headers']);
  } finally {
    deleteProvider('direct-plain');
    deleteProvider('direct-headers');
    await new Promise((resolve) => server.close(resolve));
  }
});

test('direct HLS/DASH providers expose signed manifest-only proxy URLs', async () => {
  const hlsBody = '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4.0,\nseg-000.ts\n#EXT-X-ENDLIST';
  const dashBody = [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<MPD type='static' mediaPresentationDuration='PT60S'>",
    '<Period>',
    "<AdaptationSet mimeType='video/mp4'>",
    "<SegmentTemplate timescale='1' media='seg-$Number$.m4s' initialization='init.m4s'/>",
    "<Representation id='v1' bandwidth='1000000'/>",
    '</AdaptationSet>',
    '</Period>',
    '</MPD>',
  ].join('\n');
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (!/\.(m3u8|mpd)$/.test(pathname)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('missing');
      return;
    }
    if (pathname.includes('-headers.') && req.headers.referer !== 'https://ref.example/') {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('missing referer');
      return;
    }
    if (pathname.endsWith('.m3u8')) {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(hlsBody);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/dash+xml' });
    res.end(dashBody);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const rows = [
    { id: 'hls-plain', path: '/hls-plain.m3u8', kind: 'hls', priority: 5, headers: null },
    { id: 'dash-plain', path: '/dash-plain.mpd', kind: 'dash', priority: 6, headers: null },
    { id: 'hls-headers', path: '/hls-headers.m3u8', kind: 'hls', priority: 7, headers: { Referer: 'https://ref.example/' } },
    { id: 'dash-headers', path: '/dash-headers.mpd', kind: 'dash', priority: 8, headers: { Referer: 'https://ref.example/' } },
  ];
  try {
    for (const row of rows) {
      saveProvider({
        id: row.id,
        name: row.id,
        kind: 'direct',
        movieUrl: `${base}${row.path}?tmdb={tmdb}`,
        priority: row.priority,
        ...(row.headers ? { headers: row.headers } : {}),
      });
    }
    const { sources, skipped } = await resolveSources(movieRow);
    for (const row of rows) {
      const source = sources.find((s) => s.providerId === row.id);
      assert.ok(source, `${row.id} should resolve (${JSON.stringify(skipped)})`);
      assert.equal(source.kind, row.kind, row.id);
      const target = `${base}${row.path}?tmdb=550`;
      const full = verifyProxyToken(source.url.slice('/api/proxy?t='.length));
      assert.ok(full, row.id);
      assert.equal(full.u, target, row.id);
      assert.equal(full.m, false, row.id);
      const manifest = verifyProxyToken(source.manifestProxyUrl.slice('/api/proxy?t='.length));
      assert.ok(manifest, row.id);
      assert.equal(manifest.u, target, row.id);
      assert.equal(manifest.m, true, row.id);
      if (row.headers) {
        assert.equal(full.h.Referer, 'https://ref.example/', row.id);
        assert.equal(manifest.h.Referer, 'https://ref.example/', row.id);
        assert.equal(Object.hasOwn(source, 'directUrl'), false, row.id);
      } else {
        assert.deepEqual(full.h, {}, row.id);
        assert.deepEqual(manifest.h, {}, row.id);
        assert.equal(source.directUrl, target, row.id);
      }
    }
  } finally {
    for (const row of rows) deleteProvider(row.id);
    await new Promise((resolve) => server.close(resolve));
  }
});

test('resolveSources probes direct providers with bounded concurrency and keeps provider order', async () => {
  const delays = [120, 100, 80, 60, 40, 20, 10, 10];
  const failing = new Set([1, 4]);
  let active = 0;
  let maxActive = 0;
  const server = http.createServer((req, res) => {
    const match = req.url.match(/^\/concurrent-(\d+)\.mp4/);
    if (!match) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('missing');
      return;
    }
    const idx = Number(match[1]);
    active += 1;
    maxActive = Math.max(maxActive, active);
    setTimeout(() => {
      active -= 1;
      if (failing.has(idx)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('missing');
        return;
      }
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Range': 'bytes 0-3/4',
        'Content-Length': '4',
      });
      res.end(Buffer.from([0, 0, 0, 0]));
    }, delays[idx] ?? 10);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const ids = delays.map((_, i) => `concurrent-${i}`);
  try {
    for (let i = 0; i < ids.length; i++) {
      saveProvider({
        id: ids[i],
        name: `Concurrent ${i}`,
        kind: 'direct',
        movieUrl: `${base}/concurrent-${i}.mp4?tmdb={tmdb}`,
        priority: 2 + i,
      });
    }
    const { sources, skipped } = await resolveSources(movieRow);
    assert.deepEqual(
      sources.filter((s) => ids.includes(s.providerId)).map((s) => s.providerId),
      ids.filter((_, i) => !failing.has(i)),
      'successful direct sources stay in provider priority order',
    );
    assert.deepEqual(
      skipped.filter((s) => ids.includes(s.providerId)).map((s) => s.providerId),
      ids.filter((_, i) => failing.has(i)),
      'skipped providers stay in provider priority order',
    );
    assert.ok(maxActive > 1, `expected parallel probes, saw max ${maxActive}`);
    assert.ok(maxActive <= 6, `expected at most 6 probes, saw ${maxActive}`);
  } finally {
    for (const id of ids) deleteProvider(id);
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  }
});

test('mapWithConcurrency bounds active work and preserves input order', async () => {
  let active = 0;
  let maxActive = 0;
  const out = await mapWithConcurrency([30, 10, 20, 5], 2, async (ms, index) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, ms));
    active -= 1;
    return index;
  });
  assert.deepEqual(out, [0, 1, 2, 3]);
  assert.equal(maxActive, 2);
  assert.deepEqual(await mapWithConcurrency([], 4, async () => { throw new Error('should not run'); }), []);
});

test('captcha provider batch seeds once into existing databases without reviving deleted rows', async () => {
  // Simulate a database that ran the v1 seed before the captcha batch existed.
  const { run, get } = await import('../server/db.js');
  run("DELETE FROM meta WHERE key = 'default_embed_providers_v2'");
  run("DELETE FROM providers WHERE id IN ('autoembed', 'vixsrc', 'multiembed')");
  // An admin-created provider with a colliding id keeps its version via OR IGNORE.
  saveProvider({
    id: 'autoembed',
    name: 'My AutoEmbed',
    kind: 'embed',
    movieUrl: 'https://custom.example.com/{tmdb}',
    priority: 7,
  });
  // A v1 row an admin deleted must stay deleted when the v2 batch runs.
  deleteProvider('2embed');

  assert.equal(get("SELECT value FROM meta WHERE key = 'default_embed_providers_v1'").value, '12');
  assert.equal(get("SELECT value FROM meta WHERE key = 'default_embed_providers_v2'"), null);

  seedProviders();
  const v2 = get("SELECT value FROM meta WHERE key = 'default_embed_providers_v2'");
  assert.equal(v2.value, '3');
  assert.deepEqual(
    listProviders().map((p) => p.id),
    ['autoembed', 'vidfast', 'vidnest', 'vidrift', 'vidcine', 'cinezo', 'vidcore', 'videm', 'vidbolt', 'vidsrc', 'vidlink', 'vixsrc', 'multiembed', 'vidprime', 'anyembed', 'cinesrc', 'mappletv', 'anthra', 'atlantic', 'vidgold', '1embed', 'rive'],
  );
  assert.equal(getProvider('autoembed').name, 'My AutoEmbed');
  assert.equal(getProvider('autoembed').priority, 7);
  assert.equal(getProvider('2embed'), null);
  assert.equal(getProvider('vixsrc').priority, 140);
  assert.equal(getProvider('multiembed').priority, 150);

  // A second seed with the v2 marker in place changes nothing, even if a v2 row was deleted.
  deleteProvider('vixsrc');
  seedProviders();
  assert.equal(getProvider('vixsrc'), null);

  // Restore the shared fixture for any later tests.
  deleteProvider('autoembed');
  saveProvider({ id: '2embed', name: '2Embed', kind: 'embed', movieUrl: 'https://www.2embed.cc/embed/{tmdb}', seriesUrl: 'https://www.2embed.cc/embedtv/{tmdb}&s={season}&e={episode}', priority: 120 });
  saveProvider({
    id: 'autoembed',
    name: 'AutoEmbed',
    kind: 'embed',
    movieUrl: 'https://autoembed.me/movie/tmdb/{tmdb}',
    seriesUrl: 'https://autoembed.me/tv/tmdb/{tmdb}-{season}-{episode}',
    priority: 130,
  });
  saveProvider({
    id: 'vixsrc',
    name: 'VixSrc',
    kind: 'embed',
    movieUrl: 'https://vixsrc.to/movie/{tmdb}',
    seriesUrl: 'https://vixsrc.to/tv/{tmdb}/{season}/{episode}',
    priority: 140,
  });
});

test('v3 provider batch seeds once into existing databases without reviving deleted rows', async () => {
  // Simulate a database that ran the v1/v2 seeds before the v3 batch existed.
  const { run, get } = await import('../server/db.js');
  run("DELETE FROM meta WHERE key = 'default_embed_providers_v3'");
  run("DELETE FROM providers WHERE id IN ('vidprime', 'anyembed')");
  assert.equal(get("SELECT value FROM meta WHERE key = 'default_embed_providers_v1'").value, '12');
  assert.equal(get("SELECT value FROM meta WHERE key = 'default_embed_providers_v2'").value, '3');
  assert.equal(get("SELECT value FROM meta WHERE key = 'default_embed_providers_v3'"), null);

  // An admin-created provider with a colliding id keeps its version via OR IGNORE.
  saveProvider({
    id: 'anyembed',
    name: 'My AnyEmbed',
    kind: 'embed',
    movieUrl: 'https://custom-any.example.com/{tmdb}',
    priority: 8,
  });
  // A v1 row an admin deleted must stay deleted when the v3 batch runs.
  deleteProvider('vidsrc');

  seedProviders();
  const v3 = get("SELECT value FROM meta WHERE key = 'default_embed_providers_v3'");
  assert.equal(v3.value, '2');
  const ids = listProviders().map((p) => p.id);
  assert.ok(ids.includes('vidprime'));
  assert.ok(ids.includes('anyembed'));
  assert.ok(!ids.includes('vidsrc'));

  assert.equal(getProvider('anyembed').name, 'My AnyEmbed');
  assert.equal(getProvider('anyembed').priority, 8);
  assert.equal(getProvider('anyembed').movieUrl, 'https://custom-any.example.com/{tmdb}');
  assert.equal(getProvider('vidprime').name, 'VidPrime');
  assert.equal(getProvider('vidprime').priority, 160);
  assert.equal(getProvider('vidprime').movieUrl, 'https://vidprime.top/movie/{tmdb}');
  assert.equal(getProvider('vidprime').seriesUrl, 'https://vidprime.top/tv/{tmdb}/{season}/{episode}');
  assert.equal(getProvider('vidsrc'), null);
  // Earlier batch results are untouched by the v3 seed.
  assert.equal(getProvider('vidy'), null);
  assert.equal(getProvider('vixsrc').priority, 140);

  // A second seed with the v3 marker in place changes nothing, even if a v3 row was deleted.
  deleteProvider('vidprime');
  seedProviders();
  assert.equal(getProvider('vidprime'), null);
  assert.equal(getProvider('anyembed').name, 'My AnyEmbed');

  // Restore the shared fixtures for any later tests.
  deleteProvider('anyembed');
  saveProvider({
    id: 'anyembed',
    name: 'AnyEmbed',
    kind: 'embed',
    movieUrl: 'https://anyembed.xyz/embed/tmdb-movie-{tmdb}',
    seriesUrl: 'https://anyembed.xyz/embed/tmdb-tv-{tmdb}-{season}-{episode}',
    priority: 170,
  });
  saveProvider({
    id: 'vidprime',
    name: 'VidPrime',
    kind: 'embed',
    movieUrl: 'https://vidprime.top/movie/{tmdb}',
    seriesUrl: 'https://vidprime.top/tv/{tmdb}/{season}/{episode}',
    priority: 160,
  });
  saveProvider({
    id: 'vidsrc',
    name: 'VidSrc',
    kind: 'embed',
    movieUrl: 'https://vidsrc.sh/embed/movie/{tmdb}',
    seriesUrl: 'https://vidsrc.sh/embed/tv/{tmdb}/{season}/{episode}',
    priority: 100,
  });
});

test('v4 provider batch seeds once into existing databases without reviving deleted rows', async () => {
  // Simulate a database that ran the v1-v3 seeds before the v4 batch existed.
  const { run, get } = await import('../server/db.js');
  const v4Ids = ['cinesrc', 'mappletv', 'anthra', 'atlantic', 'vidgold', '1embed'];
  run("DELETE FROM meta WHERE key = 'default_embed_providers_v4'");
  run(`DELETE FROM providers WHERE id IN (${v4Ids.map(() => '?').join(', ')})`, ...v4Ids);
  assert.equal(get("SELECT value FROM meta WHERE key = 'default_embed_providers_v1'").value, '12');
  assert.equal(get("SELECT value FROM meta WHERE key = 'default_embed_providers_v2'").value, '3');
  assert.equal(get("SELECT value FROM meta WHERE key = 'default_embed_providers_v3'").value, '2');
  assert.equal(get("SELECT value FROM meta WHERE key = 'default_embed_providers_v4'"), null);

  // An admin-created provider with a colliding id keeps its version via OR IGNORE.
  saveProvider({
    id: '1embed',
    name: 'My 1Embed',
    kind: 'embed',
    movieUrl: 'https://custom-1embed.example.com/{tmdb}',
    priority: 9,
  });
  // A v1 row an admin deleted must stay deleted when the v4 batch runs.
  deleteProvider('vidlink');

  seedProviders();
  const v4 = get("SELECT value FROM meta WHERE key = 'default_embed_providers_v4'");
  assert.equal(v4.value, '6');
  const ids = listProviders().map((p) => p.id);
  for (const id of v4Ids) assert.ok(ids.includes(id), id);
  assert.ok(!ids.includes('vidlink'));
  // Non-captcha v4 providers rank ahead of the captcha-gated ones.
  assert.deepEqual(
    listProviders().filter((p) => v4Ids.includes(p.id)).map((p) => [p.id, p.priority]),
    [
      ['1embed', 9],
      ['cinesrc', 180],
      ['mappletv', 190],
      ['anthra', 200],
      ['atlantic', 210],
      ['vidgold', 220],
    ],
  );

  assert.equal(getProvider('1embed').name, 'My 1Embed');
  assert.equal(getProvider('1embed').priority, 9);
  assert.equal(getProvider('1embed').movieUrl, 'https://custom-1embed.example.com/{tmdb}');
  assert.equal(getProvider('cinesrc').movieUrl, 'https://cinesrc.st/embed/movie/{tmdb}');
  assert.equal(getProvider('cinesrc').seriesUrl, 'https://cinesrc.st/embed/tv/{tmdb}-{season}-{episode}');
  assert.equal(getProvider('mappletv').seriesUrl, 'https://mapple.rip/watch/tv/{tmdb}-{season}-{episode}?nextButton=true&autoPlay=true&theme=%239900ff');
  assert.equal(getProvider('vidgold').priority, 220);
  assert.equal(getProvider('vidlink'), null);
  // Earlier batch results are untouched by the v4 seed.
  assert.equal(getProvider('vidy'), null);
  assert.equal(getProvider('vixsrc').priority, 140);

  // A second seed with the v4 marker in place changes nothing, even if a v4 row was deleted.
  deleteProvider('cinesrc');
  seedProviders();
  assert.equal(getProvider('cinesrc'), null);
  assert.equal(getProvider('1embed').name, 'My 1Embed');

  // Restore the shared fixtures for any later tests.
  deleteProvider('1embed');
  saveProvider({
    id: '1embed',
    name: '1Embed',
    kind: 'embed',
    movieUrl: 'https://1embed.lol/movie/{tmdb}',
    seriesUrl: 'https://1embed.lol/tv/{tmdb}/{season}/{episode}',
    priority: 230,
  });
  saveProvider({
    id: 'cinesrc',
    name: 'CineSRC',
    kind: 'embed',
    movieUrl: 'https://cinesrc.st/embed/movie/{tmdb}',
    seriesUrl: 'https://cinesrc.st/embed/tv/{tmdb}-{season}-{episode}',
    priority: 180,
  });
  saveProvider({
    id: 'vidlink',
    name: 'VidLink',
    kind: 'embed',
    movieUrl: 'https://vidlink.pro/movie/{tmdb}',
    seriesUrl: 'https://vidlink.pro/tv/{tmdb}/{season}/{episode}',
    priority: 110,
  });
});

test('v5 provider batch seeds Rive once into existing databases without reviving deleted rows', async () => {
  // Simulate a database that ran the v1-v4 seeds before the v5 batch existed.
  const { run, get } = await import('../server/db.js');
  run("DELETE FROM meta WHERE key = 'default_embed_providers_v5'");
  run("DELETE FROM providers WHERE id = 'rive'");
  assert.equal(get("SELECT value FROM meta WHERE key = 'default_embed_providers_v1'").value, '12');
  assert.equal(get("SELECT value FROM meta WHERE key = 'default_embed_providers_v2'").value, '3');
  assert.equal(get("SELECT value FROM meta WHERE key = 'default_embed_providers_v3'").value, '2');
  assert.equal(get("SELECT value FROM meta WHERE key = 'default_embed_providers_v4'").value, '6');
  assert.equal(get("SELECT value FROM meta WHERE key = 'default_embed_providers_v5'"), null);

  // An admin-created provider with a colliding id keeps its version via OR IGNORE.
  saveProvider({
    id: 'rive',
    name: 'My Rive',
    kind: 'embed',
    movieUrl: 'https://custom-rive.example.com/{tmdb}',
    priority: 9,
  });
  // A v1 row an admin deleted must stay deleted when the v5 batch runs.
  deleteProvider('vidlink');

  seedProviders();
  const v5 = get("SELECT value FROM meta WHERE key = 'default_embed_providers_v5'");
  assert.equal(v5.value, '1');
  assert.equal(getProvider('rive').name, 'My Rive');
  assert.equal(getProvider('rive').priority, 9);
  assert.equal(getProvider('rive').movieUrl, 'https://custom-rive.example.com/{tmdb}');
  assert.equal(getProvider('vidlink'), null);

  // A second seed with the v5 marker in place changes nothing, even if the row was deleted.
  deleteProvider('rive');
  seedProviders();
  assert.equal(getProvider('rive'), null);

  // Restore the shared fixtures for any later tests.
  saveProvider({
    id: 'rive',
    name: 'Rive',
    kind: 'embed',
    movieUrl: 'https://www.rivestream.app/embed?type=movie&id={tmdb}',
    seriesUrl: 'https://www.rivestream.app/embed?type=tv&id={tmdb}&season={season}&episode={episode}',
    priority: 240,
  });
  saveProvider({
    id: 'vidlink',
    name: 'VidLink',
    kind: 'embed',
    movieUrl: 'https://vidlink.pro/movie/{tmdb}',
    seriesUrl: 'https://vidlink.pro/tv/{tmdb}/{season}/{episode}',
    priority: 110,
  });
});
