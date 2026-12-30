/**
 * Viewer preferences, persisted in localStorage and shared across views.
 * Pure normalization/sorting helpers are exported for tests; browser-only bits are guarded.
 */

import {
  STREMIO_TIMEOUT_DEFAULT,
  cleanStoredAddons,
  normalizeStremioTimeout,
} from './stremio.js?v=20261230-10';

export const PREFS_KEY = 'rr_prefs_v1';

export const DEFAULT_PREFS = Object.freeze({
  streamLanguage: 'any',
  subtitleLanguage: 'any',
  preferredResolution: 'auto',
  favoriteProviders: Object.freeze([]),
  autoSwitchOnFail: true,
  pauseWhenHidden: true,
  stremioEnabled: false,
  stremioAddons: Object.freeze([]),
  stremioTimeoutSec: STREMIO_TIMEOUT_DEFAULT,
});

export const LANGUAGE_OPTIONS = Object.freeze([
  { code: 'en', label: 'English' },
  { code: 'es', label: 'Spanish' },
  { code: 'fr', label: 'French' },
  { code: 'de', label: 'German' },
  { code: 'it', label: 'Italian' },
  { code: 'pt', label: 'Portuguese' },
  { code: 'pt-br', label: 'Portuguese (Brazil)' },
  { code: 'hi', label: 'Hindi' },
  { code: 'ar', label: 'Arabic' },
  { code: 'ja', label: 'Japanese' },
  { code: 'ko', label: 'Korean' },
  { code: 'zh', label: 'Chinese' },
  { code: 'ru', label: 'Russian' },
  { code: 'tr', label: 'Turkish' },
  { code: 'id', label: 'Indonesian' },
  { code: 'nl', label: 'Dutch' },
  { code: 'pl', label: 'Polish' },
  { code: 'sv', label: 'Swedish' },
  { code: 'uk', label: 'Ukrainian' },
  { code: 'vi', label: 'Vietnamese' },
  { code: 'th', label: 'Thai' },
  { code: 'he', label: 'Hebrew' },
  { code: 'bn', label: 'Bengali' },
  { code: 'ta', label: 'Tamil' },
  { code: 'te', label: 'Telugu' },
  { code: 'ml', label: 'Malayalam' },
  { code: 'ur', label: 'Urdu' },
  { code: 'fa', label: 'Persian' },
  { code: 'el', label: 'Greek' },
  { code: 'cs', label: 'Czech' },
  { code: 'ro', label: 'Romanian' },
  { code: 'hu', label: 'Hungarian' },
  { code: 'da', label: 'Danish' },
  { code: 'fi', label: 'Finnish' },
  { code: 'no', label: 'Norwegian' },
  { code: 'ms', label: 'Malay' },
  { code: 'tl', label: 'Filipino' },
  { code: 'sw', label: 'Swahili' },
]);

export const RESOLUTION_OPTIONS = Object.freeze([
  { value: 'auto', label: 'Auto (server order)' },
  { value: '1080p', label: '1080p' },
  { value: '720p', label: '720p' },
  { value: '480p', label: '480p' },
  { value: '360p', label: '360p' },
]);

const LANGUAGE_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/;
const RESOLUTION_RE = /^(?:auto|\d{3,4}p)$/;
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function cleanCode(value) {
  const code = String(value ?? '').trim().toLowerCase();
  return LANGUAGE_RE.test(code) ? code : '';
}

function cleanResolution(value) {
  const res = String(value ?? '').trim().toLowerCase();
  return RESOLUTION_RE.test(res) ? res : '';
}

function cleanFavorites(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const id = String(item ?? '').trim().toLowerCase();
    if (PROVIDER_ID_RE.test(id) && !out.includes(id)) out.push(id);
    if (out.length >= 100) break;
  }
  return out;
}

/** Coerces unknown/old storage into a valid prefs object, falling back field by field. */
export function normalizePrefs(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const stream = String(src.streamLanguage ?? '').trim().toLowerCase();
  const subtitle = String(src.subtitleLanguage ?? '').trim().toLowerCase();
  return {
    streamLanguage: stream === 'any' || LANGUAGE_RE.test(stream) ? stream : DEFAULT_PREFS.streamLanguage,
    subtitleLanguage:
      subtitle === 'any' || subtitle === 'off' || LANGUAGE_RE.test(subtitle)
        ? subtitle
        : DEFAULT_PREFS.subtitleLanguage,
    preferredResolution: cleanResolution(src.preferredResolution) || DEFAULT_PREFS.preferredResolution,
    favoriteProviders: cleanFavorites(src.favoriteProviders),
    autoSwitchOnFail: typeof src.autoSwitchOnFail === 'boolean' ? src.autoSwitchOnFail : DEFAULT_PREFS.autoSwitchOnFail,
    pauseWhenHidden: typeof src.pauseWhenHidden === 'boolean' ? src.pauseWhenHidden : DEFAULT_PREFS.pauseWhenHidden,
    stremioEnabled: src.stremioEnabled === true,
    stremioAddons: cleanStoredAddons(src.stremioAddons),
    stremioTimeoutSec: normalizeStremioTimeout(src.stremioTimeoutSec),
  };
}

