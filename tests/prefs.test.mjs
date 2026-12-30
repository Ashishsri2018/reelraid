import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PREFS,
  LANGUAGE_OPTIONS,
  PREFS_KEY,
  languageLabel,
  normalizePrefs,
  preferenceNotes,
  readPrefs,
  savePrefs,
  scoreSource,
  sortSources,
  subtitleLanguageGroups,
  subtitleLanguageSummary,
  formatSubtitleLanguageGroups,
  toggleFavoriteProvider,
  writePrefs,
} from '../public/js/prefs.js';

class MemoryStorage {
  constructor() {
    this.map = new Map();
  }
  getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }
  setItem(key, value) {
    this.map.set(key, String(value));
  }
  removeItem(key) {
    this.map.delete(key);
  }
}

const sampleSources = [
  { id: 'a', providerId: 'alpha', providerName: 'Alpha', language: 'en', quality: '1080p', subtitleLanguages: ['en'] },
  { id: 'b', providerId: 'beta', providerName: 'Beta', language: 'es', quality: '720p', subtitleLanguages: ['es'] },
  { id: 'c', providerId: 'gamma', providerName: 'Gamma', language: 'en', quality: '720p', subtitleLanguages: ['fr'] },
  { id: 'd', providerId: 'delta', providerName: 'Delta', language: 'fr', quality: '1080p', subtitleLanguages: [] },
];

test('defaults and normalization keep valid fields and repair invalid ones per field', () => {
  assert.equal(PREFS_KEY, 'rr_prefs_v1');
  assert.deepEqual(DEFAULT_PREFS, {
    streamLanguage: 'any',
    subtitleLanguage: 'any',
    preferredResolution: 'auto',
    favoriteProviders: [],
    autoSwitchOnFail: true,
    pauseWhenHidden: true,
    stremioEnabled: false,
    stremioAddons: [],
    stremioTimeoutSec: 60,
  });
  assert.ok(Object.isFrozen(DEFAULT_PREFS));

  const cleaned = normalizePrefs({
    streamLanguage: ' EN ',
    subtitleLanguage: 'OFF',
    preferredResolution: '720P',
    favoriteProviders: ['VidFast', 'vidfast', 'bad id!', '', null, 'vidnest'],
    autoSwitchOnFail: false,
  });
  assert.deepEqual(cleaned, {
    streamLanguage: 'en',
    subtitleLanguage: 'off',
    preferredResolution: '720p',
    favoriteProviders: ['vidfast', 'vidnest'],
    autoSwitchOnFail: false,
    pauseWhenHidden: true,
    stremioEnabled: false,
    stremioAddons: [],
    stremioTimeoutSec: 60,
  });

  // Garbage in every field falls back to each field's own default.
  assert.deepEqual(normalizePrefs('nope'), DEFAULT_PREFS);
  assert.deepEqual(normalizePrefs({ streamLanguage: 'english!', subtitleLanguage: '??', preferredResolution: '4k' }), DEFAULT_PREFS);
  assert.deepEqual(normalizePrefs({ favoriteProviders: 'vidfast', autoSwitchOnFail: 'yes' }), DEFAULT_PREFS);
  assert.equal(normalizePrefs({ preferredResolution: '1080p' }).preferredResolution, '1080p');
  assert.equal(normalizePrefs({ streamLanguage: 'pt-br' }).streamLanguage, 'pt-br');
  assert.equal(normalizePrefs({ subtitleLanguage: 'zh' }).subtitleLanguage, 'zh');
  assert.equal(normalizePrefs({ autoSwitchOnFail: false }).autoSwitchOnFail, false);
});

