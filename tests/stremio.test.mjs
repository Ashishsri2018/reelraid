import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  CATALOG_ALL_GENRE,
  STREMIO_CATALOG_BODY_LIMIT,
  STREMIO_CATALOG_FETCH_CONCURRENCY,
  STREMIO_ENRICH_BATCH_SIZE,
  STREMIO_ENRICH_BODY_LIMIT,
  STREMIO_ENRICH_CONCURRENCY,
  STREMIO_MANIFEST_BODY_LIMIT,
  STREMIO_MAX_ADDONS,
  STREMIO_MAX_CATALOG_ITEMS,
  STREMIO_MAX_CATALOG_ROWS,
  STREMIO_MAX_CATALOGS_PER_ADDON,
  STREMIO_MAX_STREAM_SCAN,
  STREMIO_MAX_STREAMS_PER_ADDON,
  STREMIO_STREAM_BODY_LIMIT,
  STREMIO_TIMEOUT_DEFAULT,
  STREMIO_TIMEOUT_MAX,
  STREMIO_TIMEOUT_MIN,
  StremioFetchError,
  activeStremioAddons,
  addonSupportsStream,
  anySignal,
  baseFromManifestUrl,
  catalogGenreChoices,
  catalogGenreOptions,
  catalogMeta,
  catalogUrl,
  catalogUrlWithExtras,
  classifyMediaUrl,
  classifyResolvableUrl,
  cleanStoredAddons,
  cleanText,
  detectQuality,
  enrichStremioSources,
  extractPlayableSources,
  fetchAddonMeta,
  fetchCatalogPage,
  fetchManifest,
  fetchStreamsFromAddon,
  fnv1a,
  isGenericStremioId,
  isUnsupportedMediaUrl,
  metaUrl,
  migrateStremioFavorite,
  normalizeManifest,
  normalizeManifestUrl,
  normalizeStremioTimeout,
  planStremioStreams,
  readJsonCapped,
  refreshStoredAddon,
  sanitizeStreamHeaders,
  sanitizeStreamSubtitles,
  selectStremioCatalogs,
  sourceFromStream,
  stremioConfigureUrl,
  stremioProviderId,
  streamUrl,
} from '../public/js/stremio.js';

