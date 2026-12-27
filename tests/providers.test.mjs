import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Point config at a throwaway database before importing any server module.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reelraid-providers-'));
process.env.DATA_DIR = dataDir;
process.env.TMDB_API_KEY = '';
process.env.TMDB_READ_TOKEN = '';
process.env.ADMIN_TOKEN = 'test-admin-token';
process.env.SECRET = 'test-secret';

const providers = await import('../server/providers.js');
const {
  DEFAULT_EMBED_PROVIDERS,
  seedProviders,
  listProviders,
  getProvider,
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
  assert.equal(list[0].id, 'demo');
  assert.equal(list[0].builtin, true);
  const embeds = list.filter((p) => p.kind === 'embed');
  assert.equal(embeds.length, 12);
  assert.deepEqual(embeds.map((p) => p.id), DEFAULT_EMBED_PROVIDERS.map((p) => p.id));
  assert.deepEqual(embeds.map((p) => p.priority), [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
  for (const p of embeds) {
    assert.equal(p.enabled, true);
    assert.equal(p.builtin, false);
    assert.match(p.movieUrl, /^https:\/\//);
    assert.match(p.movieUrl, /\{tmdb\}/);
    assert.match(p.seriesUrl, /\{tmdb\}/);
    assert.match(p.seriesUrl, /\{season\}/);
    assert.match(p.seriesUrl, /\{episode\}/);
    assert.deepEqual(p.headers, {});
  }
});

test('movie sources resolve to twelve embed iframe URLs in priority order', async () => {
  const { sources, skipped } = await resolveSources(movieRow);
  assert.deepEqual(skipped, []);
  assert.equal(sources.length, 12);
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
    ],
  );
  assert.deepEqual(sources.map((s) => s.id), DEFAULT_EMBED_PROVIDERS.map((p) => `${p.id}:embed`));
  // Names come from the database rows, not hard-coded in resolveSources.
  assert.deepEqual(sources.map((s) => s.providerName), ['VidFast', 'VidNest', 'VidRift', 'VidCine', 'Cinezo', 'VidCore', 'Vidy', 'Videm', 'VidBolt', 'VidSrc', 'VidLink', '2Embed']);
});

test('series sources substitute season and episode into every embed template', async () => {
  const { sources, skipped } = await resolveSources(seriesRow, { season: 2, episode: 5 });
  assert.deepEqual(skipped, []);
  assert.equal(sources.length, 12);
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
  assert.equal(sources.length, 11);
  assert.ok(!sources.some((s) => s.providerId === 'vidy'));
});

test('custom embed providers join resolution by priority and demo rows stay direct', async () => {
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
  assert.equal(sources.length, 12); // 11 remaining seeded + custom
  deleteProvider('priority-zero');

  const demo = await resolveSources({ id: 'demo:sintel', tmdb_id: null, type: 'movie', slug: 'sintel-2010', source: 'demo' });
  assert.equal(demo.sources.length, 2);
  assert.ok(demo.sources.every((s) => s.mode === 'direct' && s.providerId === 'demo' && s.url.startsWith('/api/proxy?t=')));
  assert.ok(demo.skipped.length === 11 && demo.skipped.every((s) => s.reason === 'needs a TMDB id'));
});