test('Stremio prefs keep only usable addons and clamp the source timeout', () => {
  const rawAddon = {
    url: 'https://addon.example/config/manifest.json',
    base: 'https://addon.example/config',
    id: 'com.example.addon',
    name: 'Example Addon',
    version: '1.2.3',
    description: 'line one\n\n\n\nline two',
    logo: 'https://addon.example/logo.png',
    types: ['movie', 'series', 'bogus'],
    resources: ['catalog', 'stream'],
    stream: { types: ['movie', 'series'], idPrefixes: ['tt', 'tmdb:'] },
    catalogs: [
      { type: 'movie', id: 'top', name: 'Top Movies', requiredExtra: false },
      { type: 'series', id: 'trending', name: 'Trending', requiredExtra: true },
      { type: 'tv', id: 'bad', name: 'Bad' },
    ],
  };
  const cleaned = normalizePrefs({
    stremioAddons: [rawAddon, { url: 'http://insecure.example/manifest.json', id: 'x', name: 'X' }, rawAddon, 'junk'],
    stremioTimeoutSec: 999,
  });
  assert.equal(cleaned.stremioTimeoutSec, 180);
  assert.equal(cleaned.stremioAddons.length, 1);
  assert.equal(cleaned.stremioAddons[0].url, 'https://addon.example/config/manifest.json');
  assert.equal(cleaned.stremioAddons[0].base, 'https://addon.example/config');
  assert.equal(cleaned.stremioAddons[0].stream.idPrefixes[0], 'tt');
  assert.deepEqual(cleaned.stremioAddons[0].catalogs.map((c) => c.id), ['top', 'trending']);
  assert.equal(cleaned.stremioAddons[0].catalogs[1].requiredExtra, true);
  assert.equal(cleaned.stremioAddons[0].enabled, false);
  assert.equal(cleaned.stremioEnabled, false);
  assert.equal(normalizePrefs({ stremioEnabled: true }).stremioEnabled, true);
  assert.equal(normalizePrefs({ stremioEnabled: 'yes' }).stremioEnabled, false);
  assert.equal(normalizePrefs({ stremioAddons: [{ ...rawAddon, enabled: true }] }).stremioAddons[0].enabled, true);
  assert.equal(normalizePrefs({ stremioAddons: [{ ...rawAddon, enabled: 'true' }] }).stremioAddons[0].enabled, false);
  assert.equal(normalizePrefs({ stremioTimeoutSec: -5 }).stremioTimeoutSec, 5);
  assert.equal(normalizePrefs({ stremioTimeoutSec: 'abc' }).stremioTimeoutSec, 60);
  assert.equal(normalizePrefs({ stremioTimeoutSec: 72.6 }).stremioTimeoutSec, 73);
});

test('storage round-trips normalized prefs and survives missing, corrupt or partial data', () => {
  const storage = new MemoryStorage();
  assert.deepEqual(readPrefs(storage), DEFAULT_PREFS);

  storage.setItem(PREFS_KEY, '{not valid json');
  assert.deepEqual(readPrefs(storage), DEFAULT_PREFS);

  // Valid fields survive even when a sibling field is broken.
  storage.setItem(
    PREFS_KEY,
    JSON.stringify({ streamLanguage: 'fr', preferredResolution: 'nope', favoriteProviders: 'x', autoSwitchOnFail: false }),
  );
  assert.deepEqual(readPrefs(storage), {
    streamLanguage: 'fr',
    subtitleLanguage: 'any',
    preferredResolution: 'auto',
    favoriteProviders: [],
    autoSwitchOnFail: false,
    pauseWhenHidden: true,
    stremioEnabled: false,
    stremioAddons: [],
    stremioTimeoutSec: 60,
  });
  // pauseWhenHidden is opt-out: only an explicit boolean false disables it.
  assert.equal(normalizePrefs({ pauseWhenHidden: false }).pauseWhenHidden, false);
  assert.equal(normalizePrefs({ pauseWhenHidden: 'yes' }).pauseWhenHidden, true);
  assert.equal(normalizePrefs({}).pauseWhenHidden, true);

  const written = writePrefs({ streamLanguage: 'ES', favoriteProviders: ['vidfast', 'vidfast', 'nope id'] }, storage);
  assert.equal(written.streamLanguage, 'es');
  assert.deepEqual(written.favoriteProviders, ['vidfast']);
  assert.deepEqual(readPrefs(storage), written);
  assert.deepEqual(JSON.parse(storage.getItem(PREFS_KEY)), written);
});

test('failed storage writes stay in memory for this visit without clobbering stored data', () => {
  const stored = new MemoryStorage();
  stored.setItem(PREFS_KEY, JSON.stringify({ streamLanguage: 'fr', autoSwitchOnFail: true }));
  const flaky = {
    fail: true,
    getItem: (key) => stored.getItem(key),
    setItem(key, value) {
      if (this.fail) throw new Error('quota exceeded');
      stored.setItem(key, value);
    },
    removeItem: (key) => stored.removeItem(key),
  };

  const failed = writePrefs({ streamLanguage: 'de', autoSwitchOnFail: false }, flaky);
  assert.equal(failed._persisted, false);
  assert.equal(readPrefs(flaky).streamLanguage, 'de');
  assert.equal(readPrefs(flaky).autoSwitchOnFail, false);
  // The stale persisted copy is untouched and visible to other storage handles.
  assert.equal(JSON.parse(stored.getItem(PREFS_KEY)).streamLanguage, 'fr');
  assert.equal(readPrefs(stored).autoSwitchOnFail, true);

  // A later successful write clears the in-memory overlay for that storage.
  flaky.fail = false;
  const saved = writePrefs({ streamLanguage: 'es' }, flaky);
  assert.equal(saved._persisted, true);
  assert.equal(readPrefs(flaky).streamLanguage, 'es');
  assert.equal(JSON.parse(stored.getItem(PREFS_KEY)).streamLanguage, 'es');

  // No storage at all keeps the latest prefs in a shared fallback slot.
  const missing = writePrefs({ streamLanguage: 'it', autoSwitchOnFail: false }, null);
  assert.equal(missing._persisted, false);
  assert.equal(readPrefs(null).streamLanguage, 'it');
  assert.equal(readPrefs(null).autoSwitchOnFail, false);
  writePrefs(DEFAULT_PREFS, null);
});