const STREAM_ADDON_MANIFEST = {
  id: 'org.example.streams',
  name: 'Example Streams',
  version: '1.4.0',
  description: 'Line one\n\n\n\nLine two',
  logo: 'https://cdn.example/logo.png',
  types: ['movie', 'series', 'bogus'],
  resources: [
    'catalog',
    { name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt'] },
  ],
  idPrefixes: ['tt'],
  catalogs: [
    { type: 'movie', id: 'top-movies', name: 'Top Movies' },
    { type: 'series', id: 'trending-series', name: 'Trending Series', extra: [{ name: 'genre', isRequired: true }] },
    { type: 'tv', id: 'bad-type', name: 'Bad' },
    { type: 'movie', id: 'search', name: 'Search', extra: [{ name: 'search', isRequired: false }] },
  ],
};

function streamAddon(overrides = {}, manifestUrl = 'https://addon.example/manifest.json') {
  return normalizeManifest(
    {
      id: 'org.example.addon',
      name: 'Example Addon',
      version: '1.0.0',
      types: ['movie', 'series'],
      resources: ['catalog', { name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt'] }],
      catalogs: [{ type: 'movie', id: 'top', name: 'Top' }],
      ...overrides,
    },
    manifestUrl,
  );
}

function jsonResponse(payload, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/* ------------------------------------------------------------------ */
/* URLs and timeouts                                                   */
/* ------------------------------------------------------------------ */

test('manifest URLs normalize, preserve config paths, and only allow https or loopback http', () => {
  assert.equal(normalizeManifestUrl('https://addon.example'), 'https://addon.example/manifest.json');
  assert.equal(normalizeManifestUrl('  https://addon.example/config/  '), 'https://addon.example/config/manifest.json');
  assert.equal(
    normalizeManifestUrl('https://addon.example/cfg/manifest.json?x=1#frag'),
    'https://addon.example/cfg/manifest.json?x=1',
  );
  assert.equal(normalizeManifestUrl('https://addon.example/manifest.json/'), 'https://addon.example/manifest.json');
  assert.equal(
    normalizeManifestUrl('https://addon.example/cfg/manifest.json/?x=1#f'),
    'https://addon.example/cfg/manifest.json?x=1',
  );
  assert.equal(normalizeManifestUrl('http://127.0.0.1:7000'), 'http://127.0.0.1:7000/manifest.json');
  assert.equal(normalizeManifestUrl('http://localhost:7000/cfg'), 'http://localhost:7000/cfg/manifest.json');
  assert.equal(normalizeManifestUrl('http://addon.example/manifest.json'), '');
  assert.equal(normalizeManifestUrl('https://user:pass@addon.example/manifest.json'), '');
  assert.equal(normalizeManifestUrl('ftp://addon.example/manifest.json'), '');
  assert.equal(normalizeManifestUrl('not a url'), '');
  assert.equal(normalizeManifestUrl(''), '');

  assert.equal(baseFromManifestUrl('https://addon.example/config/manifest.json?x=1#h'), 'https://addon.example/config?x=1'); // query config preserved (M8)
  assert.equal(baseFromManifestUrl('https://addon.example/manifest.json'), 'https://addon.example');
  assert.equal(baseFromManifestUrl('https://addon.example/manifest.json/?x=1'), 'https://addon.example?x=1');
  assert.equal(
    streamUrl(baseFromManifestUrl('https://addon.example/manifest.json?x=1'), 'movie', 'tt1234567'),
    'https://addon.example/stream/movie/tt1234567.json?x=1',
  );
  assert.equal(
    streamUrl(baseFromManifestUrl('https://addon.example/manifest.json/?x=1'), 'movie', 'tt1234567'),
    'https://addon.example/stream/movie/tt1234567.json?x=1',
  );
  assert.equal(baseFromManifestUrl('http://127.0.0.1:7000/cfg/manifest.json'), 'http://127.0.0.1:7000/cfg');
  assert.equal(baseFromManifestUrl('http://addon.example/manifest.json'), '');

  // Private/loopback HTTPS literals are refused (L29); ordinary DNS names
  // starting with fc/fd are not false-positives.
  assert.equal(normalizeManifestUrl('https://localhost:8443/manifest.json'), '');
  assert.equal(normalizeManifestUrl('https://foo.localhost/manifest.json'), '');
  assert.equal(normalizeManifestUrl('https://[::ffff:127.0.0.1]/manifest.json'), '');
  assert.equal(normalizeManifestUrl('https://[::]/manifest.json'), '');
  assert.equal(normalizeManifestUrl('https://192.168.1.1/manifest.json'), '');
  assert.equal(normalizeManifestUrl('https://[fd00::1]/manifest.json'), '');
  assert.equal(normalizeManifestUrl('https://fcdn.example.com/manifest.json'), 'https://fcdn.example.com/manifest.json');
  assert.equal(classifyMediaUrl('https://localhost/v.mp4'), null);
});

test('timeout normalization defaults to 60s and clamps to 5–180', () => {
  assert.equal(STREMIO_TIMEOUT_DEFAULT, 60);
  assert.equal(STREMIO_TIMEOUT_MIN, 5);
  assert.equal(STREMIO_TIMEOUT_MAX, 180);
  assert.equal(normalizeStremioTimeout(undefined), 60);
  assert.equal(normalizeStremioTimeout('abc'), 60);
  assert.equal(normalizeStremioTimeout(null), 60);
  assert.equal(normalizeStremioTimeout(0), 5);
  assert.equal(normalizeStremioTimeout(-40), 5);
  assert.equal(normalizeStremioTimeout(4.4), 5);
  assert.equal(normalizeStremioTimeout('72.6'), 73);
  assert.equal(normalizeStremioTimeout(999), 180);
});

/* ------------------------------------------------------------------ */
/* Manifests and stored addons                                         */
/* ------------------------------------------------------------------ */

test('normalizeManifest builds the stored addon shape and drops unsupported resources and catalogs', () => {
  const addon = normalizeManifest(STREAM_ADDON_MANIFEST, 'https://addon.example/cfg');
  assert.equal(addon.url, 'https://addon.example/cfg/manifest.json');
  assert.equal(addon.base, 'https://addon.example/cfg');
  assert.equal(addon.id, 'org.example.streams');
  assert.equal(addon.name, 'Example Streams');
  assert.equal(addon.version, '1.4.0');
  assert.equal(addon.description, 'Line one\n\nLine two');
  assert.equal(addon.logo, 'https://cdn.example/logo.png');
  assert.deepEqual(addon.types, ['movie', 'series', 'bogus']);
  assert.deepEqual(addon.resources, ['catalog', 'stream']);
  assert.deepEqual(addon.stream, { types: ['movie', 'series'], idPrefixes: ['tt'] });
  assert.deepEqual(addon.catalog, { types: ['movie', 'series', 'bogus'], idPrefixes: ['tt'] });
  assert.deepEqual(addon.behaviorHints, { configurable: false, configurationRequired: false });
  assert.deepEqual(addon.catalogs, [
    {
      type: 'movie',
      id: 'top-movies',
      name: 'Top Movies',
      requiredExtra: false,
      extras: [],
      unsupportedRequired: false,
      requiresGenre: false,
      genreOptions: [],
    },
    {
      type: 'series',
      id: 'trending-series',
      name: 'Trending Series',
      requiredExtra: true,
      extras: [{ name: 'genre', options: [], required: true }],
      unsupportedRequired: false,
      requiresGenre: true,
      genreOptions: [],
    },
    {
      type: 'movie',
      id: 'search',
      name: 'Search',
      requiredExtra: false,
      extras: [{ name: 'search', required: false }],
      unsupportedRequired: false,
      requiresGenre: false,
      genreOptions: [],
    },
  ]);
  assert.equal(addon.enabled, false, 'new manifests start disabled');

  // Catalog resource types filter catalogs; legacy extraRequired arrays mark required extras;
  // behaviorHints flags are preserved for Settings' Configure link.
  const scoped = normalizeManifest(
    {
      id: 'org.scoped',
      name: 'Scoped',
      types: ['movie', 'series'],
      idPrefixes: ['tt'],
      behaviorHints: { configurable: true, configurationRequired: true, unknown: true },
      resources: [
        { name: 'catalog', types: ['movie'] },
        { name: 'stream', types: ['series'], idPrefixes: ['tmdb:'] },
      ],
      catalogs: [
        { type: 'movie', id: 'm1', name: 'Movies' },
        { type: 'series', id: 's1', name: 'Shows' },
        { type: 'movie', id: 'year', name: 'Year', extraRequired: ['genre'] },
        { type: 'movie', id: 'search', name: 'Search', extra: [{ name: 'genre', isRequired: false }], extraRequired: [] },
      ],
    },
    'https://scoped.example/cfg/manifest.json?x=1',
  );
  assert.deepEqual(scoped.stream, { types: ['series'], idPrefixes: ['tmdb:'] });
  assert.deepEqual(scoped.catalog, { types: ['movie'], idPrefixes: ['tt'] });
  assert.deepEqual(scoped.catalogs, [
    {
      type: 'movie',
      id: 'm1',
      name: 'Movies',
      requiredExtra: false,
      extras: [],
      unsupportedRequired: false,
      requiresGenre: false,
      genreOptions: [],
    },
    {
      type: 'movie',
      id: 'year',
      name: 'Year',
      requiredExtra: true,
      extras: [{ name: 'genre', options: [], required: true }],
      unsupportedRequired: false,
      requiresGenre: true,
      genreOptions: [],
    },
    {
      type: 'movie',
      id: 'search',
      name: 'Search',
      requiredExtra: false,
      extras: [{ name: 'genre', options: [], required: false }],
      unsupportedRequired: false,
      requiresGenre: false,
      genreOptions: [],
    },
  ]);
  assert.deepEqual(scoped.behaviorHints, { configurable: true, configurationRequired: true });
  assert.equal(stremioConfigureUrl(scoped), 'https://scoped.example/cfg/configure?x=1');
  assert.equal(stremioConfigureUrl(addon), '');
  assert.equal(stremioConfigureUrl(null), '');
  const requiredOnly = normalizeManifest(
    {
      id: 'org.required',
      name: 'Required',
      types: ['movie'],
      resources: ['catalog'],
      behaviorHints: { configurationRequired: true },
    },
    'https://required.example/manifest.json',
  );
  assert.deepEqual(requiredOnly.behaviorHints, { configurable: false, configurationRequired: true });
  assert.equal(stremioConfigureUrl(requiredOnly), 'https://required.example/configure');

  // Resource-level types/idPrefixes win; otherwise the manifest-level values apply.
  const fallback = normalizeManifest(
    {
      id: 'org.fallback',
      name: 'Fallback',
      types: ['series'],
      idPrefixes: ['tt', 'tmdb:'],
      resources: ['stream'],
      logo: 'http://insecure.example/logo.png',
    },
    'http://127.0.0.1:9000/addon/manifest.json',
  );
  assert.deepEqual(fallback.stream, { types: ['series'], idPrefixes: ['tt', 'tmdb:'] });
  assert.deepEqual(fallback.catalog, { types: ['series'], idPrefixes: ['tt', 'tmdb:'] });
  assert.equal(fallback.logo, '');
  assert.equal(fallback.url, 'http://127.0.0.1:9000/addon/manifest.json');
  assert.equal(fallback.base, 'http://127.0.0.1:9000/addon');

  // Catalog lists are capped per addon during normalization.
  const manyCatalogs = normalizeManifest(
    {
      id: 'org.many',
      name: 'Many',
      types: ['movie'],
      resources: ['catalog'],
      catalogs: Array.from({ length: 60 }, (_, i) => ({ type: 'movie', id: `c${i}`, name: `Catalog ${i}` })),
    },
    'https://many.example/manifest.json',
  );
  assert.equal(manyCatalogs.catalogs.length, STREMIO_MAX_CATALOGS_PER_ADDON);
  assert.equal(manyCatalogs.catalogs[0].id, 'c0');
  assert.equal(manyCatalogs.catalogs.at(-1).id, `c${STREMIO_MAX_CATALOGS_PER_ADDON - 1}`);

  assert.throws(() => normalizeManifest(STREAM_ADDON_MANIFEST, 'http://addon.example/manifest.json'), (err) => {
    assert.ok(err instanceof StremioFetchError);
    assert.equal(err.code, 'bad_url');
    return true;
  });
  assert.throws(() => normalizeManifest([], 'https://addon.example/manifest.json'), (err) => err.code === 'bad_manifest');
  assert.throws(() => normalizeManifest({ id: 'x' }, 'https://addon.example/manifest.json'), (err) => err.code === 'bad_manifest');
  assert.throws(() => normalizeManifest({ name: 'No Id' }, 'https://addon.example/manifest.json'), (err) => err.code === 'bad_manifest');
});

test('normalizeManifest preserves a declared genre default matched to cleaned options', () => {
  const manifest = normalizeManifest(
    {
      id: 'org.defaults',
      name: 'Defaults',
      types: ['movie', 'series', 'anime'],
      resources: ['catalog'],
      catalogs: [
        {
          type: 'series',
          id: 'tvdb.trending',
          name: 'TVDB Trending',
          extra: [
            { name: 'genre', options: ['Action', 'Comedy'], isRequired: true, default: 'comedy' },
            { name: 'skip' },
          ],
        },
        {
          type: 'movie',
          id: 'declared-all',
          name: 'Declared All',
          extra: [{ name: 'genre', options: ['All', 'Drama', 'Comedy'], default: 'Comedy' }],
        },
        {
          type: 'movie',
          id: 'bad-default',
          name: 'Bad Default',
          extra: [{ name: 'genre', options: ['Drama', 'Comedy'], isRequired: true, default: 'Bogus' }],
        },
        {
          type: 'anime',
          id: 'mal.top',
          name: 'MAL Top',
          extra: [{ name: 'genre', options: ['None'], default: 'None' }],
        },
      ],
    },
    'https://defaults.example/manifest.json',
  );
  const tvdb = manifest.catalogs[0];
  assert.equal(tvdb.genreDefault, 'Comedy', 'default canonicalizes to the declared option spelling');
  assert.equal(tvdb.extras[0].default, 'Comedy');
  assert.deepEqual(catalogGenreChoices(tvdb), {
    options: [
      { value: 'Action', label: 'Action' },
      { value: 'Comedy', label: 'Comedy' },
    ],
    defaultValue: 'Comedy',
  }, 'the manifest default genre is selected over the first option');
  const declaredAll = manifest.catalogs[1];
  assert.deepEqual(
    catalogGenreChoices(declaredAll),
    {
      options: [
        { value: 'All', label: 'All' },
        { value: 'Drama', label: 'Drama' },
        { value: 'Comedy', label: 'Comedy' },
      ],
      defaultValue: 'All',
    },
    'a declared All wins over the manifest default',
  );
  const bad = manifest.catalogs[2];
  assert.equal(Object.hasOwn(bad, 'genreDefault'), false);
  assert.equal(Object.hasOwn(bad.extras[0], 'default'), false);
  assert.equal(catalogGenreChoices(bad).defaultValue, 'Drama', 'invalid default falls back to the first option');
  const placeholder = manifest.catalogs[3];
  assert.equal(Object.hasOwn(placeholder, 'genreDefault'), false);
  assert.deepEqual(placeholder.genreOptions, []);
  assert.deepEqual(catalogGenreChoices(placeholder), { options: [], defaultValue: '' });
});

test('normalizeManifest accepts anime catalogs and selectStremioCatalogs labels them while skipping required-extra rows', () => {
  const manifest = normalizeManifest(
    {
      id: 'org.aio',
      name: 'AIO',
      types: ['movie', 'series', 'anime', 'anime.movie', 'anime.series', 'person'],
      resources: ['catalog', 'stream'],
      catalogs: [
        {
          type: 'anime',
          id: 'mal.top_movies',
          name: 'MAL Top Movies',
          extra: [{ name: 'genre', options: ['None'] }, { name: 'skip' }],
        },
        {
          type: 'anime',
          id: 'mal.top_series',
          name: 'MAL Top Series',
          extra: [{ name: 'genre', options: ['None'] }, { name: 'skip' }],
        },
        {
          type: 'anime.series',
          id: 'search.anime_series',
          name: 'Anime Series Search',
          extra: [{ name: 'search', isRequired: true }],
        },
        {
          type: 'anime.movie',
          id: 'search.anime_movie',
          name: 'Anime Movies Search',
          extra: [{ name: 'search', isRequired: true }],
        },
        { type: 'person', id: 'people', name: 'People' },
      ],
    },
    'https://aio.example/manifest.json',
  );
  assert.deepEqual(
    manifest.catalogs.map((c) => [c.type, c.id]),
    [
      ['anime', 'mal.top_movies'],
      ['anime', 'mal.top_series'],
      ['anime.series', 'search.anime_series'],
      ['anime.movie', 'search.anime_movie'],
    ],
    'anime types are kept; non-title person catalogs are dropped',
  );
  const rows = selectStremioCatalogs([{ ...manifest, enabled: true }]);
  assert.deepEqual(
    rows.map((r) => r.title),
    ['AIO · MAL Top Movies · Anime', 'AIO · MAL Top Series · Anime'],
    'optional-genre anime rows render; required-search anime rows are skipped',
  );
  assert.equal(rows[0].catalog.requiresGenre, false);
  assert.deepEqual(rows[0].catalog.genreOptions, [], 'placeholder None is not a genre');
  assert.deepEqual(catalogGenreChoices(rows[0].catalog), { options: [], defaultValue: '' });

  const scoped = normalizeManifest(
    {
      id: 'org.scoped-anime',
      name: 'Scoped Anime',
      types: ['anime'],
      resources: [{ name: 'catalog', types: ['movie'] }],
      catalogs: [{ type: 'anime', id: 'mal.top_movies', name: 'MAL Top Movies' }],
    },
    'https://scoped-anime.example/manifest.json',
  );
  assert.deepEqual(scoped.catalogs, [], 'catalog resource types still filter anime catalogs out');
  assert.equal(selectStremioCatalogs([{ ...scoped, enabled: true }]).length, 0);
});

test('cleanStoredAddons preserves stored anime catalog types and repairs legacy rows', () => {
  const cleaned = cleanStoredAddons([
    {
      url: 'https://aio.example/manifest.json',
      id: 'org.aio',
      name: 'AIO',
      types: ['movie', 'series', 'anime', 'anime.movie', 'anime.series'],
      resources: ['catalog'],
      catalog: { types: ['movie', 'series', 'anime', 'anime.movie', 'anime.series'], idPrefixes: [] },
      catalogs: [
        {
          type: 'anime',
          id: 'mal.top_movies',
          name: 'MAL Top Movies',
          extra: [{ name: 'genre', options: ['None'] }, { name: 'skip' }],
        },
        { type: 'anime.series', id: 'search.anime_series', name: 'Anime Series Search', extraRequired: ['search'] },
        { type: 'person', id: 'people', name: 'People' },
      ],
      enabled: true,
    },
  ]);
  assert.equal(cleaned.length, 1);
  assert.deepEqual(cleaned[0].catalogs.map((c) => c.type), ['anime', 'anime.series']);
  assert.deepEqual(cleaned[0].catalogs[0].extras, [
    { name: 'genre', options: [], required: false },
    { name: 'skip', required: false },
  ]);
  assert.equal(cleaned[0].catalogs[1].requiredExtra, true);
  assert.equal(cleaned[0].enabled, true);
});

test('cleanStoredAddons repairs fields, deduplicates by URL and caps stored entries', () => {
  const clean = cleanStoredAddons([
    {
      url: 'https://addon.example/manifest.json',
      id: ' org.example.addon ',
      name: ' Example Addon ',
      version: ' 2.0 ',
      types: ['movie', 'MOVIE', 'series'],
      resources: ['catalog', 'stream'],
      stream: { types: ['movie'], idPrefixes: ['tt'] },
      catalog: { types: ['movie'], idPrefixes: ['tt'] },
      behaviorHints: { configurable: true },
      catalogs: [
        { type: 'movie', id: 'top', name: 'Top', requiredExtra: false },
        { type: 'movie', id: 'year', name: 'Year', extraRequired: ['genre'] },
        { type: 'series', id: 'dropped', name: 'Dropped' },
        { type: 'bad', id: 'x', name: 'Bad' },
      ],
    },
    { url: 'https://addon.example/manifest.json', id: 'dup', name: 'Duplicate' },
    { url: 'http://addon.example/manifest.json', id: 'insecure', name: 'Insecure' },
    { url: 'https://addon.example/no-id.json', name: 'Missing Id' },
    null,
    'junk',
  ]);
  assert.equal(clean.length, 1);
  assert.equal(clean[0].url, 'https://addon.example/manifest.json');
  assert.equal(clean[0].id, 'org.example.addon');
  assert.equal(clean[0].name, 'Example Addon');
  assert.equal(clean[0].base, 'https://addon.example');
  assert.deepEqual(clean[0].types, ['movie', 'series']);
  assert.deepEqual(clean[0].stream, { types: ['movie'], idPrefixes: ['tt'] });
  assert.deepEqual(clean[0].catalog, { types: ['movie'], idPrefixes: ['tt'] });
  assert.deepEqual(clean[0].behaviorHints, { configurable: true, configurationRequired: false });
  assert.deepEqual(clean[0].catalogs, [
    {
      type: 'movie',
      id: 'top',
      name: 'Top',
      requiredExtra: false,
      extras: [],
      unsupportedRequired: false,
      requiresGenre: false,
      genreOptions: [],
    },
    {
      type: 'movie',
      id: 'year',
      name: 'Year',
      requiredExtra: true,
      extras: [{ name: 'genre', options: [], required: true }],
      unsupportedRequired: false,
      requiresGenre: true,
      genreOptions: [],
    },
  ]);
  assert.equal(clean[0].enabled, false, 'addons saved before the toggle existed stay disabled');

  const withDefault = cleanStoredAddons([
    {
      url: 'https://defaults.example/manifest.json',
      id: 'org.defaults',
      name: 'Defaults',
      types: ['series'],
      resources: ['catalog'],
      catalog: { types: ['series'], idPrefixes: [] },
      catalogs: [
        {
          type: 'series',
          id: 'tvdb.trending',
          name: 'TVDB Trending',
          extras: [{ name: 'genre', options: ['Action', 'Comedy'], required: true, default: 'comedy' }],
          requiresGenre: true,
          genreOptions: ['Action', 'Comedy'],
        },
      ],
    },
  ]);
  assert.equal(withDefault[0].catalogs[0].genreDefault, 'Comedy');
  assert.deepEqual(withDefault[0].catalogs[0].extras, [
    { name: 'genre', options: ['Action', 'Comedy'], required: true, default: 'Comedy' },
  ]);
  assert.equal(catalogGenreChoices(withDefault[0].catalogs[0]).defaultValue, 'Comedy');

  const legacy = cleanStoredAddons([
    {
      url: 'https://legacy.example/manifest.json',
      id: 'org.legacy',
      name: 'Legacy',
      types: ['movie', 'series'],
      resources: ['catalog'],
      catalogs: [{ type: 'movie', id: 'top', name: 'Top' }],
    },
  ]);
  assert.deepEqual(legacy[0].catalog, { types: ['movie', 'series'], idPrefixes: [] });
  assert.deepEqual(legacy[0].behaviorHints, { configurable: false, configurationRequired: false });

  const enabled = cleanStoredAddons([
    {
      url: 'https://addon.example/manifest.json',
      id: 'org.example.addon',
      name: 'Example Addon',
      types: ['movie'],
      resources: ['stream'],
      enabled: true,
    },
    {
      url: 'https://off.example/manifest.json',
      id: 'org.example.off',
      name: 'Off Addon',
      types: ['movie'],
      resources: ['stream'],
      enabled: 'yes',
    },
  ]);
  assert.equal(enabled[0].enabled, true);
  assert.equal(enabled[1].enabled, false);

  const many = Array.from({ length: STREMIO_MAX_ADDONS + 5 }, (_, i) => ({
    url: `https://addon${i}.example/manifest.json`,
    id: `addon-${i}`,
    name: `Addon ${i}`,
    types: ['movie'],
    resources: ['catalog'],
  }));
  assert.equal(cleanStoredAddons(many).length, STREMIO_MAX_ADDONS);
  assert.deepEqual(cleanStoredAddons('nope'), []);

  const broad = cleanStoredAddons([
    {
      url: 'https://broad.example/manifest.json',
      id: 'org.broad',
      name: 'Broad Addon',
      types: ['movie', 'series'],
      resources: ['catalog'],
      catalogs: Array.from({ length: 60 }, (_, i) => ({
        type: i % 2 ? 'movie' : 'series',
        id: `c${i}`,
        name: `Catalog ${i}`,
      })),
    },
  ]);
  assert.equal(broad[0].catalogs.length, STREMIO_MAX_CATALOGS_PER_ADDON, 'stored addons are capped per addon');
});

test('activeStremioAddons requires the master switch and each addon toggle', () => {
  const on = { ...streamAddon({ name: 'On Addon' }, 'https://on.example/manifest.json'), enabled: true };
  const off = { ...streamAddon({ name: 'Off Addon' }, 'https://off.example/manifest.json'), enabled: false };
  const legacy = streamAddon({ name: 'Legacy Addon' }, 'https://legacy.example/manifest.json');
  delete legacy.enabled;
  const raw = [on, off, legacy];

  assert.deepEqual(activeStremioAddons(raw, false), []);
  assert.deepEqual(activeStremioAddons(raw, undefined), []);
  assert.deepEqual(activeStremioAddons(raw, 'true'), []);
  assert.deepEqual(
    activeStremioAddons(raw, true).map((a) => a.name),
    ['On Addon'],
  );
  assert.deepEqual(
    activeStremioAddons([off, legacy], true),
    [],
  );
  assert.deepEqual(activeStremioAddons('nope', true), []);
  assert.deepEqual(activeStremioAddons([], true), []);
});

test('provider ids are stable lowercase stremio- hashes of the addon base', () => {
  const id = stremioProviderId({ base: 'https://Addon.Example/cfg/' });
  assert.match(id, /^stremio-[0-9a-f]{8}$/);
  assert.equal(id, `stremio-${fnv1a('https://Addon.Example/cfg')}`); // case-preserved (L32)
  assert.notEqual(stremioProviderId('https://addon.example/cfg'), id); // path case differs
  assert.notEqual(stremioProviderId({ base: 'https://addon.example/other' }), id);
  assert.match(stremioProviderId(''), /^stremio-[0-9a-f]{8}$/);
});

test('selectStremioCatalogs returns every catalog across addons and skips required extras', () => {
  assert.equal(STREMIO_CATALOG_FETCH_CONCURRENCY, 6);
  const addon = streamAddon({
    name: 'Catalog Addon',
    catalogs: [
      { type: 'movie', id: 'm1', name: 'Movies One' },
      { type: 'series', id: 's1', name: 'Shows' },
      { type: 'movie', id: 'm2', name: 'Movies Two' },
      { type: 'series', id: 's2', name: 'Shows Two' },
      { type: 'movie', id: 'm3', name: 'Movies Three' },
      { type: 'movie', id: 'search', name: 'Search', extra: [{ name: 'search', isRequired: true }] },
    ],
  });
  const rows = selectStremioCatalogs([addon]);
  assert.equal(rows.length, 5);
  assert.deepEqual(
    rows.map((r) => r.title),
    [
      'Catalog Addon · Movies One · Movies',
      'Catalog Addon · Shows · Series',
      'Catalog Addon · Movies Two · Movies',
      'Catalog Addon · Shows Two · Series',
      'Catalog Addon · Movies Three · Movies',
    ],
  );

  const addons = Array.from({ length: 4 }, (_, i) =>
    streamAddon(
      {
        id: `org.example.${i}`,
        name: `Addon ${i}`,
        catalogs: [1, 2, 3].map((n) => ({ type: n % 2 ? 'movie' : 'series', id: `c${n}`, name: `Catalog ${n}` })),
      },
      `https://addon${i}.example/manifest.json`,
    ),
  );
  const all = selectStremioCatalogs(addons);
  assert.equal(all.length, 12);
  assert.deepEqual(all.slice(0, 3).map((r) => r.addon.name), ['Addon 0', 'Addon 0', 'Addon 0']);
  assert.deepEqual(all.slice(-3).map((r) => r.addon.name), ['Addon 3', 'Addon 3', 'Addon 3']);

  const big = streamAddon(
    {
      id: 'org.big',
      name: 'Big Addon',
      catalogs: Array.from({ length: 60 }, (_, i) => ({
        type: i % 2 ? 'movie' : 'series',
        id: `c${i}`,
        name: `Catalog ${i}`,
      })),
    },
    'https://big.example/manifest.json',
  );
  const bigRows = selectStremioCatalogs([big]);
  assert.equal(bigRows.length, STREMIO_MAX_CATALOGS_PER_ADDON);
  assert.equal(bigRows[0].title, 'Big Addon · Catalog 0 · Series');
  assert.equal(bigRows.at(-1).title, `Big Addon · Catalog ${STREMIO_MAX_CATALOGS_PER_ADDON - 1} · Movies`);

  // Total rows are capped across addons (addon-major order).
  const crowded = Array.from({ length: 3 }, (_, a) =>
    streamAddon(
      {
        id: `org.crowded.${a}`,
        name: `Crowded ${a}`,
        catalogs: Array.from({ length: 12 }, (_, i) => ({
          type: 'movie',
          id: `m${i}`,
          name: `Movie ${i}`,
        })),
      },
      `https://crowded${a}.example/manifest.json`,
    ),
  );
  const crowdedRows = selectStremioCatalogs(crowded);
  assert.equal(crowdedRows.length, STREMIO_MAX_CATALOG_ROWS);
  assert.equal(crowdedRows[0].addon.name, 'Crowded 0');
  assert.equal(crowdedRows[11].addon.name, 'Crowded 0');
  assert.equal(crowdedRows[12].addon.name, 'Crowded 1');
  assert.equal(crowdedRows.at(-1).addon.name, 'Crowded 1');
  assert.ok(!crowdedRows.some((r) => r.addon.name === 'Crowded 2'));

  // Catalogs only render when the addon declares the catalog resource.
  const streamOnly = normalizeManifest(
    {
      id: 'org.streamonly',
      name: 'Stream Only',
      types: ['movie'],
      resources: [{ name: 'stream', types: ['movie'] }],
      catalogs: [{ type: 'movie', id: 'm1', name: 'Movies' }],
    },
    'https://streamonly.example/manifest.json',
  );
  assert.equal(selectStremioCatalogs([streamOnly]).length, 0);

  assert.equal(selectStremioCatalogs([]).length, 0);
  assert.equal(selectStremioCatalogs([streamAddon({ catalogs: [] })]).length, 0);
});

/* ------------------------------------------------------------------ */
/* Stream planning                                                     */
/* ------------------------------------------------------------------ */

test('planStremioStreams plans per-addon ids, prefers imdb at top level and builds episode ids', () => {
  const imdbAddon = streamAddon({ id: 'org.imdb', name: 'IMDb Addon' }, 'https://imdb.example/manifest.json');
  const tmdbAddon = streamAddon(
    {
      id: 'org.tmdb',
      name: 'TMDB Addon',
      resources: ['catalog', { name: 'stream', types: ['movie', 'series'], idPrefixes: ['tmdb:'] }],
    },
    'https://tmdb.example/manifest.json',
  );
  const catalogOnly = streamAddon(
    {
      id: 'org.catalog',
      name: 'Catalog Only',
      resources: ['catalog'],
    },
    'https://catalog.example/manifest.json',
  );

  assert.equal(addonSupportsStream(imdbAddon, 'movie', 'tt1234567'), true);
  assert.equal(addonSupportsStream(imdbAddon, 'series', 'tt1234567'), true);
  assert.equal(addonSupportsStream(imdbAddon, 'movie', 'tmdb:550'), false);
  assert.equal(addonSupportsStream(imdbAddon, 'other', 'tt1234567'), false);
  assert.equal(addonSupportsStream(tmdbAddon, 'series', 'tmdb:550'), true);
  assert.equal(addonSupportsStream(catalogOnly, 'movie', 'tt1234567'), false);
  assert.equal(addonSupportsStream(null, 'movie', 'tt1234567'), false);

  const moviePlan = planStremioStreams([catalogOnly, tmdbAddon, imdbAddon], {
    type: 'movie',
    imdbId: 'tt1234567',
    tmdbId: 550,
  });
  assert.deepEqual(
    moviePlan.addons.map((a) => [a.id, a.streamBaseId, a.streamId]),
    [
      ['org.tmdb', 'tmdb:550', 'tmdb:550'],
      ['org.imdb', 'tt1234567', 'tt1234567'],
    ],
  );
  assert.equal(moviePlan.type, 'movie');
  assert.equal(moviePlan.baseId, 'tt1234567');
  assert.equal(moviePlan.id, 'tt1234567');

  const seriesPlan = planStremioStreams([imdbAddon, tmdbAddon], {
    type: 'series',
    imdbId: 'tt0944947',
    tmdbId: 1399,
    season: 1,
    episode: 2,
  });
  assert.equal(seriesPlan.baseId, 'tt0944947');
  assert.equal(seriesPlan.id, 'tt0944947:1:2');
  assert.deepEqual(
    seriesPlan.addons.map((a) => [a.id, a.streamBaseId, a.streamId]),
    [
      ['org.imdb', 'tt0944947', 'tt0944947:1:2'],
      ['org.tmdb', 'tmdb:1399', 'tmdb:1399:1:2'],
    ],
  );

  // Top-level id prefers IMDb whenever any eligible addon supports it, even if a TMDB-only
  // addon is first in the list.
  assert.equal(moviePlan.id, 'tt1234567');

  const tmdbOnly = planStremioStreams([catalogOnly, tmdbAddon], {
    type: 'series',
    imdbId: '',
    tmdbId: 1399,
    season: 0,
    episode: 1,
  });
  assert.equal(tmdbOnly.baseId, 'tmdb:1399');
  assert.equal(tmdbOnly.id, 'tmdb:1399:0:1');
  assert.deepEqual(tmdbOnly.addons.map((a) => a.streamId), ['tmdb:1399:0:1']);

  const tmdbFallback = planStremioStreams([tmdbAddon], { type: 'movie', imdbId: 'tt1234567', tmdbId: 550 });
  assert.equal(tmdbFallback.baseId, 'tmdb:550');
  assert.equal(tmdbFallback.id, 'tmdb:550');
  assert.equal(tmdbFallback.addons[0].streamId, 'tmdb:550');
  assert.deepEqual(tmdbFallback.addons[0].streamAltIds, []);

  // An addon advertising both prefixes keeps the other as a fallback id (series-suffixed):
  // Unified Streams answers tmdb: series ids while its tt…:1:1 form returns no streams.
  const dualAddon = streamAddon(
    {
      id: 'org.dual',
      name: 'Dual Addon',
      resources: [
        {
          name: 'stream',
          types: ['movie', 'series'],
          idPrefixes: ['tt', 'tmdb:', 'tvdb:'],
        },
      ],
    },
    'https://dual.example/manifest.json',
  );
  const dualSeries = planStremioStreams([dualAddon], {
    type: 'series',
    imdbId: 'tt0903740',
    tmdbId: 1396,
    season: 1,
    episode: 1,
  });
  assert.equal(dualSeries.addons[0].streamId, 'tt0903740:1:1');
  assert.deepEqual(dualSeries.addons[0].streamAltIds, ['tmdb:1396:1:1']);
  const dualMovie = planStremioStreams([dualAddon], { type: 'movie', imdbId: 'tt0111161', tmdbId: 278 });
  assert.deepEqual(dualMovie.addons[0].streamAltIds, ['tmdb:278']);

  // Unprefixed manifests accept every id prefix.
  const openAddon = normalizeManifest(
    { id: 'org.open', name: 'Open', types: ['movie'], resources: ['stream'] },
    'https://open.example/manifest.json',
  );
  assert.equal(addonSupportsStream(openAddon, 'movie', 'tmdb:550'), true);

  assert.equal(planStremioStreams([imdbAddon], { type: 'series', imdbId: 'tt0944947', season: 1 }), null);
  assert.equal(planStremioStreams([imdbAddon], { type: 'movie', imdbId: '' }), null);
  assert.equal(planStremioStreams([imdbAddon], { type: 'movie', imdbId: 'bad' }), null);
  assert.equal(planStremioStreams([imdbAddon], { type: 'episode', imdbId: 'tt1234567' }), null);
  assert.equal(planStremioStreams([], { type: 'movie', imdbId: 'tt1234567' }), null);
  assert.equal(planStremioStreams([catalogOnly], { type: 'movie', imdbId: 'tt1234567' }), null);
});

test('stream and catalog URLs keep readable colons and encode path segments', () => {
  assert.equal(
    streamUrl('https://addon.example/cfg/', 'series', 'tt0944947:1:2'),
    'https://addon.example/cfg/stream/series/tt0944947:1:2.json',
  );
  assert.equal(streamUrl('https://addon.example', 'movie', 'tmdb:550'), 'https://addon.example/stream/movie/tmdb:550.json');
  assert.equal(catalogUrl('https://addon.example/cfg/', 'movie', 'top movies'), 'https://addon.example/cfg/catalog/movie/top%20movies.json');
});

/* ------------------------------------------------------------------ */
/* Playable filtering and source conversion                            */
/* ------------------------------------------------------------------ */

test('classifyMediaUrl accepts browser-playable HTTPS HLS/DASH/MP4/WebM/MKV/MOV and rejects the rest', () => {
  assert.deepEqual(classifyMediaUrl('https://cdn.example/movie.mp4?token=1'), {
    url: 'https://cdn.example/movie.mp4?token=1',
    kind: 'mp4',
  });
  assert.equal(classifyMediaUrl('https://cdn.example/master.m3u8#t=1').kind, 'hls');
  assert.equal(classifyMediaUrl('https://cdn.example/movie.m4v').kind, 'mp4');
  assert.equal(classifyMediaUrl('https://cdn.example/clip.WEBM').kind, 'webm');
  assert.deepEqual(classifyMediaUrl('https://cdn.example/movie.MKV?sig=1'), {
    url: 'https://cdn.example/movie.MKV?sig=1',
    kind: 'mkv',
  });
  assert.deepEqual(classifyMediaUrl('https://cdn.example/movie.mpd?token=1'), {
    url: 'https://cdn.example/movie.mpd?token=1',
    kind: 'dash',
  });
  assert.deepEqual(classifyMediaUrl('https://cdn.example/movie.mov'), {
    url: 'https://cdn.example/movie.mov',
    kind: 'mov',
  });
  assert.equal(classifyMediaUrl('https://cdn.example/proxy/manifest?token=abc').kind, 'hls');
  assert.equal(classifyMediaUrl('https://cdn.example/manifest').kind, 'hls');
  assert.equal(classifyMediaUrl('https://cdn.example/master').kind, 'hls');
  assert.equal(classifyMediaUrl('https://cdn.example/live/playlist?x=1').kind, 'hls');
  assert.equal(classifyMediaUrl('http://127.0.0.1:8080/dev.m3u8').kind, 'hls');
  assert.equal(classifyMediaUrl('http://localhost:8080/dev.mp4').kind, 'mp4');
  // S3/R2 presigned URLs without extensions classify from response-content-* query metadata.
  const r2 = classifyMediaUrl(
    'https://bucket.r2.cloudflarestorage.com/hub/opaque?X-Amz-Signature=1&response-content-disposition=attachment%3B%20filename%3D%22Film.2026.1080p.mkv%22',
  );
  assert.equal(r2.kind, 'mkv');
  assert.equal(
    r2.url,
    'https://bucket.r2.cloudflarestorage.com/hub/opaque?X-Amz-Signature=1&response-content-disposition=attachment%3B%20filename%3D%22Film.2026.1080p.mkv%22',
  );
  assert.equal(
    classifyMediaUrl('https://bucket.r2.cloudflarestorage.com/hub/opaque?response-content-disposition=Film.mkv').kind,
    'mkv',
  );
  assert.equal(
    classifyMediaUrl('https://cdn.example/file/opaque?response-content-type=video%2Fx-matroska').kind,
    'mkv',
  );
  assert.equal(
    classifyMediaUrl('https://cdn.example/file/opaque?response-content-type=application%2Fvnd.apple.mpegurl').kind,
    'hls',
  );
  assert.equal(classifyMediaUrl('https://cdn.example/file/opaque?response-content-type=text%2Fplain'), null);

  for (const bad of [
    'https://cdn.example/movie.avi',
    'https://cdn.example/file.avi',
    'https://cdn.example/stream/abc123',
    'http://cdn.example/movie.mp4',
    'http://23.45.67.89/movie.mp4',
    'https://user:pass@cdn.example/movie.mp4',
    'magnet:?xt=urn:btih:abc',
    '',
    null,
    undefined,
    42,
  ]) {
    assert.equal(classifyMediaUrl(bad), null, String(bad));
  }
});

test('unsupported file types are rejected while unknown and extensionless links are kept', () => {
  for (const bad of [
    'https://cdn.example/movie.flv',
    'https://cdn.example/movie.avi',
    'https://cdn.example/release.zip',
    'https://cdn.example/release.rar',
    'https://cdn.example/release.7z',
    'https://cdn.example/disk.iso',
    'https://cdn.example/setup.exe',
    'https://cdn.example/opaque?response-content-disposition=Film.avi',
    'https://cdn.example/opaque?response-content-type=application%2Fzip',
  ]) {
    assert.equal(isUnsupportedMediaUrl(bad), true, bad);
  }
  for (const ok of [
    'https://cdn.example/movie.mp4',
    'https://cdn.example/video.xyz',
    'https://cdn.example/download/abc123',
    'https://cdn.example/opaque?response-content-type=video%2Fmp4',
    'https://cdn.example/movie.mkv?response-content-disposition=film.avi',
  ]) {
    assert.equal(isUnsupportedMediaUrl(ok), false, ok);
  }

  const addon = streamAddon({ name: 'Filter Addon' });
  // Known bad extensions are dropped before enrichment; a supported path wins over a bad query label.
  assert.equal(sourceFromStream({ url: 'https://cdn.example/movie.flv' }, addon), null);
  assert.equal(sourceFromStream({ url: 'https://cdn.example/release.zip' }, addon), null);
  assert.equal(sourceFromStream({ url: 'https://cdn.example/movie.avi' }, addon), null);
  assert.equal(sourceFromStream({ url: 'https://cdn.example/disk.iso?x=1' }, addon), null);
  assert.equal(sourceFromStream({ url: 'https://cdn.example/movie.mkv?response-content-disposition=film.avi' }, addon).kind, 'mkv');

  // Unknown extensions and extensionless links are kept for bounded server-side probing.
  const unknown = sourceFromStream({ name: 'Unknown type', url: 'https://cdn.example/video.xyz' }, addon);
  assert.equal(unknown.kind, 'page');
  assert.equal(unknown.needsResolve, true);
  assert.equal(unknown.resolver, 'probe');
  assert.equal(unknown.url, 'https://cdn.example/video.xyz');
  const extensionless = sourceFromStream(
    { name: 'Opaque link', url: 'https://cdn.example/download/abc123?token=1' },
    addon,
  );
  assert.equal(extensionless.kind, 'page');
  assert.equal(extensionless.needsResolve, true);
  assert.equal(extensionless.resolver, 'probe');

  const extracted = extractPlayableSources(
    {
      streams: [
        { url: 'https://cdn.example/movie.flv' },
        { url: 'https://cdn.example/archive.zip' },
        { url: 'https://cdn.example/video.xyz' },
        { url: 'https://cdn.example/download/abc123' },
        { url: 'https://cdn.example/movie.mp4' },
      ],
    },
    addon,
  );
  assert.deepEqual(
    extracted.sources.map((s) => s.url),
    [
      'https://cdn.example/video.xyz',
      'https://cdn.example/download/abc123',
      'https://cdn.example/movie.mp4',
    ],
  );
  assert.equal(extracted.rejected, 2);
});

test('classifyResolvableUrl recognizes known redirect and file pages only', () => {
  assert.deepEqual(classifyResolvableUrl('https://pengu.uk/play/abc123?x=1'), {
    url: 'https://pengu.uk/play/abc123?x=1',
    resolver: 'pengu',
  });
  assert.equal(classifyResolvableUrl('https://cdn.pengu.uk/play/abc123').resolver, 'pengu');
  assert.deepEqual(classifyResolvableUrl('https://pixeldrain.dev/api/file/GG2MJSpy'), {
    url: 'https://pixeldrain.dev/api/file/GG2MJSpy',
    resolver: 'pixeldrain',
  });
  assert.equal(classifyResolvableUrl('https://pixeldrain.com/api/file/abc123?download=1').resolver, 'pixeldrain');
  assert.deepEqual(classifyResolvableUrl('https://hubcloud.mov/drive/abc123'), {
    url: 'https://hubcloud.mov/drive/abc123',
    resolver: 'hubcloud',
  });
  assert.equal(classifyResolvableUrl('https://hubdrive.xyz/file/xyz').resolver, 'hubdrive');
  assert.deepEqual(classifyResolvableUrl('https://fsharetv.co/api/media/abc123'), {
    url: 'https://fsharetv.co/api/media/abc123',
    resolver: 'fsharetv',
  });
  assert.equal(classifyResolvableUrl('https://cdn.fsharetv.co/api/media/tok?x=1').resolver, 'fsharetv');
  assert.deepEqual(classifyResolvableUrl('https://cno.to/api/s/21/movie/603'), {
    url: 'https://cno.to/api/s/21/movie/603',
    resolver: 'cno',
  });
  assert.equal(classifyResolvableUrl('https://www.cno.to/api/s/9/series/123').resolver, 'cno');
  assert.deepEqual(classifyResolvableUrl('https://files.example.workers.dev/d/tok123'), {
    url: 'https://files.example.workers.dev/d/tok123',
    resolver: 'workers',
  });

  for (const bad of [
    'https://pengu.uk/watch/abc123',
    'https://pixeldrain.dev/file/abc123',
    'https://hubcloud.mov/drive/admin',
    'https://hubdrive.xyz/',
    'https://hubcloud.evil.example/drive/abc',
    'https://fsharetv.co/api/stream/abc123',
    'https://fsharetv.co/api/media/',
    'https://cno.to/api/s/21/other/603',
    'https://workers.dev/d/tok123',
    'https://example.workers.dev/dl/tok123',
    'https://cdn.example/movie.mp4',
    'http://pengu.uk/play/abc123',
    'https://user:pass@pengu.uk/play/abc123',
    '',
    null,
  ]) {
    assert.equal(classifyResolvableUrl(bad), null, String(bad));
  }
});

test('sanitizeStreamHeaders keeps only allowed proxy headers and strips control characters', () => {
  assert.deepEqual(
    sanitizeStreamHeaders({
      referer: 'https://ref.example/\r\nX-Evil: 1',
      'User-Agent': 'Agent/1.0',
      origin: 'https://site.example',
      accept: '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
      'Sec-Fetch-User': '?1',
      Cookie: 'secret=1',
      Range: 'bytes=0-1',
      Referer2: 'nope',
    }),
    {
      Referer: 'https://ref.example/  X-Evil: 1',
      'User-Agent': 'Agent/1.0',
      Origin: 'https://site.example',
      Accept: '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
      'Sec-Fetch-User': '?1',
    },
  );
  assert.deepEqual(sanitizeStreamHeaders({ Referer: '  \n ', 'User-Agent': 42 }), {});
  assert.deepEqual(sanitizeStreamHeaders(null), {});
  assert.deepEqual(sanitizeStreamHeaders(['Referer']), {});
  // All C0 controls (not just CR/LF) are neutralized so signed tokens stay bounded/header-safe.
  assert.deepEqual(sanitizeStreamHeaders({ Referer: 'https://ref.example/\u0000\u0007\u001f\u007fok' }), {
    Referer: 'https://ref.example/    ok',
  });
});

test('detectQuality maps resolutions and 4k/uhd labels, defaulting to Auto', () => {
  assert.equal(detectQuality('Movie 2160p HDR'), '2160p');
  assert.equal(detectQuality('1080p web'), '1080p');
  assert.equal(detectQuality('DVD 576p'), '576p');
  assert.equal(detectQuality('480P'), '480p');
  assert.equal(detectQuality('Stream 4K'), '2160p');
  assert.equal(detectQuality('UHD rip'), '2160p');
  assert.equal(detectQuality('No resolution here'), 'Auto');
  assert.equal(detectQuality(''), 'Auto');
});

test('sourceFromStream converts playable links, keeps proxy headers and marks pages for resolution', () => {
  const addon = streamAddon({ name: '  Example\u0007  Addon  ' });
  const stream = {
    name: 'Example 1080p',
    title: 'Example 1080p · HDRip',
    url: 'https://cdn.example/video/master.m3u8?t=1',
    behaviorHints: {
      notWebReady: true,
      proxyHeaders: { request: { Referer: 'https://ref.example', Cookie: 'secret=1' } },
    },
  };
  const source = sourceFromStream(stream, addon);
  assert.equal(source.providerId, stremioProviderId(addon));
  assert.equal(source.providerName, 'Example Addon');
  assert.equal(source.mode, 'direct');
  assert.equal(source.kind, 'hls');
  assert.equal(source.quality, '1080p');
  assert.equal(source.language, '');
  assert.deepEqual(source.subtitleLanguages, []);
  assert.equal(source.url, stream.url);
  assert.equal(source.origin, 'stremio');
  assert.equal(source.needsResolve, false);
  assert.equal(source.resolver, undefined);
  assert.deepEqual(source.headers, { Referer: 'https://ref.example' });
  assert.equal(source.id, `stremio:${source.providerId.slice('stremio-'.length)}:${fnv1a(stream.url)}`);
  assert.match(source.label, /Example 1080p/);
  assert.ok(!source.label.includes('http'), 'http headers/hints must not leak into the label');

  // Direct MKV links are accepted and keep an empty header bag when none were provided.
  const mkv = sourceFromStream({ name: 'MKV 1080p', url: 'https://cdn.example/movie.mkv' }, addon);
  assert.equal(mkv.kind, 'mkv');
  assert.equal(mkv.needsResolve, false);
  assert.deepEqual(mkv.headers, {});

  // Extensionless S3/R2 links classify from response-content-disposition without resolution.
  const r2 = sourceFromStream(
    { name: 'R2 1080p', url: 'https://bucket.r2.cloudflarestorage.com/hub/opaque?response-content-disposition=film.mkv' },
    addon,
  );
  assert.equal(r2.kind, 'mkv');
  assert.equal(r2.needsResolve, false);

  // Known pages become resolver-marked sources instead of being discarded.
  const page = sourceFromStream(
    {
      name: 'HubCloud 1080p',
      url: 'https://hubcloud.mov/drive/abc123',
      behaviorHints: { proxyHeaders: { request: { referer: 'https://hubcloud.mov/' } } },
    },
    addon,
  );
  assert.equal(page.kind, 'page');
  assert.equal(page.needsResolve, true);
  assert.equal(page.resolver, 'hubcloud');
  assert.equal(page.url, 'https://hubcloud.mov/drive/abc123');
  assert.deepEqual(page.headers, { Referer: 'https://hubcloud.mov/' });
  assert.equal(page.id, `stremio:${page.providerId.slice('stremio-'.length)}:${fnv1a(page.url)}`);

  // Known-page precedence over manifest-like path hints: a page whose path ends
  // in /manifest stays a resolvable page instead of becoming direct HLS.
  const hintedPage = sourceFromStream(
    { name: 'Pengu page', url: 'https://pengu.uk/play/abc123/manifest' },
    addon,
  );
  assert.equal(hintedPage.kind, 'page');
  assert.equal(hintedPage.needsResolve, true);
  assert.equal(hintedPage.resolver, 'pengu');
  // Explicit media extensions still win on a known-page host.
  const explicitMedia = sourceFromStream(
    { name: 'Direct master', url: 'https://hubcloud.mov/drive/master.m3u8' },
    addon,
  );
  assert.equal(explicitMedia.kind, 'hls');
  assert.equal(explicitMedia.needsResolve, false);
  assert.equal(classifyMediaUrl('https://cdn.example/manifest', { pathHints: false }), null);
  assert.equal(classifyMediaUrl('https://cdn.example/master.m3u8', { pathHints: false }).kind, 'hls');

  // Same URL yields a stable id; a different URL changes it.
  assert.equal(sourceFromStream(stream, addon).id, source.id);
  assert.notEqual(sourceFromStream({ ...stream, url: 'https://cdn.example/other.mp4' }, addon).id, source.id);

  const noName = sourceFromStream({ url: 'https://cdn.example/video.mp4', title: '720p WebRip' }, addon);
  assert.equal(noName.quality, '720p');
  assert.equal(noName.label, '720p WebRip');

  for (const bad of [
    { infoHash: 'abcdef', fileIdx: 0 },
    { externalUrl: 'https://other.example/watch' },
    { ytId: 'dQw4w9WgXcQ' },
    { url: 'https://cdn.example/file.avi' },
    { url: 'http://cdn.example/movie.mp4' },
    { url: '' },
    null,
    'stream',
  ]) {
    assert.equal(sourceFromStream(bad, addon), null, JSON.stringify(bad));
  }
  assert.equal(sourceFromStream({ url: 'https://cdn.example/movie.mp4' }, null), null);
});

test('extractPlayableSources filters, deduplicates across seen URLs and enforces caps', () => {
  const addon = streamAddon({ name: 'Capped Addon' });
  const seen = new Set(['https://cdn.example/already.mp4']);
  const payload = {
    streams: [
      { name: 'Already', url: 'https://cdn.example/already.mp4' },
      { name: 'Torrent', infoHash: 'deadbeef' },
      { name: 'MKV', url: 'https://cdn.example/movie.mkv' },
      { name: 'One 1080p', url: 'https://cdn.example/one.m3u8' },
      { name: 'One dup', url: 'https://cdn.example/one.m3u8' },
      { name: 'Two 720p', url: 'https://cdn.example/two.mp4' },
      { name: 'Page dup', url: 'https://pengu.uk/play/abc123' },
      { name: 'Page', url: 'https://pengu.uk/play/abc123' },
    ],
  };
  const result = extractPlayableSources(payload, addon, { seenUrls: seen });
  assert.equal(result.scanned, 8);
  assert.equal(result.rejected, 4);
  assert.equal(result.truncated, false);
  assert.deepEqual(
    result.sources.map((s) => s.url),
    [
      'https://cdn.example/movie.mkv',
      'https://cdn.example/one.m3u8',
      'https://cdn.example/two.mp4',
      'https://pengu.uk/play/abc123',
    ],
  );
  assert.equal(result.sources[0].kind, 'mkv');
  assert.equal(result.sources[3].needsResolve, true);
  assert.equal(result.sources[3].resolver, 'pengu');
  assert.ok(seen.has('https://cdn.example/one.m3u8'));
  assert.ok(seen.has('https://pengu.uk/play/abc123'));

  const limited = extractPlayableSources(payload, addon, {
    seenUrls: new Set(['https://cdn.example/already.mp4']),
    maxStreams: 1,
    maxScan: 4,
  });
  assert.equal(limited.sources.length, 1);
  assert.equal(limited.scanned, 3);
  assert.equal(limited.truncated, true);

  // Default caps: 100 accepted per addon and 300 scanned per payload.
  const many = Array.from({ length: STREMIO_MAX_STREAM_SCAN + 10 }, (_, i) => ({
    url: `https://cdn.example/stream-${i}.mp4`,
  }));
  const capped = extractPlayableSources({ streams: many }, addon, { seenUrls: new Set() });
  assert.equal(capped.scanned, STREMIO_MAX_STREAMS_PER_ADDON);
  assert.equal(capped.sources.length, STREMIO_MAX_STREAMS_PER_ADDON);
  assert.equal(capped.truncated, true);

  // Rejected links keep scanning until the 300-link scan cap trips.
  const unscannable = Array.from({ length: STREMIO_MAX_STREAM_SCAN + 10 }, () => ({
    url: 'https://cdn.example/not-playable.avi',
  }));
  const scanCapped = extractPlayableSources({ streams: unscannable }, addon, { seenUrls: new Set() });
  assert.equal(scanCapped.sources.length, 0);
  assert.equal(scanCapped.scanned, STREMIO_MAX_STREAM_SCAN);
  assert.equal(scanCapped.truncated, true);

  assert.deepEqual(extractPlayableSources({}, addon), { sources: [], scanned: 0, rejected: 0, truncated: false });
  assert.deepEqual(extractPlayableSources(null, addon), { sources: [], scanned: 0, rejected: 0, truncated: false });
});

/* ------------------------------------------------------------------ */
/* Fetching: manifests, streams and catalogs                           */
/* ------------------------------------------------------------------ */

test('fetchManifest requests the normalized URL with no credentials and returns the normalized addon', async () => {
  const calls = [];
  const manifest = await fetchManifest('https://addon.example/cfg', {
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse(STREAM_ADDON_MANIFEST);
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://addon.example/cfg/manifest.json');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.mode, 'cors');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.cache, 'no-store');
  assert.equal(calls[0].init.redirect, 'follow');
  assert.equal(calls[0].init.headers, undefined);
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(manifest.base, 'https://addon.example/cfg');
  assert.equal(manifest.name, 'Example Streams');

  await assert.rejects(
    fetchManifest('https://addon.example/manifest.json', { fetchImpl: async () => jsonResponse({}, { status: 500 }) }),
    (err) => err instanceof StremioFetchError && err.code === 'http',
  );
  await assert.rejects(
    fetchManifest('https://addon.example/manifest.json', { fetchImpl: async () => Promise.reject(new TypeError('CORS')) }),
    (err) => err instanceof StremioFetchError && err.code === 'network',
  );
  await assert.rejects(
    fetchManifest('https://addon.example/manifest.json', { fetchImpl: async () => new Response('not json', { status: 200 }) }),
    (err) => err instanceof StremioFetchError && err.code === 'bad_json',
  );
});

test('readJsonCapped rejects oversized bodies from headers and streaming chunks', async () => {
  const fake = {
    headers: { get: (name) => (name === 'content-length' ? '999' : null) },
    body: { cancel: async () => {} },
  };
  await assert.rejects(readJsonCapped(fake, 100), (err) => err.code === 'too_large');

  const chunk = new TextEncoder().encode('{"data":"' + 'x'.repeat(200) + '"}');
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(chunk);
      controller.close();
    },
  });
  await assert.rejects(readJsonCapped(new Response(stream), 50), (err) => err.code === 'too_large');

  const small = await readJsonCapped(jsonResponse({ ok: true }), 100);
  assert.deepEqual(small, { ok: true });
});

test('default addon body caps cover large multi-megabyte responses', async () => {
  assert.equal(STREMIO_MANIFEST_BODY_LIMIT, 1 * 1024 * 1024);
  assert.equal(STREMIO_STREAM_BODY_LIMIT, 8 * 1024 * 1024);
  assert.equal(STREMIO_CATALOG_BODY_LIMIT, 8 * 1024 * 1024);

  // A stream response above the old 2 MiB cap still parses with the default limit.
  const largeStream = { streams: [{ url: 'https://cdn.example/movie.mp4', title: 'x'.repeat(2.5 * 1024 * 1024) }] };
  const parsed = await readJsonCapped(jsonResponse(largeStream));
  assert.equal(parsed.streams.length, 1);
  assert.equal(parsed.streams[0].url, 'https://cdn.example/movie.mp4');

  // Request bodies for our own link-preparation endpoint stay below the 128 KB server cap.
  assert.ok(STREMIO_ENRICH_BODY_LIMIT < 128 * 1024);
});

test('fetchStreamsFromAddon fetches in the browser, converts streams and never throws', async () => {
  const addon = streamAddon({ name: 'Stream Addon' });
  const calls = [];
  const seen = new Set();
  const res = await fetchStreamsFromAddon(addon, {
    type: 'movie',
    id: 'tt1234567',
    seenUrls: seen,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({
        streams: [
          { name: 'HLS 1080p', url: 'https://cdn.example/master.m3u8' },
          { name: 'MP4 720p', url: 'https://cdn.example/movie.mp4' },
          { name: 'Torrent', infoHash: 'abc' },
          { name: 'Duplicate', url: 'https://cdn.example/movie.mp4' },
        ],
      });
    },
  });
  assert.equal(calls[0].url, 'https://addon.example/stream/movie/tt1234567.json');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.mode, 'cors');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.cache, 'no-store');
  assert.equal(res.ok, true);
  assert.equal(res.addonId, 'org.example.addon');
  assert.equal(res.addonName, 'Stream Addon');
  assert.deepEqual(
    res.sources.map((s) => s.url),
    ['https://cdn.example/master.m3u8', 'https://cdn.example/movie.mp4'],
  );
  assert.equal(res.scanned, 4);
  assert.equal(res.rejected, 2);

  const badPayload = await fetchStreamsFromAddon(addon, {
    type: 'movie',
    id: 'tt1234567',
    fetchImpl: async () => jsonResponse({ streams: 'nope' }),
  });
  assert.equal(badPayload.ok, false);
  assert.equal(badPayload.code, 'bad_payload');

  const nonObject = await fetchStreamsFromAddon(addon, {
    type: 'movie',
    id: 'tt1234567',
    fetchImpl: async () => jsonResponse([]),
  });
  assert.equal(nonObject.ok, false);
  assert.equal(nonObject.code, 'bad_payload');

  const httpError = await fetchStreamsFromAddon(addon, {
    type: 'movie',
    id: 'tt1234567',
    fetchImpl: async () => jsonResponse({ error: 'down' }, { status: 503 }),
  });
  assert.equal(httpError.ok, false);
  assert.equal(httpError.aborted, false);
  assert.equal(httpError.code, 'http');

  const network = await fetchStreamsFromAddon(addon, {
    type: 'movie',
    id: 'tt1234567',
    fetchImpl: async () => Promise.reject(new TypeError('Failed to fetch')),
  });
  assert.equal(network.ok, false);
  assert.equal(network.code, 'network');

  const tooBig = await fetchStreamsFromAddon(addon, {
    type: 'movie',
    id: 'tt1234567',
    maxBytes: 10,
    fetchImpl: async () => jsonResponse({ streams: [{ url: 'https://cdn.example/movie.mp4' }] }),
  });
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.code, 'too_large');

  const noBase = await fetchStreamsFromAddon({ name: 'No Base' }, { type: 'movie', id: 'tt1234567' });
  assert.equal(noBase.ok, false);
  assert.equal(noBase.code, 'bad_addon');
});