function resolveStorage(storage) {
  if (storage !== undefined) return storage;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

// Failed storage writes still apply for this page visit (L34). Keep the latest
// normalized prefs per storage object (and a slot when storage is unavailable)
// so later readPrefs/savePrefs/loadPrefs calls see them instead of the stale or
// missing stored copy. WeakMap keys avoid retaining arbitrary storage objects.
const memoryPrefsByStorage = new WeakMap();
let unavailableStoragePrefs = null;

function storageKey(store) {
  return store && (typeof store === 'object' || typeof store === 'function') ? store : null;
}

function attachPersisted(prefs, persisted) {
  try {
    Object.defineProperty(prefs, '_persisted', { value: persisted, enumerable: false, writable: true, configurable: true });
  } catch {
    /* frozen prefs object — flag is advisory only */
  }
  return prefs;
}

export function readPrefs(storage) {
  const store = resolveStorage(storage);
  const key = storageKey(store);
  if (key && memoryPrefsByStorage.has(key)) {
    // Overlay writes never reached storage: keep _persisted=false visible.
    return attachPersisted(normalizePrefs(memoryPrefsByStorage.get(key)), false);
  }
  if (!key && unavailableStoragePrefs) {
    return attachPersisted(normalizePrefs(unavailableStoragePrefs), false);
  }
  if (!store) return normalizePrefs(null);
  try {
    const raw = store.getItem(PREFS_KEY);
    return normalizePrefs(raw ? JSON.parse(raw) : null);
  } catch {
    return normalizePrefs(null);
  }
}

export function writePrefs(prefs, storage) {
  const normalized = normalizePrefs(prefs);
  let persisted = true;
  const store = resolveStorage(storage);
  const key = storageKey(store);
  if (key) {
    try {
      store.setItem(PREFS_KEY, JSON.stringify(normalized));
      memoryPrefsByStorage.delete(key);
    } catch {
      /* storage blocked or full — settings still apply for this page load (L34) */
      persisted = false;
      memoryPrefsByStorage.set(key, normalized);
    }
  } else {
    persisted = false;
    unavailableStoragePrefs = normalized;
  }
  // Non-enumerable so deep-equal/JSON round-trips stay clean (L34).
  return attachPersisted(normalized, persisted);
}

/** True when the last writePrefs/savePrefs actually reached storage. */
export function prefsPersisted(prefs) {
  return prefs?._persisted !== false;
}

export function loadPrefs() {
  return readPrefs();
}

// Cross-tab sync: storage events fire only in OTHER tabs, so re-broadcasting
// rr:prefs-changed here cannot loop. Without this a Watch/Home tab keeps stale
// favorites/addons until remount.
let prefsStorageListenerBound = false;
function bindPrefsStorageListener() {
  if (prefsStorageListenerBound) return;
  prefsStorageListenerBound = true;
  try {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    window.addEventListener('storage', (e) => {
      if (!e || e.key !== PREFS_KEY) return;
      try {
        window.dispatchEvent(new CustomEvent('rr:prefs-changed', { detail: readPrefs() }));
      } catch {
        /* broadcast is best-effort */
      }
    });
  } catch {
    /* storage events unsupported */
  }
}
bindPrefsStorageListener();

/** Merges a partial update, persists it, and broadcasts `rr:prefs-changed` to open views. */
export function savePrefs(patch) {
  const merged = { ...readPrefs(), ...(patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}) };
  const next = writePrefs(merged);
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('rr:prefs-changed', { detail: next }));
  }
  return next;
}

export function toggleFavoriteProvider(providerId, prefs = readPrefs()) {
  const id = String(providerId ?? '').trim().toLowerCase();
  const favorites = [...normalizePrefs(prefs).favoriteProviders];
  // Validate + cap here (L36) so the in-memory toggle never diverges from what
  // normalizePrefs/cleanFavorites would keep on save.
  if (!id || !PROVIDER_ID_RE.test(id)) return favorites;
  const at = favorites.indexOf(id);
  if (at >= 0) favorites.splice(at, 1);
  else if (favorites.length < 100) favorites.push(id);
  return favorites;
}

/* ---------------------------------- matching ---------------------------------- */