test('favorites toggle cleanly without mutating the input array', () => {
  const prefs = { favoriteProviders: ['vidfast'] };
  const added = toggleFavoriteProvider('vidnest', prefs);
  assert.deepEqual(added, ['vidfast', 'vidnest']);
  assert.deepEqual(prefs.favoriteProviders, ['vidfast']);
  const removed = toggleFavoriteProvider('VIDFAST', { favoriteProviders: added });
  assert.deepEqual(removed, ['vidnest']);
  assert.deepEqual(toggleFavoriteProvider('  ', { favoriteProviders: added }), ['vidfast', 'vidnest']);
});

test('scoring and stable sorting: favorites first, then language, resolution, subtitles, original order', () => {
  assert.deepEqual(scoreSource(sampleSources[0], { favoriteProviders: ['ALPHA'], streamLanguage: 'en', preferredResolution: '1080p', subtitleLanguage: 'en' }), {
    favorite: 1,
    language: 1,
    resolution: 1,
    subtitle: 1,
  });
  assert.deepEqual(scoreSource(sampleSources[0], DEFAULT_PREFS), { favorite: 0, language: 0, resolution: 0, subtitle: 0 });
  // String-encoded subtitle arrays are tolerated.
  assert.equal(scoreSource({ providerId: 'x', subtitleLanguages: 'EN, fr' }, { subtitleLanguage: 'fr' }).subtitle, 1);

  const ids = (list) => list.map((s) => s.id);
  assert.deepEqual(ids(sortSources(sampleSources, DEFAULT_PREFS)), ['a', 'b', 'c', 'd']);
  assert.deepEqual(ids(sortSources(sampleSources, { favoriteProviders: ['gamma'] })), ['c', 'a', 'b', 'd']);
  assert.deepEqual(ids(sortSources(sampleSources, { streamLanguage: 'es' })), ['b', 'a', 'c', 'd']);
  assert.deepEqual(ids(sortSources(sampleSources, { preferredResolution: '720p' })), ['b', 'c', 'a', 'd']);
  assert.deepEqual(ids(sortSources(sampleSources, { subtitleLanguage: 'fr' })), ['c', 'a', 'b', 'd']);
  // Favorite wins over every other preference; remaining criteria still apply among the rest.
  assert.deepEqual(
    ids(sortSources(sampleSources, { favoriteProviders: ['delta'], streamLanguage: 'en', preferredResolution: '720p' })),
    ['d', 'c', 'a', 'b'],
  );
  assert.deepEqual(
    ids(sortSources(sampleSources, { streamLanguage: 'fr', preferredResolution: '1080p', subtitleLanguage: 'fr' })),
    ['d', 'a', 'c', 'b'],
  );

  // Never drops sources, never mutates the input, handles bad input.
  const before = sampleSources.map((s) => s.id);
  const sorted = sortSources(sampleSources, { streamLanguage: 'de', preferredResolution: '480p', subtitleLanguage: 'ja' });
  assert.equal(sorted.length, sampleSources.length);
  assert.deepEqual(ids(sampleSources), before);
  assert.deepEqual(ids(sorted), ['a', 'b', 'c', 'd']);
  assert.deepEqual(sortSources(null, DEFAULT_PREFS), []);
});