test('fetchStreamsFromAddon falls back to alt ids only when the preferred id yields no playable streams', async () => {
  const addon = streamAddon({ name: 'Dual Addon' });
  const calls = [];
  const res = await fetchStreamsFromAddon(addon, {
    type: 'series',
    id: 'tt0903740:1:1',
    altIds: ['tmdb:1396:1:1'],
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.includes('/stream/series/tt0903740%3A1%3A1.json') || url.includes('tt0903740:1:1.json')) {
        return jsonResponse({ streams: [] });
      }
      return jsonResponse({ streams: [{ name: 'HLS 1080p', url: 'https://cdn.example/master.m3u8' }] });
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.sources.length, 1);
  assert.equal(calls.length, 2);
  assert.match(calls[1], /tmdb:1396:1:1\.json$/);

  // No fallback request when the preferred id already returns playable streams.
  const calls2 = [];
  const firstHit = await fetchStreamsFromAddon(addon, {
    type: 'movie',
    id: 'tt0111161',
    altIds: ['tmdb:278'],
    fetchImpl: async (url) => {
      calls2.push(url);
      return jsonResponse({ streams: [{ name: 'MP4', url: 'https://cdn.example/movie.mp4' }] });
    },
  });
  assert.equal(firstHit.ok, true);
  assert.equal(calls2.length, 1);

  // A failing preferred id does not hide a later id that answers.
  const calls3 = [];
  const recovered = await fetchStreamsFromAddon(addon, {
    type: 'movie',
    id: 'tt0111161',
    altIds: ['tmdb:278'],
    fetchImpl: async (url) => {
      calls3.push(url);
      if (url.includes('tt0111161')) return jsonResponse({ error: 'boom' }, { status: 500 });
      return jsonResponse({ streams: [{ name: 'MP4', url: 'https://cdn.example/movie.mp4' }] });
    },
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.sources.length, 1);
  assert.equal(calls3.length, 2);

  // All ids empty: still an ok-empty result, and no id is fetched twice.
  const calls4 = [];
  const empty = await fetchStreamsFromAddon(addon, {
    type: 'movie',
    id: 'tt0111161',
    altIds: ['tmdb:278', 'tmdb:278'],
    fetchImpl: async (url) => {
      calls4.push(url);
      return jsonResponse({ streams: [] });
    },
  });
  assert.equal(empty.ok, true);
  assert.equal(empty.sources.length, 0);
  assert.equal(calls4.length, 2);
});

test('fetchStreamsFromAddon distinguishes timeout aborts from cancellations', async () => {
  const addon = streamAddon();

  const timeoutController = new AbortController();
  const pending = fetchStreamsFromAddon(addon, {
    type: 'movie',
    id: 'tt1234567',
    signal: timeoutController.signal,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      }),
  });
  timeoutController.abort('stremio-timeout');
  const timedOut = await pending;
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.aborted, false);
  assert.equal(timedOut.code, 'timeout');

  const cancelController = new AbortController();
  const pendingCancel = fetchStreamsFromAddon(addon, {
    type: 'movie',
    id: 'tt1234567',
    signal: cancelController.signal,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      }),
  });
  cancelController.abort();
  const cancelled = await pendingCancel;
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.aborted, true);
  assert.equal(cancelled.code, 'aborted');
});