export function normalizeLanguage(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function normalizeQuality(value) {
  const q = String(value ?? '').trim().toLowerCase();
  return q === 'auto' ? 'auto' : q;
}

export function sourceSubtitleLanguages(source) {
  const list = source?.subtitleLanguages;
  if (Array.isArray(list)) return list.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  if (typeof list === 'string') return list.split(/[,\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
  return [];
}

function scoreSourceNormalized(source, p) {
  const quality = normalizeQuality(source?.quality);
  const language = normalizeLanguage(source?.language);
  const subtitles = sourceSubtitleLanguages(source);
  return {
    favorite: p.favoriteProviders.includes(String(source?.providerId ?? '').toLowerCase()) ? 1 : 0,
    language: p.streamLanguage !== 'any' && language === p.streamLanguage ? 1 : 0,
    resolution: p.preferredResolution !== 'auto' && quality === p.preferredResolution ? 1 : 0,
    subtitle:
      p.subtitleLanguage !== 'any' && p.subtitleLanguage !== 'off' && subtitles.includes(p.subtitleLanguage) ? 1 : 0,
  };
}

/** Per-criterion match flags for a source against the active preferences. */
export function scoreSource(source, prefs) {
  return scoreSourceNormalized(source, normalizePrefs(prefs));
}

/**
 * Stable ranking: favorites first, then stream-language matches, resolution matches,
 * subtitle-language matches, then the server's original order. Never drops a source —
 * when a preference is unavailable the server order stands.
 */
export function sortSources(sources, prefs) {
  const p = normalizePrefs(prefs);
  const list = Array.isArray(sources) ? sources : [];
  return list
    .map((source, index) => ({ source, index, score: scoreSourceNormalized(source, p) }))
    .sort((a, b) => {
      if (a.score.favorite !== b.score.favorite) return b.score.favorite - a.score.favorite;
      if (a.score.language !== b.score.language) return b.score.language - a.score.language;
      if (a.score.resolution !== b.score.resolution) return b.score.resolution - a.score.resolution;
      if (a.score.subtitle !== b.score.subtitle) return b.score.subtitle - a.score.subtitle;
      return a.index - b.index;
    })
    .map((entry) => entry.source);
}

export function languageLabel(code) {
  const c = String(code ?? '').trim().toLowerCase();
  if (!c || c === 'any') return 'Any language';
  if (c === 'off') return 'Off';
  const found = LANGUAGE_OPTIONS.find((l) => l.code === c);
  return found ? found.label : c.toUpperCase();
}

/**
 * Groups a source's subtitle language codes in first-seen order with counts, so
 * repeated tracks (e.g. five English sidecars) collapse to one `English(5)` entry.
 */
export function subtitleLanguageGroups(source) {
  const groups = [];
  const byCode = new Map();
  for (const code of sourceSubtitleLanguages(source)) {
    const existing = byCode.get(code);
    if (existing) {
      existing.count += 1;
      continue;
    }
    const group = { code, label: languageLabel(code), count: 1 };
    byCode.set(code, group);
    groups.push(group);
  }
  return groups;
}

/** Formats grouped subtitle languages as `English(5), Spanish` (no prefix). */
export function formatSubtitleLanguageGroups(groups) {
  return (Array.isArray(groups) ? groups : [])
    .map((group) => {
      const label = group?.label || languageLabel(group?.code);
      const count = Number(group?.count) || 1;
      return count > 1 ? `${label}(${count})` : label;
    })
    .join(', ');
}

/** Grouped subtitle language summary for a source (no `Subs` prefix). */
export function subtitleLanguageSummary(source) {
  return formatSubtitleLanguageGroups(subtitleLanguageGroups(source));
}

/** Short human notes about prefs that could not be satisfied by the available sources. */
export function preferenceNotes(sources, prefs, activeSource = null) {
  const p = normalizePrefs(prefs);
  const list = Array.isArray(sources) ? sources : [];
  const notes = [];

  const hasLanguage = p.streamLanguage === 'any' || list.some((s) => normalizeLanguage(s?.language) === p.streamLanguage);
  if (!hasLanguage) {
    notes.push(`No ${languageLabel(p.streamLanguage)} stream is offered — playing what the server has.`);
  }
  const hasResolution =
    p.preferredResolution === 'auto' || list.some((s) => normalizeQuality(s?.quality) === p.preferredResolution);
  if (!hasResolution) {
    notes.push(`No ${p.preferredResolution} source is offered — playing the best available.`);
  }
  const subtitleWanted = p.subtitleLanguage !== 'any' && p.subtitleLanguage !== 'off';
  const hasSubtitle = !subtitleWanted || list.some((s) => sourceSubtitleLanguages(s).includes(p.subtitleLanguage));
  if (subtitleWanted && !hasSubtitle) {
    notes.push(`No ${languageLabel(p.subtitleLanguage)} subtitles are listed — using the source default.`);
  }

  if (!notes.length && activeSource) {
    if (p.streamLanguage !== 'any' && normalizeLanguage(activeSource.language) !== p.streamLanguage) {
      notes.push(
        `Playing ${activeSource.providerName || 'this source'} (${languageLabel(activeSource.language)}) — ${languageLabel(p.streamLanguage)} is your preferred stream language.`,
      );
    } else if (p.preferredResolution !== 'auto' && normalizeQuality(activeSource.quality) !== p.preferredResolution) {
      notes.push(
        `Playing ${activeSource.quality || 'Auto'} — ${p.preferredResolution} is your preferred resolution.`,
      );
    }
  }
  return notes;
}