test('preferenceNotes explains fallbacks and stays quiet when satisfied', () => {
  const enOnly = [{ id: 'a', providerId: 'alpha', providerName: 'Alpha', language: 'en', quality: '1080p', subtitleLanguages: ['en'] }];

  const missing = preferenceNotes(enOnly, { streamLanguage: 'es', preferredResolution: '720p', subtitleLanguage: 'fr' });
  assert.equal(missing.length, 3);
  assert.match(missing[0], /No Spanish stream is offered/);
  assert.match(missing[1], /No 720p source is offered/);
  assert.match(missing[2], /No French subtitles are listed/);

  // When everything is offered, a mismatching active source gets one specific note.
  const sources = sampleSources;
  const prefs = { streamLanguage: 'es', preferredResolution: '1080p', subtitleLanguage: 'en' };
  assert.deepEqual(preferenceNotes(sources, prefs), []); // every preference is offered somewhere
  assert.equal(preferenceNotes(sources, { streamLanguage: 'en' }, sources[1])[0], 'Playing Beta (Spanish) — English is your preferred stream language.');
  assert.equal(preferenceNotes(sources, { preferredResolution: '1080p' }, sources[1])[0], 'Playing 720p — 1080p is your preferred resolution.');
  assert.deepEqual(preferenceNotes(sources, { subtitleLanguage: 'off' }), []);
  assert.deepEqual(preferenceNotes(sources, { subtitleLanguage: 'any' }), []);
  assert.deepEqual(preferenceNotes([], { streamLanguage: 'es', preferredResolution: '720p', subtitleLanguage: 'fr' }).length, 3);
});

test('language labels cover listed codes, any/off and unknown custom codes', () => {
  assert.equal(languageLabel('any'), 'Any language');
  assert.equal(languageLabel('off'), 'Off');
  assert.equal(languageLabel('EN'), 'English');
  assert.equal(languageLabel('pt-br'), 'Portuguese (Brazil)');
  assert.equal(languageLabel('xx'), 'XX');
  assert.equal(languageLabel(''), 'Any language');
  assert.ok(LANGUAGE_OPTIONS.some((l) => l.code === 'ja' && l.label === 'Japanese'));
});

test('subtitle language groups deduplicate tracks with counts in first-seen order', () => {
  const source = { subtitleLanguages: ['en', 'es', 'en', 'EN', 'fr', 'es', 'en'] };
  assert.deepEqual(subtitleLanguageGroups(source), [
    { code: 'en', label: 'English', count: 4 },
    { code: 'es', label: 'Spanish', count: 2 },
    { code: 'fr', label: 'French', count: 1 },
  ]);
  assert.equal(subtitleLanguageSummary(source), 'English(4), Spanish(2), French');
  assert.equal(formatSubtitleLanguageGroups(subtitleLanguageGroups(source)), 'English(4), Spanish(2), French');

  // Single tracks stay unsuffixed; string-encoded subtitle lists are tolerated.
  assert.equal(subtitleLanguageSummary({ subtitleLanguages: ['es'] }), 'Spanish');
  assert.equal(subtitleLanguageSummary({ subtitleLanguages: 'en, en es' }), 'English(2), Spanish');
  assert.equal(subtitleLanguageSummary({ subtitleLanguages: ['xx', 'xx'] }), 'XX(2)');
  assert.equal(subtitleLanguageSummary({ subtitleLanguages: [] }), '');
  assert.equal(subtitleLanguageSummary({}), '');
  assert.equal(subtitleLanguageSummary(null), '');
  assert.deepEqual(subtitleLanguageGroups(null), []);
  assert.equal(formatSubtitleLanguageGroups([{ code: 'en', count: 1 }, { label: 'Custom', count: 3 }]), 'English, Custom(3)');
  assert.equal(formatSubtitleLanguageGroups(null), '');
});

test('savePrefs persists a partial patch and announces the change on window', () => {
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevCustomEvent = Object.getOwnPropertyDescriptor(globalThis, 'CustomEvent');
  const storage = new MemoryStorage();
  const events = [];
  try {
    Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'CustomEvent', {
      value: class CustomEvent {
        constructor(type, init) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'window', {
      value: { dispatchEvent: (event) => (events.push(event), true) },
      configurable: true,
      writable: true,
    });

    writePrefs({ streamLanguage: 'de', favoriteProviders: ['vidfast'] });
    const saved = savePrefs({ autoSwitchOnFail: false, preferredResolution: '1080p' });
    assert.equal(saved.streamLanguage, 'de');
    assert.deepEqual(saved.favoriteProviders, ['vidfast']);
    assert.equal(saved.autoSwitchOnFail, false);
    assert.equal(saved.preferredResolution, '1080p');
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'rr:prefs-changed');
    assert.deepEqual(events[0].detail, saved);
    assert.deepEqual(readPrefs(), saved);
    // Non-object patches are ignored rather than crashing.
    assert.deepEqual(savePrefs(null), saved);
  } finally {
    for (const [key, desc] of [
      ['localStorage', prevStorage],
      ['window', prevWindow],
      ['CustomEvent', prevCustomEvent],
    ]) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  }
});