test('addon fetches retry network failures with a cache-busted URL and keep HTTP errors single-shot', async () => {
  const addon = streamAddon();
  const calls = [];
  const res = await fetchStreamsFromAddon(addon, {
    type: 'movie',
    id: 'tt1234567',
    retryDelaysMs: [0, 0],
    fetchImpl: async (url) => {
      calls.push(url);
      if (calls.length === 1) throw new TypeError('Failed to fetch');
      return jsonResponse({ streams: [{ url: 'https://cdn.example/master.m3u8' }] });
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.sources.length, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0], 'https://addon.example/stream/movie/tt1234567.json');
  assert.match(calls[1], /^https:\/\/addon\.example\/stream\/movie\/tt1234567\.json\?_rr_retry=1-\d+$/);

  const httpCalls = [];
  const httpRes = await fetchStreamsFromAddon(addon, {
    type: 'movie',
    id: 'tt1234567',
    retryDelaysMs: [0, 0],
    fetchImpl: async (url) => {
      httpCalls.push(url);
      return jsonResponse({ error: 'down' }, { status: 503 });
    },
  });
  assert.equal(httpRes.ok, false);
  assert.equal(httpRes.code, 'http');
  assert.equal(httpCalls.length, 1);
  assert.equal(httpCalls[0], 'https://addon.example/stream/movie/tt1234567.json');
});

test('addon fetch retries stop when exhausted, aborted during the wait, or timed out', async () => {
  const addon = streamAddon();
  const exhaustedCalls = [];
  const exhausted = await fetchStreamsFromAddon(addon, {
    type: 'movie',
    id: 'tt1234567',
    retryDelaysMs: [0, 0],
    fetchImpl: async (url) => {
      exhaustedCalls.push(url);
      throw new TypeError('CORS');
    },
  });
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.code, 'network');
  assert.equal(exhaustedCalls.length, 3);
  assert.match(exhaustedCalls[1], /_rr_retry=1-/);
  assert.match(exhaustedCalls[2], /_rr_retry=2-/);

  const controller = new AbortController();
  const abortCalls = [];
  setTimeout(() => controller.abort(), 15);
  const aborted = await fetchStreamsFromAddon(addon, {
    type: 'movie',
    id: 'tt1234567',
    signal: controller.signal,
    retryDelaysMs: [5000, 5000],
    fetchImpl: async (url) => {
      abortCalls.push(url);
      throw new TypeError('Failed to fetch');
    },
  });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.code, 'aborted');
  assert.equal(abortCalls.length, 1);

  const timeoutCalls = [];
  // AbortSignal.timeout() uses an unref'd timer; keep the test process alive until it fires.
  const keepAlive = setTimeout(() => {}, 1000);
  let timedOut;
  try {
    timedOut = await fetchCatalogPage(
      addon,
      { type: 'movie', id: 'top' },
      {
        timeoutMs: 25,
        retryDelaysMs: [0, 0],
        fetchImpl: (_url, init) => {
          timeoutCalls.push(init.signal);
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
          });
        },
      },
    );
  } finally {
    clearTimeout(keepAlive);
  }
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.aborted, false);
  assert.equal(timedOut.code, 'timeout');
  assert.equal(timeoutCalls.length, 1);
});

/* ------------------------------------------------------------------ */
/* Link enrichment                                                     */
/* ------------------------------------------------------------------ */

test('enrichStremioSources validates proxy results and preserves source identity', async () => {
  const calls = [];
  const sources = [
    {
      id: 'a',
      url: 'https://cdn.example/movie.mkv',
      kind: 'mkv',
      needsResolve: false,
      headers: { referer: 'https://ref.example/\nX-Evil: 1', Cookie: 'drop-me' },
      providerId: 'stremio-abc12345',
    },
    {
      id: 'b',
      url: 'https://pengu.uk/play/abc',
      kind: 'page',
      needsResolve: true,
      resolver: 'pengu',
      headers: {},
      providerId: 'stremio-abc12345',
    },
    { id: 'c', url: 'https://cdn.example/dead.mp4', kind: 'mp4', needsResolve: false },
    { id: 'd', url: 'https://cdn.example/evil.mp4', kind: 'mp4', needsResolve: false },
    { id: 'e', url: 'https://cdn.example/nonproxy.mp4', kind: 'mp4', needsResolve: false },
    { id: 'f', url: 'https://cdn.example/extraparam.mp4', kind: 'mp4', needsResolve: false },
    { id: 'g', url: 'https://cdn.example/badkind.mp4', kind: 'mp4', needsResolve: false },
    null,
    { url: '' },
  ];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return jsonResponse({
      results: [
        { ok: true, url: '/api/proxy?t=dG9rMQ.sig1', kind: 'mkv' },
        { ok: true, url: '/api/proxy?t=dG9rMg.sig2', kind: 'hls' },
        { ok: false, error: 'Upstream responded 403.' },
        { ok: true, url: 'https://evil.example/api/proxy?t=dG9rMw.sig3', kind: 'mp4' },
        { ok: true, url: '/api/other?t=dG9rNA.sig4', kind: 'mp4' },
        { ok: true, url: '/api/proxy?t=dG9rNQ.sig5&extra=1', kind: 'mp4' },
        { ok: true, url: '/api/proxy?t=dG9rNg.sig6', kind: 'exe' },
      ],
    });
  };
  const out = await enrichStremioSources(sources, { fetchImpl });
  assert.equal(out.ok, true);
  assert.equal(out.dropped, 7);
  assert.equal(out.sources.length, 2);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/stremio/proxy');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(calls[0].body.items, [
    {
      url: 'https://cdn.example/movie.mkv',
      resolve: false,
      headers: { Referer: 'https://ref.example/ X-Evil: 1' },
    },
    { url: 'https://pengu.uk/play/abc', resolve: true },
    { url: 'https://cdn.example/dead.mp4', resolve: false },
    { url: 'https://cdn.example/evil.mp4', resolve: false },
    { url: 'https://cdn.example/nonproxy.mp4', resolve: false },
    { url: 'https://cdn.example/extraparam.mp4', resolve: false },
    { url: 'https://cdn.example/badkind.mp4', resolve: false },
  ]);

  const first = out.sources[0];
  assert.equal(first.id, 'a');
  assert.equal(first.providerId, 'stremio-abc12345');
  assert.equal(first.url, '/api/proxy?t=dG9rMQ.sig1');
  assert.equal(first.kind, 'mkv');
  assert.equal(first.needsResolve, false);
  assert.equal(first.resolvedFrom, 'https://cdn.example/movie.mkv');
  assert.deepEqual(first.headers, { referer: 'https://ref.example/\nX-Evil: 1', Cookie: 'drop-me' });

  const second = out.sources[1];
  assert.equal(second.id, 'b');
  assert.equal(second.url, '/api/proxy?t=dG9rMg.sig2');
  assert.equal(second.kind, 'hls');
  assert.equal(second.needsResolve, false);
  assert.equal(second.resolvedFrom, 'https://pengu.uk/play/abc');
  assert.equal(sources[0].url, 'https://cdn.example/movie.mkv', 'input sources are not mutated');
});

test('enrichStremioSources accepts long signed proxy URLs up to the proxy URL cap', async () => {
  const accepted = `/api/proxy?t=${'a'.repeat(9000)}.sig`;
  const rejected = `/api/proxy?t=${'a'.repeat(32768)}.sig`;
  const out = await enrichStremioSources(
    [
      { id: 'long', url: 'https://cdn.example/long.mp4', kind: 'mp4' },
      { id: 'too-long', url: 'https://cdn.example/huge.mp4', kind: 'mp4' },
    ],
    {
      fetchImpl: async () =>
        jsonResponse({
          results: [
            { ok: true, url: accepted, kind: 'mp4' },
            { ok: true, url: rejected, kind: 'mp4' },
          ],
        }),
    },
  );
  assert.equal(out.ok, true);
  assert.equal(out.sources.length, 1);
  assert.equal(out.sources[0].id, 'long');
  assert.equal(out.sources[0].url, accepted);
  assert.equal(out.dropped, 1);
});

test('enrichStremioSources keeps only validated directUrl values', async () => {
  const sources = [
    { id: 'a', url: 'https://cdn.example/a.mp4', kind: 'mp4' },
    { id: 'b', url: 'https://cdn.example/b.mp4', kind: 'mp4' },
    { id: 'c', url: 'https://cdn.example/c.mp4', kind: 'mp4' },
    { id: 'd', url: 'https://cdn.example/d.mp4', kind: 'mp4' },
    { id: 'e', url: 'https://cdn.example/e.mp4', kind: 'mp4', directUrl: 'https://stale.example/e.mp4' },
    { id: 'f', url: 'https://cdn.example/f.mp4', kind: 'mp4' },
  ];
  const out = await enrichStremioSources(sources, {
    fetchImpl: async () =>
      jsonResponse({
        results: [
          { ok: true, url: '/api/proxy?t=a.sig', kind: 'mp4', directUrl: 'https://cdn.example/a-direct.mp4' },
          { ok: true, url: '/api/proxy?t=b.sig', kind: 'mp4', directUrl: 'https://127.0.0.1/b.mp4' },
          { ok: true, url: '/api/proxy?t=c.sig', kind: 'mp4', directUrl: 'https://user:pass@cdn.example/c.mp4' },
          { ok: true, url: '/api/proxy?t=d.sig', kind: 'mp4', directUrl: 'http://cdn.example/d.mp4' },
          { ok: true, url: '/api/proxy?t=e.sig', kind: 'mp4' },
          { ok: true, url: '/api/proxy?t=f.sig', kind: 'mp4', directUrl: 'http://127.0.0.1:9000/f.mp4' },
        ],
      }),
  });
  assert.equal(out.ok, true);
  assert.equal(out.dropped, 0);
  assert.equal(out.sources.length, 6);
  assert.equal(out.sources[0].url, '/api/proxy?t=a.sig');
  assert.equal(out.sources[0].directUrl, 'https://cdn.example/a-direct.mp4');
  assert.equal(out.sources[5].directUrl, 'http://127.0.0.1:9000/f.mp4');
  for (const i of [1, 2, 3, 4]) {
    assert.equal(Object.hasOwn(out.sources[i], 'directUrl'), false, `source ${out.sources[i].id}`);
  }
  assert.equal(sources[0].url, 'https://cdn.example/a.mp4', 'input sources are not mutated');
});

test('enrichStremioSources keeps only validated manifestProxyUrl values for HLS/DASH', async () => {
  const sources = [
    {
      id: 'hls-valid',
      url: 'https://cdn.example/master.m3u8',
      kind: 'hls',
      manifestProxyUrl: '/api/proxy?t=stale.sig',
    },
    {
      id: 'dash-valid',
      url: 'https://cdn.example/manifest.mpd',
      kind: 'dash',
    },
    {
      id: 'mp4-mismatch',
      url: 'https://cdn.example/movie.mp4',
      kind: 'mp4',
      manifestProxyUrl: '/api/proxy?t=stale-mp4.sig',
    },
    {
      id: 'hls-same-url',
      url: 'https://cdn.example/same.m3u8',
      kind: 'hls',
    },
    {
      id: 'hls-absolute',
      url: 'https://cdn.example/abs.m3u8',
      kind: 'hls',
    },
    {
      id: 'hls-extra-query',
      url: 'https://cdn.example/query.m3u8',
      kind: 'hls',
    },
    {
      id: 'hls-stale',
      url: 'https://cdn.example/stale.m3u8',
      kind: 'hls',
      manifestProxyUrl: '/api/proxy?t=old.sig',
    },
  ];
  const out = await enrichStremioSources(sources, {
    fetchImpl: async () =>
      jsonResponse({
        results: [
          {
            ok: true,
            url: '/api/proxy?t=hls-full.sig1',
            manifestProxyUrl: '/api/proxy?t=hls-manifest.sig2',
            directUrl: 'https://cdn.example/master-direct.m3u8',
            kind: 'hls',
          },
          {
            ok: true,
            url: '/api/proxy?t=dash-full.sig3',
            manifestProxyUrl: '/api/proxy?t=dash-manifest.sig4',
            kind: 'dash',
          },
          {
            ok: true,
            url: '/api/proxy?t=mp4-full.sig5',
            manifestProxyUrl: '/api/proxy?t=mp4-manifest.sig6',
            kind: 'mp4',
          },
          {
            ok: true,
            url: '/api/proxy?t=same.sig7',
            manifestProxyUrl: '/api/proxy?t=same.sig7',
            kind: 'hls',
          },
          {
            ok: true,
            url: '/api/proxy?t=abs-full.sig8',
            manifestProxyUrl: 'https://cdn.example/api/proxy?t=abs-manifest.sig9',
            kind: 'hls',
          },
          {
            ok: true,
            url: '/api/proxy?t=query-full.sig10',
            manifestProxyUrl: '/api/proxy?t=query-manifest.sig11&extra=1',
            kind: 'hls',
          },
          { ok: true, url: '/api/proxy?t=stale-full.sig12', kind: 'hls' },
        ],
      }),
  });
  assert.equal(out.ok, true);
  assert.equal(out.dropped, 0);
  assert.equal(out.sources.length, 7);
  assert.equal(out.sources[0].manifestProxyUrl, '/api/proxy?t=hls-manifest.sig2');
  assert.equal(out.sources[0].directUrl, 'https://cdn.example/master-direct.m3u8');
  assert.equal(out.sources[1].manifestProxyUrl, '/api/proxy?t=dash-manifest.sig4');
  for (const i of [2, 3, 4, 5, 6]) {
    assert.equal(
      Object.hasOwn(out.sources[i], 'manifestProxyUrl'),
      false,
      `source ${out.sources[i].id}`,
    );
  }
  assert.equal(sources[0].manifestProxyUrl, '/api/proxy?t=stale.sig', 'input sources are not mutated');
});

test('enrichStremioSources batches at 20 with bounded concurrency and keeps order', async () => {
  assert.equal(STREMIO_ENRICH_CONCURRENCY, 2);
  const count = STREMIO_ENRICH_BATCH_SIZE * 2 + 3;
  const sources = Array.from({ length: count }, (_, i) => ({
    id: `src-${i}`,
    url: `https://cdn.example/movie-${i}.mp4`,
    kind: 'mp4',
    needsResolve: false,
  }));
  const batchSizes = [];
  let started = 0;
  let active = 0;
  let maxStarted = 0;
  const out = await enrichStremioSources(sources, {
    fetchImpl: async (_url, init) => {
      started += 1;
      active += 1;
      maxStarted = Math.max(maxStarted, active);
      const { items } = JSON.parse(init.body);
      batchSizes.push(items.length);
      await Promise.resolve();
      active -= 1;
      return jsonResponse({
        results: items.map((item) => ({
          ok: true,
          url: `/api/proxy?t=dG9r-${item.url.split('movie-')[1].split('.')[0]}.sig`,
          kind: 'mp4',
        })),
      });
    },
  });
  assert.equal(out.ok, true);
  assert.equal(out.dropped, 0);
  assert.deepEqual(batchSizes, [20, 20, 3]);
  assert.equal(maxStarted, STREMIO_ENRICH_CONCURRENCY, 'batches are bounded and posted concurrently');
  assert.equal(out.sources.length, count);
  for (let i = 0; i < count; i++) {
    assert.equal(out.sources[i].id, `src-${i}`);
    assert.ok(out.sources[i].url.startsWith('/api/proxy?t=dG9r-'));
    assert.equal(out.sources[i].resolvedFrom, `https://cdn.example/movie-${i}.mp4`);
  }
  assert.deepEqual(await enrichStremioSources([], { fetchImpl: async () => assert.fail('no fetch expected') }), {
    ok: true,
    sources: [],
    dropped: 0,
  });
});

test('enrichStremioSources splits batches by serialized body bytes below the server JSON cap', async () => {
  const count = 20; // At the item cap, so only the byte budget can force multiple batches.
  const sources = Array.from({ length: count }, (_, i) => ({
    id: `src-${i}`,
    url: `https://cdn.example/${String(i).padStart(2, '0')}-${'a'.repeat(6500)}.mp4`,
    kind: 'mp4',
    needsResolve: false,
    headers: {
      Referer: `https://ref.example/${'r'.repeat(580)}`,
      'User-Agent': 'u'.repeat(600),
      Origin: `https://origin.example/${'o'.repeat(570)}`,
      'Accept-Language': 'l'.repeat(600),
    },
  }));
  const calls = [];
  const out = await enrichStremioSources(sources, {
    fetchImpl: async (_url, init) => {
      const { items } = JSON.parse(init.body);
      calls.push({ bytes: Buffer.byteLength(init.body), count: items.length });
      return jsonResponse({
        results: items.map(() => ({ ok: true, url: '/api/proxy?t=dG9r.sig', kind: 'mp4' })),
      });
    },
  });
  assert.equal(out.ok, true);
  assert.equal(out.dropped, 0);
  assert.equal(out.sources.length, count);
  assert.deepEqual(out.sources.map((s) => s.id), sources.map((s) => s.id));
  assert.ok(STREMIO_ENRICH_BODY_LIMIT < 128 * 1024);
  assert.ok(calls.length > 1, 'byte budget forces multiple requests');
  let totalItems = 0;
  for (const call of calls) {
    assert.ok(call.bytes <= STREMIO_ENRICH_BODY_LIMIT, `body ${call.bytes} stays under limit`);
    assert.ok(call.bytes < 128 * 1024, 'body stays under the server 128 KB JSON cap');
    assert.ok(call.count >= 1 && call.count <= STREMIO_ENRICH_BATCH_SIZE);
    totalItems += call.count;
  }
  assert.equal(totalItems, count);
  assert.ok(calls.some((call) => call.count < STREMIO_ENRICH_BATCH_SIZE), 'large items split below 20');
});

test('enrichStremioSources keeps prepared batches when one batch fails', async () => {
  const sources = Array.from({ length: STREMIO_ENRICH_BATCH_SIZE * 4 }, (_, i) => ({
    id: `src-${i}`,
    url: `https://cdn.example/movie-${i}.mp4`,
    kind: 'mp4',
    needsResolve: false,
  }));
  const calls = [];
  const out = await enrichStremioSources(sources, {
    fetchImpl: async (_url, init) => {
      const index = calls.length;
      calls.push(index);
      if (index === 0) {
        return new Response('{"error":"down"}', { status: 503, headers: { 'Content-Type': 'application/json' } });
      }
      const items = JSON.parse(init.body).items;
      return jsonResponse({
        results: items.map((item, i) => ({
          ok: true,
          url: `/api/proxy?t=token${index}-${i}.sig`,
          kind: 'mp4',
          directUrl: item.url,
        })),
      });
    },
  });
  assert.equal(out.ok, true);
  assert.equal(out.sources.length, sources.length - STREMIO_ENRICH_BATCH_SIZE);
  assert.equal(out.dropped, STREMIO_ENRICH_BATCH_SIZE);
  assert.match(out.partialError || '', /HTTP 503/);
  assert.equal(calls.length, 4, 'later batches still run after one batch fails');
  assert.deepEqual(
    out.sources.map((s) => s.id),
    sources.slice(STREMIO_ENRICH_BATCH_SIZE).map((s) => s.id),
  );
});

test('enrichStremioSources aborts siblings when the caller signal cancels enrichment', async () => {
  const sources = Array.from({ length: STREMIO_ENRICH_BATCH_SIZE * 4 }, (_, i) => ({
    id: `src-${i}`,
    url: `https://cdn.example/movie-${i}.mp4`,
    kind: 'mp4',
    needsResolve: false,
  }));
  const controller = new AbortController();
  const calls = [];
  const siblingAborted = [];
  const out = await enrichStremioSources(sources, {
    signal: controller.signal,
    fetchImpl: async (_url, init) => {
      const index = calls.length;
      calls.push(index);
      if (index === 0) {
        queueMicrotask(() => controller.abort());
      }
      await new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          'abort',
          () => {
            siblingAborted.push(init.signal.reason);
            reject(init.signal.reason);
          },
          { once: true },
        );
      });
      return jsonResponse({ results: [] });
    },
  });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'aborted');
  assert.equal(out.dropped, sources.length);
  assert.equal(calls.length, STREMIO_ENRICH_CONCURRENCY, 'no further batches are started after a caller abort');
  assert.ok(siblingAborted.length >= 1, 'in-flight sibling batches are aborted');
});

test('enrichStremioSources reports HTTP, JSON, shape, network, timeout and cancel failures', async () => {
  const sources = [
    { id: 'a', url: 'https://cdn.example/movie.mp4', kind: 'mp4' },
    { id: 'b', url: 'https://cdn.example/other.mp4', kind: 'mp4' },
  ];

  const http = await enrichStremioSources(sources, {
    fetchImpl: async () => new Response('{"error":"down"}', { status: 503, headers: { 'Content-Type': 'application/json' } }),
  });
  assert.equal(http.ok, false);
  assert.deepEqual(http.sources, []);
  assert.equal(http.dropped, 2);
  assert.equal(http.code, 'http');
  assert.equal(http.aborted, false);
  assert.match(http.error, /HTTP 503/);

  const badJson = await enrichStremioSources(sources, {
    fetchImpl: async () => new Response('not json', { status: 200 }),
  });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.code, 'bad_json');

  const badShape = await enrichStremioSources(sources, {
    fetchImpl: async () => jsonResponse({ results: [{ ok: true, url: '/api/proxy?t=one', kind: 'mp4' }] }),
  });
  assert.equal(badShape.ok, false);
  assert.equal(badShape.code, 'bad_response');

  const network = await enrichStremioSources(sources, {
    fetchImpl: async () => {
      throw new TypeError('Failed to fetch');
    },
  });
  assert.equal(network.ok, false);
  assert.equal(network.code, 'network');
  assert.equal(network.aborted, false);

  const timeoutController = new AbortController();
  const timedOut = await enrichStremioSources(sources, {
    signal: timeoutController.signal,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        queueMicrotask(() => timeoutController.abort('stremio-timeout'));
      }),
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.code, 'timeout');
  assert.equal(timedOut.aborted, false);

  const cancelController = new AbortController();
  cancelController.abort();
  const cancelled = await enrichStremioSources(sources, {
    signal: cancelController.signal,
    fetchImpl: async () => assert.fail('already aborted'),
  });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.code, 'aborted');
  assert.equal(cancelled.aborted, true);
  assert.equal(cancelled.dropped, 2);
});

test('catalogMeta normalizes ids, years, posters and ratings for cards', () => {
  assert.deepEqual(
    catalogMeta(
      {
        id: 'tt1234567',
        type: 'movie',
        name: '  Example   Film  ',
        releaseInfo: '2010-2011',
        poster: 'https://cdn.example/poster.jpg',
        imdbRating: '7.8',
      },
      'movie',
    ),
    {
      key: 'movie:tt1234567',
      id: 'tt1234567',
      type: 'movie',
      title: 'Example Film',
      name: 'Example Film',
      year: 2010,
      poster: 'https://cdn.example/poster.jpg',
      rating: 7.8,
      imdbId: 'tt1234567',
      tmdbId: null,
    },
  );

  const tmdb = catalogMeta({ id: 'tmdb:550', name: 'TMDB Film', poster: 'http://insecure.example/p.jpg' }, 'series');
  assert.equal(tmdb.type, 'series');
  assert.equal(tmdb.tmdbId, 550);
  assert.equal(tmdb.imdbId, '');
  assert.equal(tmdb.poster, '/api/art/poster/TMDB%20Film.svg');

  // A generic id is kept so the click can surface the unmatched-id message.
  const generic = catalogMeta({ id: 'abc', name: 'No Ids' }, 'movie');
  assert.equal(generic.key, 'movie:abc');
  assert.equal(generic.id, 'abc');
  assert.equal(generic.imdbId, '');
  assert.equal(generic.tmdbId, null);
  assert.equal(catalogMeta({ id: 'tt1234567' }, 'movie'), null);
  assert.equal(catalogMeta({ name: 'No Id' }, 'movie'), null);
  assert.equal(catalogMeta(null, 'movie'), null);

  // Anime catalog items carry their media type plus AIO's private `_tmdbId`/`_imdbId` aliases.
  const anime = catalogMeta(
    {
      id: 'mal:39486',
      type: 'movie',
      name: 'Gintama: The Very Final',
      imdb_id: 'tt10766468',
      _tmdbId: '732203',
    },
    'anime',
  );
  assert.equal(anime.type, 'movie');
  assert.equal(anime.imdbId, 'tt10766468');
  assert.equal(anime.tmdbId, 732203);
  assert.equal(anime.genericId, undefined);
  const privateIds = catalogMeta(
    { id: 'mal:61952', type: 'movie', name: 'The Legend of Hei 2', _imdbId: 'tt1234567', _tmdbId: '55' },
    'anime',
  );
  assert.equal(privateIds.imdbId, 'tt1234567');
  assert.equal(privateIds.tmdbId, 55);
  const animeSeries = catalogMeta({ id: 'mal:999', type: 'anime.series', name: 'Anime Show' }, 'anime');
  assert.equal(animeSeries.type, 'series');
  const animeFallback = catalogMeta({ id: 'kitsu:7', name: 'Kitsu Show' }, 'anime.series');
  assert.equal(animeFallback.type, 'series');
  assert.equal(animeFallback.genericId, 'kitsu:7');
});

test('fetchCatalogPage requests anime catalogs and keeps per-item movie/series types', async () => {
  const addon = streamAddon();
  const calls = [];
  const res = await fetchCatalogPage(
    addon,
    { type: 'anime', id: 'mal.top_movies', name: 'MAL Top Movies' },
    {
      fetchImpl: async (url) => {
        calls.push(url);
        return jsonResponse({
          metas: [
            { id: 'mal:39486', type: 'movie', name: 'Gintama', imdb_id: 'tt10766468', _tmdbId: '732203' },
            { id: 'mal:52991', type: 'series', name: 'Frieren' },
          ],
        });
      },
    },
  );
  assert.equal(calls[0], 'https://addon.example/catalog/anime/mal.top_movies.json');
  assert.equal(res.ok, true);
  assert.deepEqual(
    res.items.map((i) => [i.id, i.type, i.imdbId, i.tmdbId]),
    [
      ['mal:39486', 'movie', 'tt10766468', 732203],
      ['mal:52991', 'series', '', null],
    ],
  );

  const fallbackCalls = [];
  const fallback = await fetchCatalogPage(
    addon,
    { type: 'anime.series', id: 'top' },
    {
      fetchImpl: async (url) => {
        fallbackCalls.push(url);
        return jsonResponse({ metas: [{ id: 'mal:7', name: 'No Type' }] });
      },
    },
  );
  assert.equal(fallbackCalls[0], 'https://addon.example/catalog/anime.series/top.json');
  assert.equal(fallback.items[0].type, 'series');
});

test('fetchCatalogPage fetches one page, converts up to 20 unique metas and reports failures', async () => {
  const addon = streamAddon();
  const calls = [];
  const metas = Array.from({ length: STREMIO_MAX_CATALOG_ITEMS + 5 }, (_, i) => ({
    id: i === 1 ? 'tt1000001' : i === 2 ? 'tt1000001' : `tt${1000000 + i}`,
    type: 'movie',
    name: `Film ${i}`,
    releaseInfo: '2020',
  }));
  const res = await fetchCatalogPage(
    addon,
    { type: 'movie', id: 'top movies' },
    {
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return jsonResponse({ metas });
      },
    },
  );
  assert.equal(calls[0].url, 'https://addon.example/catalog/movie/top%20movies.json');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(res.ok, true);
  assert.equal(res.items.length, STREMIO_MAX_CATALOG_ITEMS);
  assert.equal(new Set(res.items.map((i) => i.key)).size, res.items.length);
  assert.equal(res.items[0].title, 'Film 0');

  const failure = await fetchCatalogPage(
    addon,
    { type: 'movie', id: 'top' },
    {
      fetchImpl: async () => jsonResponse({}, { status: 404 }),
    },
  );
  assert.equal(failure.ok, false);
  assert.equal(failure.code, 'http');

  const missing = await fetchCatalogPage(addon, null);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'bad_catalog');
});

test('anySignal follows abort reason from any input signal', () => {
  const a = new AbortController();
  const b = new AbortController();
  const combined = anySignal([a.signal, b.signal]);
  assert.equal(combined.aborted, false);
  b.abort('stremio-timeout');
  assert.equal(combined.aborted, true);
  assert.equal(combined.reason, 'stremio-timeout');

  const already = new AbortController();
  already.abort('stremio-removed');
  assert.equal(anySignal([already.signal]).reason, 'stremio-removed');
  assert.equal(anySignal([]), undefined);
});

test('cleanText strips zero-width and control characters and trims length', () => {
  assert.equal(cleanText('  A\u200B\u0007  B  '), 'A B');
  assert.equal(cleanText('abcdef', 3), 'abc');
  assert.equal(cleanText(null), '');
});

test('watch view delegates the Stremio source deadline to its per-addon abort timer', () => {
  const views = fs.readFileSync(new URL('../public/js/views.js', import.meta.url), 'utf8');
  const start = views.indexOf('function startStremioAddon(plan, addon');
  assert.ok(start >= 0, 'startStremioAddon exists');
  const block = views.slice(start, views.indexOf('function syncStremioPlan()', start));
  assert.match(block, /normalizeStremioTimeout\(prefs\.stremioTimeoutSec\)/);
  assert.match(block, /fetchStreamsFromAddon\(addon,\s*\{[\s\S]*?timeoutMs:\s*0[\s\S]*?\}\)/);
  assert.match(block, /controller\.signal\.reason === 'stremio-timeout'/);
});

/* ------------------------------------------------------------------ */
/* Manifest refresh/replace, catalog extras, meta, subtitles           */
/* ------------------------------------------------------------------ */

test('refreshStoredAddon preserves enabled and reports provider-id changes; favorites migrate', () => {
  const existing = { ...streamAddon(), enabled: true };
  const fresh = streamAddon({ name: 'Renamed' });
  const same = refreshStoredAddon(existing, fresh);
  assert.equal(same.addon.enabled, true);
  assert.equal(same.addon.name, 'Renamed');
  assert.equal(same.providerChanged, false);
  assert.deepEqual(migrateStremioFavorite(['demo'], same.oldProviderId, same.newProviderId), ['demo']);

  const moved = refreshStoredAddon(existing, streamAddon({}, 'https://other.example/manifest.json'));
  assert.equal(moved.providerChanged, true);
  assert.equal(moved.addon.enabled, true);
  assert.deepEqual(
    migrateStremioFavorite([moved.oldProviderId, 'demo', moved.newProviderId], moved.oldProviderId, moved.newProviderId),
    [moved.newProviderId, 'demo'],
  );
});

test('catalog extras: genre/search/skip URL building and unsupported-required detection', () => {
  assert.equal(
    catalogUrlWithExtras('https://a.example/cfg', 'movie', 'top', { genre: 'Sci Fi' }),
    'https://a.example/cfg/catalog/movie/top/genre=Sci%20Fi.json',
  );
  assert.equal(
    catalogUrlWithExtras('https://a.example', 'series', 'year', { genre: '2024', skip: 50 }),
    'https://a.example/catalog/series/year/genre=2024&skip=50.json',
  );
  assert.equal(
    catalogUrlWithExtras('https://a.example', 'movie', 'top', { search: '  a  b ' }),
    'https://a.example/catalog/movie/top/search=a%20b.json',
  );
  assert.equal(catalogUrlWithExtras('https://a.example', 'movie', 'top', {}), catalogUrl('https://a.example', 'movie', 'top'));
  assert.equal(catalogUrlWithExtras('https://a.example', 'movie', 'top', { skip: -5 }), catalogUrl('https://a.example', 'movie', 'top'));

  const cinemetaLike = normalizeManifest(
    {
      id: 'org.cine',
      name: 'Cine',
      types: ['movie', 'series'],
      resources: ['catalog'],
      catalogs: [
        {
          type: 'movie',
          id: 'top',
          name: 'Popular',
          extra: [
            { name: 'genre', options: ['Drama', 'Comedy'] },
            { name: 'search' },
            { name: 'skip' },
          ],
        },
        {
          type: 'movie',
          id: 'year',
          name: 'New',
          extra: [{ name: 'genre', options: ['2024', '2025'], isRequired: true }, { name: 'skip' }],
        },
        { type: 'series', id: 'last-videos', name: 'Last', extraRequired: ['lastVideosIds'] },
      ],
    },
    'https://cine.example/manifest.json',
  );
  const rows = selectStremioCatalogs([{ ...cinemetaLike, enabled: true }]);
  assert.deepEqual(rows.map((r) => r.catalog.id), ['top', 'year'], 'genre-required rows render; unsupported-required rows are skipped');
  assert.deepEqual(catalogGenreOptions(rows[0].catalog), ['Drama', 'Comedy']);
  assert.equal(rows[1].catalog.requiresGenre, true);
  assert.equal(rows[1].catalog.genreOptions[0], '2024');
});

test('catalogGenreChoices prefers declared All, else default/first genre, else no menu', () => {
  assert.equal(CATALOG_ALL_GENRE, 'All');

  const optionalFirst = catalogGenreChoices({ requiresGenre: false, genreOptions: ['Action', 'Drama'] });
  assert.deepEqual(
    optionalFirst,
    {
      options: [
        { value: 'Action', label: 'Action' },
        { value: 'Drama', label: 'Drama' },
      ],
      defaultValue: 'Action',
    },
    'optional catalogs without a declared default select their first genre',
  );

  const optionalDefault = catalogGenreChoices({
    requiresGenre: false,
    genreOptions: ['Action', 'Drama'],
    genreDefault: 'Drama',
  });
  assert.deepEqual(
    optionalDefault,
    {
      options: [
        { value: 'Action', label: 'Action' },
        { value: 'Drama', label: 'Drama' },
      ],
      defaultValue: 'Drama',
    },
    'optional catalogs select their default genre over the first option',
  );

  const requiredFirst = catalogGenreChoices({ requiresGenre: true, genreOptions: ['Drama', 'Action'] });
  assert.deepEqual(requiredFirst, {
    options: [
      { value: 'Drama', label: 'Drama' },
      { value: 'Action', label: 'Action' },
    ],
    defaultValue: 'Drama',
  });

  const defaultViaExtras = catalogGenreChoices({
    requiresGenre: true,
    genreOptions: ['Comedy', 'Drama'],
    extras: [{ name: 'genre', options: ['Comedy', 'Drama'], required: true, default: 'drama' }],
  });
  assert.equal(defaultViaExtras.defaultValue, 'Drama', 'default canonicalizes case to the declared option');

  const invalidDefault = catalogGenreChoices({
    requiresGenre: true,
    genreOptions: ['Action', 'Drama'],
    genreDefault: 'Comedy',
  });
  assert.equal(invalidDefault.defaultValue, 'Action', 'invalid default falls back to the first genre');

  const declaredAll = catalogGenreChoices({
    requiresGenre: false,
    genreOptions: ['Comedy', 'all', 'Drama'],
    genreDefault: 'Drama',
  });
  assert.deepEqual(
    declaredAll,
    {
      options: [
        { value: 'all', label: 'All' },
        { value: 'Comedy', label: 'Comedy' },
        { value: 'Drama', label: 'Drama' },
      ],
      defaultValue: 'all',
    },
    'a declared All is listed first and selected over the default genre',
  );

  const requiredAll = catalogGenreChoices({ requiresGenre: true, genreOptions: ['All', 'Comedy'] });
  assert.deepEqual(requiredAll, {
    options: [
      { value: 'All', label: 'All' },
      { value: 'Comedy', label: 'Comedy' },
    ],
    defaultValue: 'All',
  });

  const legacyOnly = catalogGenreChoices({ requiresGenre: true, genreOptions: [] });
  assert.deepEqual(
    legacyOnly,
    { options: [], defaultValue: 'All' },
    'required catalogs with no declared genres keep a hidden genre=All fallback and no menu',
  );

  const optionalEmpty = catalogGenreChoices({ requiresGenre: false, genreOptions: [] });
  assert.deepEqual(optionalEmpty, { options: [], defaultValue: '' });

  const noneOnly = catalogGenreChoices({ requiresGenre: false, genreOptions: ['None'] });
  assert.deepEqual(noneOnly, { options: [], defaultValue: '' });
  assert.deepEqual(catalogGenreOptions({ genreOptions: ['None', 'Action'] }), ['Action']);
});

test('fetchCatalogPage sends extras, refuses bare genre-required fetches, and pages with skip', async () => {
  const addon = streamAddon();
  addon.catalogs = [
    {
      type: 'movie',
      id: 'year',
      name: 'Year',
      requiredExtra: true,
      extras: [{ name: 'genre', options: ['2024'], required: true }],
      unsupportedRequired: false,
      requiresGenre: true,
      genreOptions: ['2024'],
    },
  ];
  const bare = await fetchCatalogPage(addon, addon.catalogs[0], { fetchImpl: async () => assert.fail('must not fetch bare') });
  assert.equal(bare.ok, false);
  assert.equal(bare.code, 'needs_genre');

  const calls = [];
  const page = await fetchCatalogPage(addon, addon.catalogs[0], {
    extras: { genre: '2024', skip: 20 },
    fetchImpl: async (url) => {
      calls.push(url);
      return jsonResponse({ metas: [{ id: 'tt1', type: 'movie', name: `M${calls.length}` }], hasMore: true });
    },
  });
  assert.match(calls[0], /\/catalog\/movie\/year\/genre=2024&skip=20\.json$/);
  assert.equal(page.ok, true);
  assert.equal(page.hasMore, true);
  assert.equal(page.nextSkip, 21);

  const unsupported = await fetchCatalogPage(
    addon,
    { type: 'movie', id: 'last-videos', unsupportedRequired: true },
    { fetchImpl: async () => assert.fail('must not fetch') },
  );
  assert.equal(unsupported.code, 'unsupported_catalog');
});

test('fetchAddonMeta extracts IMDb/TMDB candidates from generic ids', async () => {
  assert.equal(isGenericStremioId('mal:21'), true);
  assert.equal(isGenericStremioId('kitsu:123'), true);
  assert.equal(isGenericStremioId('tvdb:789'), true);
  assert.equal(isGenericStremioId('tt0111161'), false);
  assert.equal(isGenericStremioId('tmdb:278'), false);
  assert.equal(isGenericStremioId('plain'), false);
  assert.equal(metaUrl('https://a.example/cfg', 'series', 'tvdb:789'), 'https://a.example/cfg/meta/series/tvdb:789.json');

  const addon = streamAddon();
  const calls = [];
  const res = await fetchAddonMeta(addon, 'series', 'mal:21', {
    fetchImpl: async (url) => {
      calls.push(url);
      return jsonResponse({ meta: { id: 'mal:21', type: 'series', name: 'Show', imdb_id: 'tt0903740', moviedb_id: '1396' } });
    },
  });
  assert.match(calls[0], /\/meta\/series\/mal:21\.json$/);
  assert.equal(res.ok, true);
  assert.equal(res.item.imdbId, 'tt0903740');
  assert.equal(res.item.tmdbId, 1396);

  const withGeneric = catalogMeta({ id: 'mal:21', type: 'series', name: 'Show' }, 'series');
  assert.equal(withGeneric.genericId, 'mal:21');
  assert.equal(withGeneric.imdbId, '');
  assert.equal(withGeneric.tmdbId, null);
});

test('source subtitles are sanitized (VTT/SRT) and signed during enrichment', async () => {
  const addon = streamAddon();
  const src = sourceFromStream(
    {
      url: 'https://cdn.example/movie.mp4',
      name: 'MP4',
      subtitles: [
        { url: 'https://subs.example/en.vtt', lang: 'en', label: 'English' },
        { url: 'https://subs.example/fr.srt', lang: 'fr' },
        { url: 'https://subs.example/es.vtt', lang: 'es' },
        { url: 'javascript:alert(1)', lang: 'de' },
        { url: 'https://subs.example/en.vtt', lang: 'en' },
      ],
    },
    addon,
  );
  assert.deepEqual(src.subtitles.map((s) => s.lang), ['en', 'fr', 'es'], 'SRT kept (proxy converts to VTT); dangerous URLs dropped; duplicates deduped');
  assert.deepEqual(src.subtitleLanguages, ['en', 'fr', 'es']);
  assert.equal(sanitizeStreamSubtitles('nope').length, 0);

  const calls = [];
  const out = await enrichStremioSources([src], {
    fetchImpl: async (_url, init) => {
      const items = JSON.parse(init.body).items;
      calls.push(items);
      return jsonResponse({
        results: items.map((_item, i) => ({
          ok: true,
          url: `/api/proxy?t=tok${i}.sig`,
          kind: 'mp4',
          subtitles: [
            { url: `/api/proxy?t=sub${i}a.sig`, format: 'vtt' },
            { url: 'https://evil.example/x.vtt', format: 'vtt' },
          ],
        })),
      });
    },
  });
  assert.equal(out.ok, true);
  assert.equal(calls[0][0].subtitles.length, 3, 'only sanitized subtitles are posted for signing');
  assert.equal(out.sources[0].subtitles.length, 1, 'only strictly signed subtitle URLs survive (index-aligned)');
  assert.match(out.sources[0].subtitles[0].url, /^\/api\/proxy\?t=/);
  assert.deepEqual(out.sources[0].subtitleLanguages, ['en']);

  // A server response with no signed subtitles drops the sidecars rather than leaking raw URLs.
  const unsigned = await enrichStremioSources([src], {
    fetchImpl: async (_url, init) => {
      const items = JSON.parse(init.body).items;
      return jsonResponse({ results: items.map((_i, i) => ({ ok: true, url: `/api/proxy?t=tok${i}.sig`, kind: 'mp4' })) });
    },
  });
  assert.equal(unsigned.sources[0].subtitles, undefined);
});

test('settings places Stremio addons above favorites with icon controls and auto-enables new addons while Stremio is on', () => {
  const settings = fs.readFileSync(new URL('../public/js/settings.js', import.meta.url), 'utf8');
  assert.match(settings, /settings-addon-refresh/);
  assert.match(settings, /settings-addon-replace/);
  assert.match(settings, /settings-addon-configure/);
  assert.match(settings, /class: `icon-btn settings-addon-action settings-addon-configure \$\{configRequired \? 'is-required' : ''\}`\.trim\(\)/);
  assert.match(settings, /h\('span', \{ class: 'settings-addon-actions' \}, configureLink, refreshBtn, replaceBtn\)/);
  assert.match(settings, /icon\('refresh', 15\)/);
  assert.match(settings, /icon\('edit', 15\)/);
  assert.match(settings, /icon\('gear', 15\)/);
  assert.match(settings, /aria-label': `Edit manifest URL for/);
  assert.match(settings, /aria-label': `Refresh manifest for/);
  assert.match(settings, /aria-label': `\$\{configRequired \? 'Configure \(required\)' : 'Configure'\} \$\{addon\.name\}`/);
  assert.doesNotMatch(settings, /'Edit URL…'/);
  assert.doesNotMatch(settings, /'Working…'/);
  assert.match(settings, /const autoEnable = stremioMasterInput\.checked === true;/);
  assert.match(settings, /addons\.push\(\{ \.\.\.manifest, enabled: autoEnable \}\);/);
  assert.match(settings, /enabled automatically/);
  assert.match(settings, /refreshStoredAddon/);
  assert.match(settings, /migrateStremioFavorite/);
  assert.match(settings, /fetchManifest\(url/);
  const body = settings.slice(settings.indexOf('const body = h('));
  const gridAt = body.indexOf("class: 'form-grid'");
  const stremioAt = body.indexOf('stremioSection,');
  const favoriteAt = body.indexOf("'Favorite providers'");
  assert.ok(gridAt >= 0 && stremioAt > gridAt, 'Stremio section must follow the preference grid');
  assert.ok(favoriteAt > stremioAt, 'Stremio section must appear before Favorite providers');
});

test('blank filler addon names fall back to the manifest host in row titles', () => {
  const cleaned = cleanStoredAddons([
    {
      id: 'aio.metadata',
      name: 'ㅤ',
      url: 'https://aiometadata.elfhosted.com/stremio/abc/manifest.json',
      types: ['movie'],
      resources: ['catalog'],
      catalogs: [
        {
          type: 'movie',
          id: 'tmdb.top',
          name: 'TMDB Popular',
          extra: [{ name: 'genre', options: ['Action'] }],
        },
      ],
    },
  ]);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].name, 'aiometadata.elfhosted.com');
  const rows = selectStremioCatalogs([{ ...cleaned[0], enabled: true }]);
  assert.equal(rows.length, 1);
  assert.match(rows[0].title, /^aiometadata\.elfhosted\.com · TMDB Popular/);
});
