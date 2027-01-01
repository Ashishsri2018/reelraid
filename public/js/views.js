import { api, sendProgressBeacon } from './api.js?v=20270101-9';
// player.js (92 KB) is loaded lazily by the watch view only — see ensurePlayer.
// Download helpers live in ui.js so syncUnderbar does not need the player module.
let playerModulePromise = null;
function loadPlayerModule() {
  if (!playerModulePromise) {
    playerModulePromise = import('./player.js?v=20270101-9').catch((err) => {
      playerModulePromise = null;
      throw err;
    });
  }
  return playerModulePromise;
}
import {
  loadPrefs,
  sortSources,
  preferenceNotes,
  savePrefs,
  toggleFavoriteProvider,
  languageLabel,
  subtitleLanguageSummary,
} from './prefs.js?v=20270101-9';
import {
  h,
  icon,
  toast,
  openModal,
  createMenuSelect,
  closeMenuSelects,
  downloadFileName,
  downloadFileTarget,
  isSafeMediaUrl,
  cardEl,
  rowSection,
  loadingEl,
  emptyEl,
  fmtRuntime,
  fmtDate,
  fmtRating,
  epCode,
  watchHref,
  titleHref,
  personHref,
  personInitials,
  resumeTarget,
  watchTargetFor,
  progressLabel,
} from './ui.js?v=20270101-9';
import {
  STREMIO_CATALOG_FETCH_CONCURRENCY,
  STREMIO_MAX_CATALOG_ITEMS,
  activeStremioAddons,
  anySignal,
  catalogGenreChoices,
  enrichStremioSources,
  fetchAddonMeta,
  fetchCatalogPage,
  fetchStreamsFromAddon,
  isGenericStremioId,
  normalizeStremioTimeout,
  planStremioStreams,
  selectStremioCatalogs,
  stremioProviderId,
} from './stremio.js?v=20270101-9';
import { createKeyedSwrCache, createSwrCache } from './swr-cache.js?v=20270101-9';

/* Home data is identical across returns to `/`; cache the last response so
 * navigating back from a title paints immediately instead of refetching
 * `/api/home` + `/api/list` and rebuilding the whole page from a skeleton. */
const HOME_CACHE_TTL_MS = 15_000;
const homeDataCache = createSwrCache(HOME_CACHE_TTL_MS);

function homeCacheSig(home, list) {
  return `${JSON.stringify(home)}\n${JSON.stringify(list)}`;
}

/** Applies a mutation to the cached `/api/list` snapshot and refreshes its signature.
 *  Preserves the original fetch timestamp: a local mutation must not make a
 *  stale snapshot "fresh" again and suppress revalidation. */
function updateCachedListEntries(mutator) {
  const cached = homeDataCache.peek();
  if (!cached || !cached.value || typeof cached.value !== 'object') return;
  const { home, list } = cached.value;
  if (!list || typeof list !== 'object') return;
  if (mutator(list)) homeDataCache.set({ home, list }, homeCacheSig(home, list), cached.at);
}

// Progress writes happen while leaving a watch page (player.destroy flushes a
// final position) and on a throttled cadence during playback. Track them so home
// and list wait for the latest save before fetching, and drop the cached home
// snapshot so returning home never repaints stale Continue Watching entries.
const PROGRESS_FLUSH_WAIT_MS = 3000;
const pendingProgressWrites = new Set();
const pendingFinalProgressWrites = new Set();

function invalidateHomeCache() {
  homeDataCache.clear();
}

function trackProgressWrite(promise, isFinal = false) {
  const bucket = isFinal ? pendingFinalProgressWrites : pendingProgressWrites;
  const tracked = Promise.resolve(promise)
    .catch(() => {})
    .finally(() => bucket.delete(tracked));
  bucket.add(tracked);
  return tracked;
}

async function waitForProgressWrites() {
  // Final flushes (pause/hide/destroy) are awaited without the cap: rendering
  // with a pre-save position is worse than waiting for the last write, which
  // is normally one fast request. Throttled mid-playback saves keep the cap.
  while (pendingFinalProgressWrites.size) {
    await Promise.allSettled([...pendingFinalProgressWrites]);
  }
  if (!pendingProgressWrites.size) return;
  const all = (async () => {
    while (pendingProgressWrites.size) {
      await Promise.allSettled([...pendingProgressWrites]);
    }
  })();
  let timer = null;
  try {
    await Promise.race([
      all,
      new Promise((resolve) => {
        timer = setTimeout(resolve, PROGRESS_FLUSH_WAIT_MS);
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

function sourceKindText(s) {
  if (s?.mode === 'embed') return 'Embed';
  const kind = String(s?.kind || '').trim();
  return kind ? kind.toUpperCase() : 'Direct';
}

/**
 * Builds the structured option shown in source menus: provider on the primary
 * line, stream label/description on wrapping lines, and kind/quality/language/
 * subtitle metadata beneath. `label` remains the concise trigger summary.
 */
export function sourceOptionParts(s, favorite = false) {
  const provider = String(s?.providerName || 'Source');
  const label = String(s?.label || '').trim();
  const primary = `${favorite ? '★ ' : ''}${provider}`;
  const description = label || 'Direct stream';
  const meta = [];
  meta.push(sourceKindText(s));
  if (s?.quality && s.quality !== 'Auto' && !description.includes(s.quality)) meta.push(s.quality);
  if (s?.language) meta.push(languageLabel(s.language));
  const subs = subtitleLanguageSummary(s);
  if (subs) meta.push(`Subs ${subs}`);
  const metaText = meta.join(' · ');
  const triggerLabel = sourceOptionText(s, favorite);
  return {
    label: triggerLabel,
    primary,
    description,
    meta: metaText,
    title: [triggerLabel, metaText].filter(Boolean).join('\n'),
  };
}

export function sourceOptionText(s, favorite = false) {
  const label = String(s?.label || '');
  const extra = s?.quality && s.quality !== 'Auto' && !label.includes(s.quality) ? ` · ${s.quality}` : '';
  let main = s?.providerName || 'Source';
  if (label) main += ` — ${label}${extra}`;
  const tail = [];
  if (s?.mode === 'embed') tail.push('Embed');
  if (s?.language) tail.push(languageLabel(s.language));
  return `${favorite ? '★ ' : ''}${main}${tail.length ? ` · ${tail.join(' · ')}` : ''}`;
}

/* Stremio catalogs are fetched with `cache: 'no-store'`, so a fresh browser
 * cache never helps. Keep the last successful page per addon/catalog in SPA
 * memory: return to home paints cached rows and only stale rows revalidate. */
const STREMIO_CATALOG_CACHE_TTL_MS = 60_000;
const STREMIO_CATALOG_CACHE_MAX = 128;
const stremioCatalogCache = createKeyedSwrCache(STREMIO_CATALOG_CACHE_TTL_MS, {
  maxEntries: STREMIO_CATALOG_CACHE_MAX,
});
function stremioRowKey(row) {
  return `${row.addon.base}\n${row.catalog.type}\n${row.catalog.id}`;
}

function stremioCatalogKey(row, extras = null) {
  const ex = extras || stremioRowExtras(row);
  const search = typeof ex?.search === 'string' ? ex.search.trim() : '';
  const genre = typeof ex?.genre === 'string' ? ex.genre.trim() : '';
  return `${row.addon.base}\n${row.catalog.type}\n${row.catalog.id}\ngenre=${genre}\nsearch=${search}`;
}

/** Default extras for a home row: declared All, else default/first genre, else bare. */
function stremioRowExtras(row) {
  const genre = catalogGenreChoices(row?.catalog).defaultValue;
  return genre ? { genre } : {};
}

export async function mapLimit(items, limit, worker, signal = null) {
  const results = new Array(items.length);
  if (signal?.aborted) return results;
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!signal?.aborted && next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

/* ---------------------------------- helpers ---------------------------------- */

// Resolved Stremio catalog ids → local slug, kept for the SPA session to avoid repeat imports.
const stremioResolveCache = new Map();

const WATCH_SOURCE_STORE_PREFIX = 'rr_watch_source_v1:';

function watchSourceStoreKey(detail, isSeries, season, episode) {
  return `${WATCH_SOURCE_STORE_PREFIX}${detail.id}:${isSeries ? `${season}:${episode}` : 'movie'}`;
}

let reloadNavigationConsumed = false;

function currentDocumentPath() {
  try {
    if (typeof location === 'undefined' || !location?.pathname) return '';
    let path = location.pathname;
    try {
      path = decodeURIComponent(path);
    } catch {
      /* malformed escapes — match raw */
    }
    return path.replace(/\/+$/, '') || '/';
  } catch {
    return '';
  }
}

const initialPagePath = currentDocumentPath();

function isReloadNavigation() {
  // The document navigation entry stays 'reload' for the tab's lifetime (M5):
  // consume it on the first watch view so later SPA navigations in the same tab
  // don't restore stale session state, and only restore if the document actually
  // loaded on a watch route (reloading / then navigating to /watch must not).
  if (reloadNavigationConsumed) return false;
  reloadNavigationConsumed = true;
  if (!/^\/watch\/[^/]+$/.test(initialPagePath)) return false;
  try {
    const entries = performance.getEntriesByType?.('navigation');
    if (entries && entries.length) return entries[0].type === 'reload';
    return performance.navigation?.type === 1;
  } catch {
    return false;
  }
}

function readStoredWatchSource(key) {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.id !== 'string' || !parsed.id) return null;
    return {
      id: parsed.id,
      resolvedFrom: typeof parsed.resolvedFrom === 'string' ? parsed.resolvedFrom : '',
    };
  } catch {
    return null;
  }
}

function writeStoredWatchSource(key, source) {
  try {
    if (!source || typeof source.id !== 'string' || !source.id) return;
    const payload = { id: source.id };
    if (typeof source.resolvedFrom === 'string' && source.resolvedFrom) payload.resolvedFrom = source.resolvedFrom;
    sessionStorage.setItem(key, JSON.stringify(payload));
  } catch {
    /* storage blocked */
  }
}

function sourceMatchesWatchRestore(source, entry) {
  if (!source || !entry) return false;
  if (entry.id && source.id === entry.id) return true;
  if (entry.resolvedFrom && (source.resolvedFrom === entry.resolvedFrom || source.url === entry.resolvedFrom)) return true;
  return false;
}

function mountKids(el, ...kids) {
  const frag = document.createDocumentFragment();
  const add = (k) => {
    if (k === null || k === undefined || k === false) return;
    if (Array.isArray(k)) k.forEach(add);
    else if (k instanceof Node) frag.appendChild(k);
    else frag.appendChild(document.createTextNode(String(k)));
  };
  kids.forEach(add);
  el.replaceChildren(frag);
}

function toIntParam(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}

function notFoundEl(title = 'Page not found', text = 'That page does not exist.') {
  return emptyEl(title, text, [
    h('a', { class: 'btn btn-primary', href: '/', 'data-link': '' }, 'Go home'),
    h('a', { class: 'btn btn-ghost', href: '/movies', 'data-link': '' }, 'Browse movies'),
  ]);
}

function errorEl(title, text, onRetry) {
  return emptyEl(title, text || 'Something went wrong.', [
    onRetry
      ? h('button', { class: 'btn btn-primary', type: 'button', onclick: onRetry }, icon('refresh', 18), 'Try again')
      : null,
    h('a', { class: 'btn btn-ghost', href: '/', 'data-link': '' }, 'Go home'),
  ]);
}

function watchSeasonHref(detail, season) {
  return `/watch/${encodeURIComponent(detail.slug)}?season=${season}`;
}

/* ---------------------------------- modals ---------------------------------- */

function openReportModal({ titleId, title, season = null, episode = null, providerId = null }) {
  const note = h('textarea', {
    class: 'input',
    rows: '5',
    maxlength: '500',
    placeholder: 'Wrong episode, audio out of sync, the stream will not play…',
  });
  const errBox = h('p', { class: 'form-error hidden' });
  const submitBtn = h('button', { class: 'btn btn-primary', type: 'button' }, 'Send report');
  let busy = false;

  const form = h(
    'form',
    { class: 'form' },
    h('p', { class: 'modal-lead' }, `Tell us what is wrong with “${title}”.`),
    season !== null
      ? h('p', { class: 'form-hint' }, `Episode: ${epCode(season, episode)}`)
      : null,
    providerId ? h('p', { class: 'form-hint' }, `Source: ${providerId}`) : null,
    h(
      'label',
      { class: 'field' },
      h('span', { class: 'field-label' }, 'What happened?'),
      note,
    ),
    errBox,
  );

  const modal = openModal({
    title: 'Report a problem',
    body: form,
    footer: [
      h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => modal.close() }, 'Cancel'),
      submitBtn,
    ],
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submitBtn.click();
  });

  submitBtn.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    submitBtn.disabled = true;
    errBox.classList.add('hidden');
    try {
      await api.report({
        titleId,
        season: season ?? null,
        episode: episode ?? null,
        providerId: providerId || null,
        note: note.value.trim(),
      });
      modal.close();
      toast('Report sent. An admin will take a look.', 'ok');
    } catch (err) {
      errBox.textContent = err.message || 'Could not send the report.';
      errBox.classList.remove('hidden');
      submitBtn.disabled = false;
      busy = false;
    }
  });
}

function openTrailerModal(title, key) {
  if (!key) return;
  const frame = h('iframe', {
    class: 'trailer-frame',
    src: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(key)}?autoplay=1&rel=0`,
    title: `${title} trailer`,
    allow: 'autoplay; encrypted-media; fullscreen; picture-in-picture',
    allowfullscreen: true,
  });
  openModal({
    title: `${title} — Trailer`,
    body: h('div', { class: 'trailer-wrap' }, frame),
    wide: true,
    onClose: () => {
      frame.src = 'about:blank';
    },
  });
}

/* --------------------------------- billboard --------------------------------- */

function buildBillboard(slides) {
  const root = h('section', {
    class: 'billboard',
    'aria-roledescription': 'carousel',
    'aria-label': 'Featured titles',
  });
  const slideEls = [];
  const dotBtns = [];
  let index = 0;
  let timer = null;
  let hovered = false;
  let focused = false;
  let onScreen = true;
  let pageVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
  const reduced = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

  slides.forEach((item, i) => {
    const kind = item.type === 'series' ? 'Series' : 'Film';
    const metaParts = [kind];
    if (item.year) metaParts.push(String(item.year));
    if (item.type === 'movie' && item.runtime) metaParts.push(fmtRuntime(item.runtime));
    if (item.type === 'series' && item.seasonsCount) {
      metaParts.push(`${item.seasonsCount} season${item.seasonsCount === 1 ? '' : 's'}`);
    }
    if (item.rating) metaParts.push(`★ ${fmtRating(item.rating)}`);

    const imageSrc = item.backdrop || item.poster;
    const loadInitial = i === 0 && pageVisible;
    const slide = h(
      'div',
      {
        class: 'bb-slide',
        role: 'group',
        'aria-roledescription': 'slide',
        'aria-label': `${i + 1} of ${slides.length}: ${item.title}`,
      },
      h('img', {
        class: 'bb-img',
        // Slides 2+ are hidden until rotated to, and a hidden tab loads no
        // image at all until it becomes visible: saves w1280 fetches on home
        // load (mobile data/battery).
        'data-src': imageSrc,
        alt: '',
        decoding: 'async',
        loading: loadInitial ? 'eager' : 'lazy',
        ...(loadInitial ? { src: imageSrc, fetchpriority: 'high' } : {}),
      }),
      h('div', { class: 'bb-shade' }),
      h(
        'div',
        { class: 'bb-content' },
        h(
          'div',
          { class: 'bb-badges' },
          h('span', { class: 'badge badge-accent' }, kind),
          item.rating ? h('span', { class: 'badge' }, `★ ${fmtRating(item.rating)}`) : null,
          h('span', { class: 'bb-genres' }, (item.genres || []).slice(0, 3).join(' · ')),
        ),
        h('h1', { class: 'bb-title' }, item.title),
        h('p', { class: 'bb-meta' }, metaParts.join(' · ')),
        item.overview ? h('p', { class: 'bb-overview' }, item.overview) : null,
        h(
          'div',
          { class: 'bb-actions' },
          h(
            'a',
            {
              class: 'btn btn-primary btn-lg',
              href: watchHref(item),
              'data-link': '',
              'aria-label': `Watch ${item.title}`,
            },
            icon('play', 20),
            'Watch now',
          ),
          h(
            'a',
            {
              class: 'btn btn-ghost btn-lg',
              href: titleHref(item),
              'aria-label': `More info about ${item.title}`,
            },
            icon('info', 20),
            'More info',
          ),
        ),
      ),
    );
    slideEls.push(slide);
    root.appendChild(slide);
  });

  const dots = h('div', { class: 'bb-dots', role: 'group', 'aria-label': 'Choose featured title' });
  slides.forEach((item, i) => {
    const dot = h('button', {
      class: 'bb-dot',
      type: 'button',
      'aria-label': `Show ${item.title}`,
      'aria-current': i === 0 ? 'true' : null,
      onclick: () => show(i, true),
    });
    dotBtns.push(dot);
    dots.appendChild(dot);
  });
  root.appendChild(dots);

  function loadSlideImage(slideEl) {
    if (!pageVisible) return;
    const img = slideEl.querySelector('img[data-src]');
    if (!img) return;
    const src = img.getAttribute('data-src');
    if (!isSafeMediaUrl(src)) return; // data-src bypasses h()'s src guard
    img.src = src;
    img.removeAttribute('data-src');
    img.loading = 'eager';
  }

  function show(next, manual = false) {
    if (!slides.length) return;
    index = ((next % slides.length) + slides.length) % slides.length;
    slideEls.forEach((s, i) => {
      const active = i === index;
      s.classList.toggle('is-active', active);
      if (active) s.removeAttribute('inert');
      else s.setAttribute('inert', '');
      s.setAttribute('aria-hidden', active ? 'false' : 'true');
      // Only download a deferred slide when it becomes active and the tab is visible.
      if (active) loadSlideImage(s);
    });
    dotBtns.forEach((d, i) => {
      d.classList.toggle('is-active', i === index);
      if (i === index) d.setAttribute('aria-current', 'true');
      else d.removeAttribute('aria-current');
    });
    if (manual) restart();
  }

  function stopRotation() {
    clearInterval(timer);
    timer = null;
  }

  function restart() {
    stopRotation();
    // No rotation work while hovered/focused, scrolled offscreen, or hidden.
    if (reduced || hovered || focused || !onScreen || !pageVisible || slides.length < 2) return;
    timer = setInterval(() => show(index + 1), 9000);
  }

  root.addEventListener('pointerenter', () => {
    hovered = true;
    stopRotation();
  });
  root.addEventListener('pointerleave', () => {
    hovered = false;
    restart();
  });
  root.addEventListener('focusin', () => {
    focused = true;
    stopRotation();
  });
  root.addEventListener('focusout', (e) => {
    if (e.relatedTarget && root.contains(e.relatedTarget)) return;
    focused = false;
    restart();
  });

  // Battery: stop the 9s rotation (and its crossfades) while the billboard is
  // scrolled out of view or the tab is hidden; resume when visible again.
  let observer = null;
  if (typeof IntersectionObserver === 'function') {
    observer = new IntersectionObserver(
      (entries) => {
        onScreen = entries.some((entry) => entry.isIntersecting);
        root.classList.toggle('is-offscreen', !onScreen);
        restart();
      },
      { threshold: 0.1 },
    );
    observer.observe(root);
  }
  const onVisibility = () => {
    pageVisible = document.visibilityState !== 'hidden';
    if (pageVisible) loadSlideImage(slideEls[index]);
    restart();
  };
  document.addEventListener('visibilitychange', onVisibility);

  show(0);
  restart();

  return {
    el: root,
    cleanup() {
      stopRotation();
      if (observer) observer.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    },
  };
}

/* ----------------------------------- home ----------------------------------- */

export function homeView(el, ctx) {
  const ac = new AbortController();
  const prefetch = ctx.homePrefetch || null;
  let disposed = false;
  let rootBuilt = false;
  let defaultHomeHost = null;
  let defaultHomeHasContent = false;
  let defaultHomePromise = null;
  let prefetchUsed = false;
  let stremioHost = null;
  let stremioNote = null;
  let stremioPage = null;
  let stremioRowsActive = false;
  let billboardCleanup = null;
  let stremioReloadAc = null;
  let stremioFetchAc = null;
  let stremioHomePrefsHandler = null;
  let stremioSig = '';
  let currentHomeSig = '';
  let pageVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
  let deferredDefaultHome = false;
  let deferredStremioRows = false;
  let loadMoreAc = null; // in-flight Load-more abort (hidden-tab quietness)
  let deferredLoadMoreRow = null; // row whose Load-more was aborted by hiding
  let loadMoreResumeFn = null; // set by renderStremioHomeRows (closure scope)
  // Per-row catalog extras (cache key -> { genre, search }): viewer picks persist
  // only for this home mount; pagination and expanded-row state live beside the
  // rendered rows so re-renders and Load more keep them.
  const stremioRowState = new Map(); // baseKey -> { genre, search, items, hasMore, nextSkip, busy, expanded, paged }
  const stremioRowSections = new Map(); // baseKey -> { section, track, moreBtn, statusEl, expandBtn }
  ctx.setSearchInput('');

  function onHomeVisibility() {
    if (disposed) return;
    const nowVisible = document.visibilityState !== 'hidden';
    if (nowVisible === pageVisible) return;
    pageVisible = nowVisible;
    if (!pageVisible) {
      // Stop queued home catalog fetches while hidden; they restart on return.
      if (loadMoreAc && !loadMoreAc.signal.aborted) {
        deferredLoadMoreRow = deferredLoadMoreRow || loadMoreAc.row || null;
        loadMoreAc.abort();
      }
      if (stremioFetchAc && !stremioFetchAc.signal.aborted) {
        deferredStremioRows = true;
        stremioFetchAc.abort();
      }
      return;
    }
    if (deferredLoadMoreRow && loadMoreResumeFn) {
      const row = deferredLoadMoreRow;
      deferredLoadMoreRow = null;
      loadMoreResumeFn(row);
    } else if (deferredStremioRows) renderStremioHomeRows();
    else if (deferredDefaultHome) loadDefaultHome();
  }

  function syncStremioHomeVisibility() {
    if (!defaultHomeHost || !stremioPage || !stremioNote) return;
    const noteVisible = !stremioNote.classList.contains('hidden');
    defaultHomeHost.classList.toggle('hidden', stremioRowsActive);
    stremioPage.classList.toggle('hidden', !stremioRowsActive && !noteVisible);
  }

  function setStremioNote(text) {
    if (!stremioNote) return;
    stremioNote.textContent = text || '';
    stremioNote.classList.toggle('hidden', !text);
    syncStremioHomeVisibility();
  }

  function stremioHomeSig(prefs) {
    // Include version + catalog list: a same-URL Refresh that changes catalogs
    // must change the signature or the mounted home never re-renders.
    const addons = prefs.stremioAddons
      .map((a) => {
        const cats = (Array.isArray(a.catalogs) ? a.catalogs : [])
          .map((c) => `${c.type}:${c.id}:${c.name || ''}`)
          .join(',');
        return `${a.enabled === true ? '1' : '0'}:${a.url}@${a.version || ''}#${cats}`;
      })
      .join('\n');
    return `${prefs.stremioEnabled === true ? '1' : '0'}\n${addons}`;
  }

  function stremioHomeCard(item) {
    const metaText = [item.year, item.type === 'series' ? 'Series' : 'Movie'].filter(Boolean).join(' · ');
    const node = cardEl(item, { href: '#', metaText });
    node.classList.add('card-stremio');
    node.addEventListener('click', (e) => {
      e.preventDefault();
      openStremioItem(item, node);
    });
    return node;
  }

  async function openStremioItem(item, node) {
    if (disposed || node.classList.contains('is-loading')) return;
    const payload = { type: item.type };
    if (item.imdbId) payload.imdbId = item.imdbId;
    if (item.tmdbId) payload.tmdbId = item.tmdbId;
    // Only send a generic id when no IMDb/TMDB id is available: AIO and similar
    // addons keep `id: "mal:..."` even when the meta already supplies real ids,
    // and unsupported generic namespaces must not veto those ids.
    const genericId =
      !payload.imdbId && !payload.tmdbId
        ? item.genericId || (isGenericStremioId(item.id) ? item.id : '')
        : '';
    if (genericId) payload.genericId = genericId;
    if (!payload.imdbId && !payload.tmdbId && genericId) {
      // Generic ids (mal:/kitsu:/tvdb:) try the source addon's meta endpoint first;
      // if that yields no IMDb/TMDB ids, the server still handles tvdb: ids.
      if (isGenericStremioId(item.id) && item.addonBase) {
        node.classList.add('is-loading');
        node.setAttribute('aria-busy', 'true');
        let meta = null;
        try {
          meta = await fetchAddonMeta(
            { base: item.addonBase },
            item.type,
            item.id,
            { signal: ac.signal },
          );
        } catch (err) {
          if (disposed || err?.name === 'AbortError') return;
          console.warn('[stremio] addon meta lookup failed', err?.message || err);
        } finally {
          node.classList.remove('is-loading');
          node.removeAttribute('aria-busy');
        }
        if (disposed) return;
        if (meta?.ok && meta.item && (meta.item.imdbId || meta.item.tmdbId)) {
          openStremioItem(meta.item, node);
          return;
        }
      }
    }
    if (!payload.imdbId && !payload.tmdbId && !payload.genericId) {
      toast(`“${item.title}” has no IMDb or TMDB id in the catalog, so it cannot be matched.`, 'error', 8000);
      return;
    }
    // Include genericId: tvdb-only items of the same type otherwise collide
    // on "series::" and the second click opens the first resolved title.
    const cacheKey = `${item.type}:${payload.imdbId || ''}:${payload.tmdbId ?? ''}:${payload.genericId || ''}`;
    node.classList.add('is-loading');
    node.setAttribute('aria-busy', 'true');
    try {
      let slug = stremioResolveCache.get(cacheKey);
      if (!slug) {
        const res = await api.resolveStremio(payload, ac.signal);
        slug = res?.slug;
        if (!slug) throw new Error('No matching title was found.');
        stremioResolveCache.set(cacheKey, slug);
      }
      if (disposed) return;
      ctx.navigate(`/title/${encodeURIComponent(slug)}`);
    } catch (err) {
      if (disposed || err?.name === 'AbortError') return;
      node.classList.remove('is-loading');
      node.removeAttribute('aria-busy');
      toast(`Could not open “${item.title}”: ${err?.message || 'matching title failed'}`, 'error', 8000);
    }
  }

  function ensureRoot() {
    if (rootBuilt) return;
    rootBuilt = true;
    defaultHomeHost = h('div', { class: 'home-default' });
    stremioHost = h('div', { class: 'stremio-rows' });
    stremioNote = h('p', { class: 'stremio-home-status hidden', role: 'status' });
    // Note first: home-level status (partial catalog failures, fallback
    // notice) must be visible without scrolling past every row.
    stremioPage = h('div', { class: 'page home-page stremio-home hidden' }, stremioNote, stremioHost);
    mountKids(el, defaultHomeHost, stremioPage);
    ctx.setTitle('');
    stremioHomePrefsHandler = () => {
      if (disposed) return;
      const nextSig = stremioHomeSig(loadPrefs());
      if (nextSig !== stremioSig) renderStremioHomeRows();
    };
    window.addEventListener('rr:prefs-changed', stremioHomePrefsHandler);
    document.addEventListener('visibilitychange', onHomeVisibility);
  }

  function paintDefaultHome(home, list) {
    if (billboardCleanup) {
      billboardCleanup();
      billboardCleanup = null;
    }
    const kids = [];
    const cont = list.continue || [];
    if (home.billboard?.length) {
      const bb = buildBillboard(home.billboard);
      billboardCleanup = bb.cleanup;
      // A shorter hero when there is progress to resume puts Continue
      // Watching in the first viewport without reordering the page (the
      // billboard's negative margin bleeds it under the sticky topbar).
      if (cont.length) bb.el.classList.add('billboard-short');
      kids.push(bb.el);
    }

    const wrap = h('div', { class: 'page home-page' });

    let headSub = null;
    if (!home.billboard?.length) {
      headSub = h('p', { class: 'page-sub' }, 'Press play on anything below.');
      wrap.appendChild(
        h(
          'div',
          { class: 'page-head' },
          h('h1', { class: 'page-title' }, 'Movies and series'),
          headSub,
        ),
      );
    }

    if (cont.length) {
      const continueNodes = new Map();
      const section = rowSection('Continue Watching', cont, {
        renderItem: (item) => {
          const node = cardEl(item, {
            href: watchHref(
              item,
              item.type === 'series' ? item.progress?.season ?? null : null,
              item.type === 'series' ? item.progress?.episode ?? null : null,
            ),
            progress: { percent: item.progress?.percent ?? 0 },
            note: progressLabel(item),
            removeLabel: 'Remove progress for',
            onRemove: (() => {
              let removing = false;
              return async (it) => {
                if (removing) return;
                removing = true;
                const node = continueNodes.get(it.id) || null;
                const track = node?.parentNode || null;
                const nextSibling = node?.nextSibling || null;
                const sectionNext = section.nextSibling;
                const idx = cont.findIndex((x) => x.id === it.id);
                try {
                  await api.removeProgress(it.id);
                  if (disposed) return;
                  node?.remove();
                  continueNodes.delete(it.id);
                  if (section.querySelector('.row-track')?.children.length === 0) section.remove();
                  updateCachedListEntries((cachedList) => {
                    if (!Array.isArray(cachedList.continue)) return false;
                    const before = cachedList.continue.length;
                    cachedList.continue = cachedList.continue.filter((entry) => entry.id !== it.id);
                    return cachedList.continue.length !== before;
                  });
                  toast(`Removed “${it.title}” from Continue Watching.`, 'ok', 8000, {
                    label: 'Undo',
                    onClick: async () => {
                      if (disposed) return;
                      const p = it.progress || {};
                      try {
                        await api.saveProgress({
                          titleId: it.id,
                          season: p.season ?? 0,
                          episode: p.episode ?? 0,
                          position: p.position ?? 0,
                          duration: p.duration ?? 0,
                        });
                      } catch {
                        toast(`Could not restore “${it.title}”.`, 'error');
                        return;
                      }
                      if (disposed) return;
                      if (node && track) {
                        if (!section.isConnected && wrap.isConnected) {
                          wrap.insertBefore(section, sectionNext);
                        }
                        if (section.isConnected) track.insertBefore(node, nextSibling);
                        continueNodes.set(it.id, node);
                      }
                      updateCachedListEntries((cachedList) => {
                        if (!Array.isArray(cachedList.continue)) return false;
                        if (cachedList.continue.some((entry) => entry.id === it.id)) return false;
                        cachedList.continue.splice(
                          Math.max(0, Math.min(idx, cachedList.continue.length)),
                          0,
                          it,
                        );
                        return true;
                      });
                      toast(`Restored “${it.title}” in Continue Watching.`, 'ok');
                    },
                  });
                } catch (err) {
                  if (disposed || err?.name === 'AbortError') return;
                  toast(err.message || 'Could not remove progress.', 'error');
                } finally {
                  removing = false;
                }
              };
            })(),
          });
          continueNodes.set(item.id, node);
          return node;
        },
      });
      wrap.appendChild(section);
    }

    const rows = (home.rows || []).filter((row) => row.items?.length);
    for (const row of rows) {
      const isAnimeRow = String(row.key || '').includes('anime');
      const allSeries = row.items.every((i) => i.type === 'series');
      const allMovies = row.items.every((i) => i.type === 'movie');
      const seeAllHref = isAnimeRow ? '/anime' : allSeries ? '/series' : allMovies ? '/movies' : null;
      wrap.appendChild(rowSection(row.title, row.items, { seeAllHref }));
    }

    if (!home.billboard?.length && !cont.length && !rows.length) {
      headSub?.remove();
      wrap.appendChild(
        emptyEl(
          'No catalog available',
          home.tmdb
            ? 'TMDB returned no titles right now. Try again shortly.'
            : 'No titles to show yet. Add TMDB_API_KEY or TMDB_READ_TOKEN on the server, or enable a Stremio addon in Settings.',
          [
            h(
              'button',
              {
                class: 'btn btn-primary',
                type: 'button',
                onclick: () => document.dispatchEvent(new CustomEvent('rr:open-settings')),
              },
              'Open Settings',
            ),
            h(
              'a',
              { class: 'btn btn-ghost', href: '/admin', target: '_blank', rel: 'noopener' },
              'Admin',
            ),
          ],
        ),
      );
    }

    kids.push(wrap);
    defaultHomeHasContent = true;
    mountKids(defaultHomeHost, kids);
  }

  function paintDefaultHomeLoading() {
    if (!defaultHomeHost || defaultHomeHasContent || defaultHomeHost.querySelector('.home-loading')) return;
    mountKids(
      defaultHomeHost,
      h(
        'div',
        { class: 'home-loading' },
        h('div', { class: 'billboard billboard-skeleton', 'aria-hidden': 'true' }),
        loadingEl('Loading home…'),
      ),
    );
  }

  // The default TMDB home is only fetched when no Stremio catalog row renders.
  // With Cinemeta active it stays out of the network and DOM entirely.
  function loadDefaultHome() {
    if (disposed) return Promise.resolve();
    if (defaultHomePromise) return defaultHomePromise;
    const cached = homeDataCache.peek();
    if (cached) {
      if (!defaultHomeHasContent) {
        currentHomeSig = cached.sig;
        paintDefaultHome(cached.value.home, cached.value.list);
      }
      if (cached.fresh) return Promise.resolve();
    } else if (!defaultHomeHasContent) {
      paintDefaultHomeLoading();
    }

    if (!pageVisible) {
      deferredDefaultHome = true;
      return Promise.resolve();
    }
    deferredDefaultHome = false;
    const usePrefetch = Boolean(prefetch && !prefetchUsed);
    if (usePrefetch) prefetchUsed = true;
    defaultHomePromise = (async () => {
      await waitForProgressWrites();
      if (disposed) return;
      let home;
      let list = { continue: [] };
      let listOk = true;
      try {
        const [homeRes, listRes] = await Promise.all([
          usePrefetch ? prefetch.home : api.home(ac.signal),
          usePrefetch
            ? prefetch.list
            : api.list(ac.signal).catch((err) => {
                if (err?.name !== 'AbortError') console.warn('[home] list fetch failed', err);
                listOk = false;
                return { continue: [] };
              }),
        ]);
        home = homeRes;
        list = listRes;
      } catch (err) {
        if (disposed || err?.name === 'AbortError') return;
        if (!defaultHomeHasContent) {
          mountKids(defaultHomeHost, errorEl('Could not load the home page', err.message, () => ctx.navigate('/')));
        } else {
          console.warn('[home] background refresh failed', err);
        }
        return;
      }
      if (disposed) return;
      const sig = homeCacheSig(home, list);
      // A failed list fetch paints degraded (empty CW) but must not be cached
      // as fresh for 15s — the next visit revalidates instead of hiding CW.
      if (listOk) homeDataCache.set({ home, list }, sig);
      if (!defaultHomeHasContent || sig !== currentHomeSig) {
        currentHomeSig = sig;
        paintDefaultHome(home, list);
      }
    })().finally(() => {
      defaultHomePromise = null;
    });
    return defaultHomePromise;
  }

  function renderStremioHomeRows() {
    if (disposed || !rootBuilt) return;
    if (stremioReloadAc) stremioReloadAc.abort();
    const reloadAc = new AbortController();
    stremioReloadAc = reloadAc;
    deferredStremioRows = false;
    const prefs = loadPrefs();
    stremioSig = stremioHomeSig(prefs);
    closeMenuSelects();
    stremioHost.replaceChildren();
    stremioRowsActive = false;
    setStremioNote('');
    const activeAddons = activeStremioAddons(prefs.stremioAddons, prefs.stremioEnabled);
    const rows = selectStremioCatalogs(activeAddons);
    if (!rows.length) {
      syncStremioHomeVisibility();
      if (prefs.stremioAddons.length) {
        if (!prefs.stremioEnabled) setStremioNote('Stremio addons are off. Showing the TMDB catalog — turn addons on in Settings to use their catalogs.');
        else if (!activeAddons.length) setStremioNote('No Stremio addons are enabled. Showing the TMDB catalog — enable one in Settings to use its catalogs.');
        else setStremioNote('Enabled Stremio addons have no home catalogs. Showing the TMDB catalog.');
      }
      loadDefaultHome();
      return;
    }
    // Active catalog addons replace the home page only while they have rows to show;
    // otherwise the default TMDB home stays visible underneath as the fallback.
    stremioRowsActive = true;
    deferredDefaultHome = false;
    syncStremioHomeVisibility();
    const signal = anySignal([ac.signal, reloadAc.signal]);
    const now = Date.now();
    const cachedResults = new Map();
    const resultsByKey = new Map();
    const fetchRows = [];
    const rowBaseKey = stremioRowKey;
    const ensureRowState = (row) => {
      const baseKey = rowBaseKey(row);
      let st = stremioRowState.get(baseKey);
      if (!st) {
        st = {
          ...stremioRowExtras(row),
          items: null,
          hasMore: false,
          nextSkip: 0,
          busy: false,
          expanded: false,
          paged: false,
        };
        stremioRowState.set(baseKey, st);
      }
      return st;
    };
    const rowExtrasFor = (row) => {
      const st = ensureRowState(row);
      return { genre: st.genre || '', search: st.search || '' };
    };
    for (const row of rows) {
      const key = stremioCatalogKey(row, rowExtrasFor(row));
      const hit = stremioCatalogCache.peek(key, now);
      if (hit) {
        cachedResults.set(key, hit.value);
        resultsByKey.set(key, hit.value);
        if (!hit.fresh) fetchRows.push(row);
      } else {
        fetchRows.push(row);
      }
    }

    async function fetchRowCatalog(row, requestSignal) {
      const extras = rowExtrasFor(row);
      const res = await fetchCatalogPage(row.addon, row.catalog, { signal: requestSignal, extras });
      return { res, key: stremioCatalogKey(row, rowExtrasFor(row)) };
    }

    function rowControls(row) {
      const baseKey = rowBaseKey(row);
      const st = stremioRowState.get(baseKey);
      const extras = row.catalog.extras || [];
      const hasGenre = extras.some((e) => e.name === 'genre');
      const hasSearch = extras.some((e) => e.name === 'search');
      if (!hasGenre && !hasSearch) return null;
      const choices = hasGenre ? catalogGenreChoices(row.catalog) : null;
      const genreOptions = choices ? choices.options : [];
      // A genre extra with no declared genre/All options is not a filter; keep
      // the row head clean instead of rendering an empty/None menu.
      const showGenre = hasGenre && genreOptions.length > 0;
      if (!showGenre && !hasSearch) return null;
      const wrap = h('div', { class: 'row-stremio-controls' });
      if (showGenre) {
        const currentGenre = typeof st?.genre === 'string' ? st.genre : choices.defaultValue;
        const menu = createMenuSelect({
          className: 'row-stremio-genre',
          ariaLabel: `Genre for ${row.title}`,
          options: genreOptions,
          value: currentGenre,
          onChange: (value) => {
            const cur = ensureRowState(row);
            cur.genre = value;
            cur.search = '';
            cur.items = null;
            cur.hasMore = false;
            cur.nextSkip = 0;
            cur.paged = false;
            stremioRowState.set(baseKey, cur);
            renderStremioHomeRows();
          },
        });
        wrap.appendChild(menu.root);
      }
      if (hasSearch) {
        const input = h('input', {
          class: 'input row-stremio-search',
          type: 'search',
          placeholder: 'Search this catalog…',
          value: st?.search || '',
          'aria-label': `Search ${row.title}`,
          autocomplete: 'off',
        });
        const apply = () => {
          const cur = ensureRowState(row);
          cur.search = input.value.trim().slice(0, 120);
          cur.items = null;
          cur.hasMore = false;
          cur.nextSkip = 0;
          cur.paged = false;
          stremioRowState.set(baseKey, cur);
          renderStremioHomeRows();
        };
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            apply();
          }
        });
        input.addEventListener('blur', () => {
          if (input.value.trim() !== (st?.search || '')) apply();
        });
        wrap.appendChild(input);
      }
      return wrap;
    }

    function syncStremioRowExpanded(entry, st, row) {
      if (!entry) return;
      const expanded = Boolean(st?.expanded);
      entry.section.classList.toggle('is-expanded', expanded);
      if (entry.expandBtn) {
        entry.expandBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        entry.expandBtn.setAttribute('aria-label', `${expanded ? 'Collapse' : 'Expand'} ${row.title}`);
        entry.expandBtn.title = expanded ? 'Collapse row' : 'Expand row';
      }
      if (entry.moreBtn) {
        entry.moreBtn.classList.toggle('hidden', !(expanded && st?.hasMore));
      }
    }

    function buildStremioOutput() {
      stremioRowSections.clear();
      const sections = [];
      const failures = [];
      for (const row of rows) {
        const baseKey = rowBaseKey(row);
        const st = stremioRowState.get(baseKey);
        const key = stremioCatalogKey(row, rowExtrasFor(row));
        const res = st?.items ? { ok: true, items: st.items, hasMore: st.hasMore } : resultsByKey.get(key);
        if (!res) continue;
        if (res.ok) {
          // Hydrate the row state from a cache hit so expansion and Load more see
          // the same items/hasMore/nextSkip as the rendered section.
          if (st && !st.items && Array.isArray(res.items)) {
            st.items = res.items;
            st.hasMore = Boolean(res.hasMore);
            st.nextSkip = res.nextSkip ?? res.items.length;
            if (res.items.length > STREMIO_MAX_CATALOG_ITEMS) st.paged = true;
          }
          if (res.items.length) {
            const expandBtn = h(
              'button',
              {
                class: 'row-expand-btn icon-btn',
                type: 'button',
                'aria-expanded': 'false',
                'aria-label': `Expand ${row.title}`,
                title: 'Expand row',
              },
              icon('chevronRight', 18),
            );
            const section = rowSection(row.title, res.items, {
              renderItem: (item) => stremioHomeCard({ ...item, addonBase: row.addon.base }),
              titleAction: expandBtn,
            });
            const controls = rowControls(row);
            if (controls) section.querySelector('.row-head')?.appendChild(controls);
            const entry = {
              section,
              track: section.querySelector('.row-track'),
              moreBtn: null,
              statusEl: null,
              expandBtn,
            };
            if (res.hasMore) {
              const moreBtn = h(
                'button',
                { class: 'btn btn-ghost btn-sm row-stremio-more hidden', type: 'button' },
                'Load more',
              );
              moreBtn.addEventListener('click', () => loadMoreStremioRow(row));
              section.appendChild(moreBtn);
              entry.moreBtn = moreBtn;
            }
            expandBtn.addEventListener('click', () => {
              const cur = ensureRowState(row);
              cur.expanded = !cur.expanded;
              syncStremioRowExpanded(entry, cur, row);
              entry.track?.dispatchEvent(new Event('scroll'));
            });
            stremioRowSections.set(baseKey, entry);
            syncStremioRowExpanded(entry, st || ensureRowState(row), row);
            sections.push(section);
          }
        } else if (!res.aborted) {
          failures.push(`${row.addon.name}: ${res.error || 'catalog failed'}`);
        }
      }
      return { sections, failures };
    }

    loadMoreResumeFn = loadMoreStremioRow;
    async function loadMoreStremioRow(row) {
      const baseKey = rowBaseKey(row);
      const st = stremioRowState.get(baseKey);
      if (!st || st.busy || !st.hasMore) return;
      if (!pageVisible) {
        deferredLoadMoreRow = row;
        return;
      }
      st.busy = true;
      const entry = stremioRowSections.get(baseKey);
      if (entry?.statusEl) {
        entry.statusEl.remove();
        entry.statusEl = null;
      }
      if (entry?.moreBtn) {
        entry.moreBtn.disabled = true;
        entry.moreBtn.textContent = 'Loading…';
      }
      // Per-load controller chained to view+reload signals with cleanup on
      // settle (anySignal's fallback would accumulate listeners on reloadAc).
      const mine = new AbortController();
      mine.row = row;
      loadMoreAc = mine;
      const chainAbort = () => mine.abort();
      for (const parent of [ac.signal, reloadAc.signal]) {
        if (parent.aborted) mine.abort();
        else parent.addEventListener?.('abort', chainAbort, { once: true });
      }
      const unchain = () => {
        for (const parent of [ac.signal, reloadAc.signal]) {
          try { parent.removeEventListener?.('abort', chainAbort); } catch { /* ignore */ }
        }
        if (loadMoreAc === mine) loadMoreAc = null;
      };
      try {
        const res = await fetchCatalogPage(row.addon, row.catalog, {
          signal: mine.signal,
          extras: { genre: st.genre || '', search: st.search || '', skip: st.nextSkip || 0 },
        });
        if (disposed || reloadAc.signal.aborted) return;
        if (!res.ok) {
          if (!res.aborted) {
            const current = stremioRowSections.get(baseKey);
            if (current) {
              const statusEl = h('p', { class: 'form-hint row-stremio-more-error' }, res.error || 'Could not load more.');
              current.section.appendChild(statusEl);
              current.statusEl = statusEl;
            }
          }
          return;
        }
        const seenKeys = new Set((st.items || []).map((i) => i.key));
        const fresh = res.items.filter((i) => !seenKeys.has(i.key));
        st.items = [...(st.items || []), ...fresh];
        st.hasMore = Boolean(res.hasMore);
        st.nextSkip = res.nextSkip ?? (st.nextSkip || 0) + res.items.length;
        st.paged = true;
        const key = stremioCatalogKey(row, rowExtrasFor(row));
        stremioCatalogCache.set(key, { ok: true, items: st.items, hasMore: st.hasMore, nextSkip: st.nextSkip });
        // Append cards in place so the expanded row keeps its page/row scroll
        // position and expansion state instead of rebuilding the host.
        const current = stremioRowSections.get(baseKey);
        if (current?.track) {
          for (const item of fresh) {
            current.track.appendChild(stremioHomeCard({ ...item, addonBase: row.addon.base }));
          }
          if (fresh.length) current.track.dispatchEvent(new Event('scroll'));
          if (current.statusEl) {
            current.statusEl.remove();
            current.statusEl = null;
          }
          syncStremioRowExpanded(current, st, row);
        } else {
          paintStremioOutput();
        }
      } finally {
        unchain();
        st.busy = false;
        const entry2 = stremioRowSections.get(baseKey);
        if (entry2?.moreBtn) {
          entry2.moreBtn.disabled = false;
          entry2.moreBtn.textContent = 'Load more';
        }
        if (entry2) syncStremioRowExpanded(entry2, st, row);
      }
    }

    function paintStremioOutput() {
      const { sections, failures } = buildStremioOutput();
      closeMenuSelects();
      stremioHost.replaceChildren(...sections);
      stremioRowsActive = sections.length > 0;
      if (failures.length) {
        const suffix = sections.length ? '' : ' Showing the TMDB catalog instead.';
        setStremioNote(`Some Stremio catalogs could not load — ${failures.slice(0, 3).join('; ')}.${suffix}`);
      } else if (!sections.length) {
        setStremioNote('Stremio addons returned no catalog items. Showing the TMDB catalog instead.');
      } else {
        setStremioNote('');
      }
      if (!stremioRowsActive) loadDefaultHome();
    }

    if (!fetchRows.length) {
      paintStremioOutput();
      return;
    }

    const cachedOutput = buildStremioOutput();
    if (cachedOutput.sections.length) {
      stremioHost.replaceChildren(...cachedOutput.sections);
      setStremioNote('');
    } else {
      stremioHost.replaceChildren(loadingEl('Loading Stremio catalogs…'));
      setStremioNote('');
    }

    if (!pageVisible) {
      deferredStremioRows = true;
      return;
    }
    stremioFetchAc = reloadAc;
    (async () => {
      try {
        const results = await mapLimit(
          fetchRows,
          STREMIO_CATALOG_FETCH_CONCURRENCY,
          async (row) => ({ row, ...(await fetchRowCatalog(row, signal)) }),
          signal,
        );
        if (disposed || reloadAc.signal.aborted) return;
        for (const { row, key, res } of results) {
          if (!res) continue;
          if (res.ok) {
            const st = stremioRowState.get(rowBaseKey(row));
            if (st?.paged) {
              // Never overwrite a Load-more-accumulated page with page 1.
              const cumulative = { ok: true, items: st.items, hasMore: st.hasMore, nextSkip: st.nextSkip };
              stremioCatalogCache.set(key, cumulative);
              resultsByKey.set(key, cumulative);
            } else {
              stremioCatalogCache.set(key, res);
              resultsByKey.set(key, res);
            }
            // Fresh pages replace cache-hydrated first pages, but never truncate
            // a row the viewer already paged with Load more.
            if (st && !st.paged) {
              st.items = res.items;
              st.hasMore = Boolean(res.hasMore);
              st.nextSkip = res.nextSkip ?? res.items.length;
            }
          } else if (res.aborted) {
            // View/prefs teardown owns aborts; a timeout on a cached row keeps the cached page.
          } else if (cachedResults.has(key)) {
            console.warn(`[stremio] catalog refresh failed for ${row.addon.name}`, res.error);
          } else {
            resultsByKey.set(key, res);
          }
        }
        paintStremioOutput();
      } finally {
        if (stremioFetchAc === reloadAc) stremioFetchAc = null;
      }
    })();
  }

  ensureRoot();
  renderStremioHomeRows();

  return () => {
    disposed = true;
    ac.abort();
    if (prefetch) prefetch.abort();
    if (stremioReloadAc) stremioReloadAc.abort();
    if (stremioHomePrefsHandler) {
      window.removeEventListener('rr:prefs-changed', stremioHomePrefsHandler);
      stremioHomePrefsHandler = null;
    }
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onHomeVisibility);
    if (billboardCleanup) {
      billboardCleanup();
      billboardCleanup = null;
    }
  };
}

/* ---------------------------------- browse ---------------------------------- */

const SORT_OPTIONS = [
  ['popular', 'Most popular'],
  ['rating', 'Top rated'],
  ['newest', 'Recently added'],
  ['release', 'Newest releases'],
  ['title', 'A to Z'],
];
const SORT_KEYS = new Set(SORT_OPTIONS.map(([value]) => value));

const BROWSE_SECTIONS = {
  movie: { noun: 'Movies', basePath: '/movies', sub: 'Every film in the library, ready to play.' },
  series: { noun: 'Series', basePath: '/series', sub: 'Every series in the library, season by season.' },
  anime: { noun: 'Anime', basePath: '/anime', sub: 'Anime series and films from the library, ready to play.' },
};

export function browseView(el, ctx, params = {}) {
  const type = BROWSE_SECTIONS[params.type] ? params.type : 'movie';
  const section = BROWSE_SECTIONS[type];
  const noun = section.noun;
  const basePath = section.basePath;
  const initialPage = (() => {
    const n = Number(params.page);
    return Number.isInteger(n) && n >= 1 && n <= 10000 ? n : 1;
  })();
  const state = {
    genre: String(params.genre || '').trim(),
    sort: SORT_KEYS.has(params.sort) ? params.sort : 'popular',
    page: initialPage,
    pages: 1,
  };
  let disposed = false;
  let reqSeq = 0;
  let currentAc = null;
  const genresAc = new AbortController();
  let genreData = [];

  ctx.setSearchInput('');

  const chipRow = h('div', { class: 'chips', role: 'group', 'aria-label': 'Filter by genre' });
  const countEl = h('span', { class: 'result-count' });
  const sortSelect = h(
    'select',
    { class: 'select', 'aria-label': 'Sort titles' },
    SORT_OPTIONS.map(([value, label]) => h('option', { value, selected: value === state.sort }, label)),
  );
  const grid = h('div', { class: 'grid grid-cards' });
  const moreWrap = h('div', { class: 'load-more' });

  const pageRoot = h(
    'div',
    { class: 'page page-browse' },
    h(
      'div',
      { class: 'page-head' },
      h('h1', { class: 'page-title' }, noun),
      h('p', { class: 'page-sub' }, section.sub),
    ),
    h(
      'div',
      { class: 'browse-controls' },
      chipRow,
      h('div', { class: 'browse-sort' }, countEl, sortSelect),
    ),
    grid,
    moreWrap,
  );
  mountKids(el, pageRoot);
  mountKids(grid, loadingEl('Loading titles…'));

  function syncUrl() {
    const sp = new URLSearchParams();
    if (state.genre) sp.set('genre', state.genre);
    if (state.sort !== 'popular') sp.set('sort', state.sort);
    if (state.page > 1) sp.set('page', String(state.page));
    const query = sp.toString();
    ctx.setUrl(`${basePath}${query ? `?${query}` : ''}`);
  }

  function selectGenre(name) {
    if (state.genre === name) return;
    state.genre = name;
    state.page = 1;
    renderChips();
    syncUrl();
    load(true);
  }

  function renderChips() {
    const list = [{ name: '', label: 'All', count: null }].concat(
      genreData.map((g) => ({ name: g.name, label: g.name, count: g.count })),
    );
    if (state.genre && !genreData.some((g) => g.name === state.genre)) {
      list.push({ name: state.genre, label: state.genre, count: null });
    }
    const btns = list.map((g) =>
      h(
        'button',
        {
          class: `chip ${state.genre === g.name ? 'is-active' : ''}`,
          type: 'button',
          'aria-pressed': state.genre === g.name ? 'true' : 'false',
          onclick: () => selectGenre(g.name),
        },
        g.label,
        g.count !== null ? h('span', { class: 'chip-count' }, String(g.count)) : null,
      ),
    );
    chipRow.replaceChildren(...btns);
  }

  function renderMore() {
    if (state.page < state.pages) {
      moreWrap.replaceChildren(
        h(
          'button',
          {
            class: 'btn btn-ghost',
            type: 'button',
            onclick: () => {
              load(false, state.page + 1); // advance only on success (M7)
            },
          },
          'Load more',
        ),
      );
    } else {
      moreWrap.replaceChildren();
    }
  }

  async function load(reset, targetPage = null) {
    if (reset) state.page = targetPage ?? 1;
    else if (targetPage !== null && targetPage !== undefined) state.page = targetPage;
    const seq = ++reqSeq;
    if (currentAc) currentAc.abort();
    const ac = new AbortController();
    currentAc = ac;
    if (reset) {
      mountKids(grid, loadingEl('Loading titles…'));
      moreWrap.replaceChildren();
    } else {
      const btn = moreWrap.querySelector('button');
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Loading…';
      }
    }
    try {
      const data = await api.titles(
        { type, genre: state.genre, sort: state.sort, page: state.page, perPage: 30 },
        ac.signal,
      );
      if (disposed || seq !== reqSeq) return;
      state.page = data.page;
      state.pages = data.pages;
      syncUrl();
      countEl.textContent = `${data.total} title${data.total === 1 ? '' : 's'}`;
      const cards = data.items.map((it) => cardEl(it));
      if (reset) {
        if (!cards.length) {
          if (state.genre) {
            mountKids(
              grid,
              emptyEl('Nothing matches those filters', 'Try another genre, or clear the filter.', [
                h('button', { class: 'btn btn-primary', type: 'button', onclick: () => selectGenre('') }, 'Show all'),
              ]),
            );
          } else {
            mountKids(
              grid,
              emptyEl(
                `No ${noun.toLowerCase()} yet`,
                'This section fills up after its TMDB collections sync. Open Admin → Catalog → Sync, or check back once metadata is configured.',
                [h('a', { class: 'btn btn-primary', href: '/', 'data-link': '' }, 'Go home')],
              ),
            );
          }
        } else {
          mountKids(grid, cards);
        }
      } else if (cards.length) {
        grid.append(...cards);
      }
      renderMore();
    } catch (err) {
      if (disposed || seq !== reqSeq || err?.name === 'AbortError') return;
      if (reset) {
        mountKids(
          grid,
          errorEl('Could not load titles', err.message, () => {
            load(true);
          }),
        );
      } else {
        toast(err.message || 'Could not load more titles.', 'error');
        state.page = Math.max(1, state.page - 1); // retry the failed page, don't skip it (M7)
        renderMore();
      }
    }
  }

  sortSelect.addEventListener('change', () => {
    state.sort = SORT_KEYS.has(sortSelect.value) ? sortSelect.value : 'popular';
    state.page = 1;
    syncUrl();
    load(true);
  });

  (async () => {
    const [genresRes] = await Promise.allSettled([api.genres(type, genresAc.signal), load(true, initialPage)]);
    if (disposed) return;
    genreData = genresRes.status === 'fulfilled' ? genresRes.value.genres || [] : [];
    renderChips();
  })();

  return () => {
    disposed = true;
    genresAc.abort();
    if (currentAc) currentAc.abort();
  };
}

/* ---------------------------------- search ---------------------------------- */

export function searchView(el, ctx, params = {}) {
  const q = String(params.q || '').trim();
  ctx.setSearchInput(q);
  const ac = new AbortController();
  let disposed = false;

  const headTitle = q ? `Results for “${q}”` : 'Search';
  const headSub = h(
    'p',
    { class: 'page-sub' },
    q ? '' : 'Find a movie or series by name — or jump into what is popular right now.',
  );
  const gridHost = h('div', { class: 'grid grid-cards' });

  mountKids(
    el,
    h(
      'div',
      { class: 'page page-search' },
      h('div', { class: 'page-head' }, h('h1', { class: 'page-title' }, headTitle), headSub),
      h('h2', { class: 'section-title' }, q ? 'Results' : 'Popular right now'),
      gridHost,
    ),
  );
  mountKids(gridHost, loadingEl(q ? 'Searching…' : 'Loading popular titles…'));

  function isEmptyMessage() {
    return emptyEl(
      q ? `No matches for “${q}”` : 'Nothing in the library yet',
      q ? 'Check the spelling or try a shorter title.' : 'Seed the catalog or add titles from the admin panel.',
      [
        h('a', { class: 'btn btn-primary', href: '/movies', 'data-link': '' }, 'Browse movies'),
        h('a', { class: 'btn btn-ghost', href: '/series', 'data-link': '' }, 'Browse series'),
      ],
    );
  }

  (async () => {
    try {
      const items = q
        ? (await api.search(q, ac.signal)).items || []
        : (await api.titles({ sort: 'popular', perPage: 24 }, ac.signal)).items || [];
      if (disposed) return;
      if (!items.length) {
        mountKids(gridHost, isEmptyMessage());
        return;
      }
      if (q) headSub.textContent = `${items.length} result${items.length === 1 ? '' : 's'}`;
      mountKids(gridHost, items.map((it) => cardEl(it)));
    } catch (err) {
      if (disposed || err?.name === 'AbortError') return;
      mountKids(
        gridHost,
        errorEl('Search failed', err.message, () => {
          ctx.navigate(location.pathname + location.search);
        }),
      );
    }
  })();

  return () => {
    disposed = true;
    ac.abort();
  };
}

/* ---------------------------------- detail ---------------------------------- */

const EPISODE_PREVIEW_COUNT = 10;

/** Rich cast (`castMembers` with id/character/low-quality face) with a fallback
 *  to the legacy name-only `cast` list from older payloads/rows. */
function normalizeCastMembers(detail) {
  const rich = Array.isArray(detail?.castMembers) ? detail.castMembers : [];
  if (rich.length) {
    return rich
      .map((m) => ({
        id: Number.isSafeInteger(Number(m?.id)) && Number(m.id) > 0 ? Number(m.id) : null,
        name: String(m?.name || '').trim(),
        character: String(m?.character || '').trim(),
        profile: typeof m?.profile === 'string' && m.profile ? m.profile : null,
      }))
      .filter((m) => m.name);
  }
  const names = Array.isArray(detail?.cast) ? detail.cast : [];
  return names
    .map((name) => ({ id: null, name: String(name || '').trim(), character: '', profile: null }))
    .filter((m) => m.name);
}

function castInitialsEl(name, className = 'cast-initials') {
  return h('span', { class: className, 'aria-hidden': 'true' }, personInitials(name));
}

function castCard(member) {
  const face = member.profile
    ? h('img', {
        class: 'cast-img',
        src: member.profile,
        alt: '',
        loading: 'lazy',
        decoding: 'async',
        width: 72,
        height: 72,
        onerror: (e) => {
          e.currentTarget.replaceWith(castInitialsEl(member.name));
        },
      })
    : castInitialsEl(member.name);
  const body = [
    h('span', { class: 'cast-face' }, face),
    h('span', { class: 'cast-name' }, member.name),
    member.character ? h('span', { class: 'cast-character' }, member.character) : null,
  ];
  if (member.id) {
    return h('a', { class: 'cast-card', href: personHref(member.id), 'data-link': '', title: member.name }, body);
  }
  return h('div', { class: 'cast-card is-static' }, body);
}

/* Person payloads are cached in localStorage for instant paints on revisit;
 * the server DB/TMDB response remains authoritative and revalidates in the
 * background (painted cache wins only when the refetch fails). */
const PERSON_CACHE_PREFIX = 'rr_person_v1:';
const PERSON_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function readPersonCache(id) {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(PERSON_CACHE_PREFIX + id);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.person || !Array.isArray(parsed.person.filmography)) return null;
    if (!Number.isFinite(Number(parsed.at)) || Date.now() - Number(parsed.at) >= PERSON_CACHE_TTL_MS) return null;
    return parsed.person;
  } catch {
    return null;
  }
}

function writePersonCache(id, person) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(PERSON_CACHE_PREFIX + id, JSON.stringify({ at: Date.now(), person }));
  } catch {
    /* storage full/blocked: cache is best-effort */
  }
}

export function detailView(el, ctx, params = {}) {
  const slug = String(params.slug || '');
  const ac = new AbortController();
  let disposed = false;
  let menuCleanup = null;
  ctx.setSearchInput('');
  mountKids(el, loadingEl('Loading title…'));

  (async () => {
    let detail;
    try {
      await waitForProgressWrites();
      if (disposed) return;
      detail = await api.title(slug, ac.signal);
    } catch (err) {
      if (disposed || err?.name === 'AbortError') return;
      if (err?.status === 404) {
        mountKids(el, notFoundEl('Title not found', 'That title is not in the library (yet).'));
      } else {
        mountKids(
          el,
          errorEl('Could not load this title', err.message, () => ctx.navigate(location.pathname)),
        );
      }
      return;
    }
    if (disposed) return;
    ctx.setTitle(detail.title);
    renderDetail(el, ctx, detail, () => disposed, ac.signal, (fn) => {
      if (disposed) fn();
      else menuCleanup = fn;
    });
  })();

  return () => {
    disposed = true;
    ac.abort();
    if (menuCleanup) {
      menuCleanup();
      menuCleanup = null;
    }
  };
}

function renderDetail(el, ctx, detail, isDisposed, signal = undefined, registerCleanup = null) {
  const isSeries = detail.type === 'series';
  const target = watchTargetFor(detail);
  const primaryHref = watchHref(detail, target.season, target.episode);
  const seasonCount =
    (detail.seasons || []).filter((s) => s.episodeCount > 0).length ||
    detail.seasonsCount ||
    (isSeries ? 1 : 0);

  const metaBits = [];
  if (detail.year) metaBits.push(String(detail.year));
  if (isSeries) metaBits.push(`${seasonCount} season${seasonCount === 1 ? '' : 's'}`);
  else if (detail.runtime) metaBits.push(fmtRuntime(detail.runtime));
  if (detail.rating) {
    metaBits.push(
      `★ ${fmtRating(detail.rating)}${detail.votes ? ` (${Number(detail.votes).toLocaleString()})` : ''}`,
    );
  }
  if (detail.status && !['Released', 'Ended', 'Returning Series'].includes(detail.status)) {
    metaBits.push(detail.status);
  }
  const castMembers = normalizeCastMembers(detail);
  const castSection = castMembers.length
    ? h(
        'div',
        { class: 'detail-cast' },
        h('span', { class: 'detail-cast-label' }, 'Cast'),
        h(
          'div',
          { class: 'cast-list', tabindex: 0, role: 'region', 'aria-label': 'Cast, scroll horizontally' },
          castMembers.map((member) => castCard(member)),
        ),
      )
    : null;

  /* ------------------------------- primary actions ------------------------------- */

  const watchBtn = h(
    'a',
    { class: 'btn btn-primary btn-lg', href: primaryHref, 'data-link': '' },
    icon('play', 20),
    target.label,
  );

  const restart = isSeries ? resumeTarget(detail) : null;
  const firstSeason = (detail.seasons || []).find((s) => s.episodeCount > 0 && s.season > 0) ||
    (detail.seasons || []).find((s) => s.episodeCount > 0) ||
    (detail.seasons || [])[0];
  const restartHref = firstSeason ? watchHref(detail, firstSeason.season, 1) : null;
  const restartBtn =
    restart && restartHref && restartHref !== primaryHref
      ? h(
          'a',
          { class: 'btn btn-ghost btn-lg', href: restartHref, 'data-link': '' },
          icon('refresh', 20),
          'Start over',
        )
      : null;

  let inList = Boolean(detail.inWatchlist);
  const listBtn = h('button', {
    class: 'btn btn-ghost btn-lg',
    type: 'button',
    'aria-pressed': inList ? 'true' : 'false',
  });
  function paintListBtn() {
    listBtn.replaceChildren(icon(inList ? 'check' : 'plus', 20), inList ? 'In My List' : 'My List');
    listBtn.setAttribute('aria-pressed', inList ? 'true' : 'false');
  }
  paintListBtn();
  listBtn.addEventListener('click', async () => {
    if (listBtn.disabled) return;
    listBtn.disabled = true;
    try {
      const res = await api.toggleWatchlist(detail.id);
      if (isDisposed()) return;
      inList = Boolean(res.inWatchlist);
      paintListBtn();
      toast(
        inList ? `Added “${detail.title}” to My List.` : `Removed “${detail.title}” from My List.`,
        'ok',
      );
    } catch (err) {
      if (isDisposed() || err?.name === 'AbortError') return;
      toast(err.message || 'Could not update My List.', 'error');
    } finally {
      listBtn.disabled = false;
    }
  });

  const trailerBtn = detail.trailerKey
    ? h(
        'button',
        {
          class: 'btn btn-ghost btn-lg',
          type: 'button',
          onclick: () => openTrailerModal(detail.title, detail.trailerKey),
        },
        icon('film', 20),
        'Trailer',
      )
    : null;

  const reportBtn = h(
    'button',
    {
      class: 'btn btn-ghost btn-lg',
      type: 'button',
      onclick: () =>
        openReportModal({
          titleId: detail.id,
          title: detail.title,
          season: isSeries ? target.season : null,
          episode: isSeries ? target.episode : null,
        }),
    },
    icon('alert', 20),
    'Report',
  );

  const hero = h(
    'section',
    { class: 'detail-hero' },
    h('img', {
      class: 'detail-backdrop',
      src: detail.backdrop || detail.poster,
      alt: '',
      decoding: 'async',
      fetchpriority: 'high',
    }),
    h('div', { class: 'detail-shade' }),
    h(
      'div',
      { class: 'detail-hero-inner' },
      h(
        'div',
        { class: 'detail-poster' },
        h('img', { src: detail.poster, alt: `${detail.title} poster`, width: 300, height: 450, loading: 'lazy', decoding: 'async' }),
      ),
      h(
        'div',
        { class: 'detail-info' },
        h(
          'div',
          { class: 'detail-badges' },
          h('span', { class: 'badge badge-accent' }, isSeries ? 'Series' : 'Film'),
          detail.originalTitle && detail.originalTitle !== detail.title
            ? h('span', { class: 'detail-original' }, detail.originalTitle)
            : null,
        ),
        h('h1', { class: 'detail-title' }, detail.title),
        detail.tagline ? h('p', { class: 'detail-tagline' }, detail.tagline) : null,
        metaBits.length ? h('div', { class: 'detail-meta' }, metaBits.join(' · ')) : null,
        detail.genres?.length
          ? h(
              'div',
              { class: 'detail-genres' },
              detail.genres.map((g) =>
                h(
                  'a',
                  {
                    class: 'chip chip-sm',
                    href: `/${isSeries ? 'series' : 'movies'}?genre=${encodeURIComponent(g)}`,
                    'data-link': '',
                  },
                  g,
                ),
              ),
            )
          : null,
        h('p', { class: 'detail-overview' }, detail.overview || 'No overview yet.'),
        castSection,
        h(
          'div',
          { class: 'detail-actions' },
          watchBtn,
          restartBtn,
          listBtn,
          trailerBtn,
          reportBtn,
        ),
      ),
    ),
  );

  const body = h('div', { class: 'detail-body' });

  if (isSeries) {
    const seriesSection = buildSeriesSection(detail, isDisposed, signal);
    if (typeof registerCleanup === 'function' && typeof seriesSection.cleanup === 'function') {
      registerCleanup(seriesSection.cleanup);
    }
    body.appendChild(seriesSection.el);
  }

  if (detail.similar?.length) {
    body.appendChild(rowSection('More like this', detail.similar));
  }

  mountKids(el, h('div', { class: 'page-detail' }, hero, body));
}

function buildSeriesSection(detail, isDisposed, signal = undefined) {
  const progress = detail.progress;
  const seasons = (detail.seasons || []).filter((s) => s.episodeCount > 0 || s.season === 0);
  let currentSeason = detail.initialSeason ?? seasons[0]?.season ?? 1;
  let episodes = currentSeason === detail.initialSeason ? detail.episodes || [] : [];
  let loadSeq = 0;
  let seasonLoadAc = null; // per-season-load abort (previous load cancelled on switch)

  const listHost = h('div', { class: 'ep-list' });
  let limitFrame = 0;
  let listResizeObserver = null;

  function clearEpisodeLimit() {
    if (limitFrame) {
      cancelAnimationFrame(limitFrame);
      limitFrame = 0;
    }
    if (!listHost.classList.contains('is-scrollable') && !listHost.style.maxHeight) return;
    listHost.classList.remove('is-scrollable');
    listHost.style.maxHeight = '';
    listHost.removeAttribute('tabindex');
    listHost.removeAttribute('role');
    listHost.removeAttribute('aria-label');
  }

  function applyEpisodeLimit() {
    limitFrame = 0;
    if (isDisposed()) return;
    const cards = listHost.querySelectorAll(':scope > .ep-card');
    if (cards.length <= EPISODE_PREVIEW_COUNT) {
      clearEpisodeLimit();
      return;
    }
    listHost.classList.add('is-scrollable');
    const lastVisible = cards[EPISODE_PREVIEW_COUNT - 1];
    const maxHeight = Math.ceil(lastVisible.offsetTop + lastVisible.offsetHeight);
    if (maxHeight > 0) listHost.style.maxHeight = `${maxHeight}px`;
    listHost.setAttribute('tabindex', '0');
    listHost.setAttribute('role', 'region');
    listHost.setAttribute('aria-label', `Episodes, showing first ${EPISODE_PREVIEW_COUNT} — scroll for more`);
  }

  function scheduleEpisodeLimit() {
    if (limitFrame) cancelAnimationFrame(limitFrame);
    limitFrame = requestAnimationFrame(applyEpisodeLimit);
  }

  if (typeof ResizeObserver !== 'undefined') {
    listResizeObserver = new ResizeObserver(scheduleEpisodeLimit);
    listResizeObserver.observe(listHost);
  }

  async function loadSeason(n) {
    if (!Number.isFinite(n)) return;
    currentSeason = n;
    const seq = ++loadSeq;
    if (n === detail.initialSeason && detail.episodes?.length) {
      episodes = detail.episodes;
      renderEpisodes();
      return;
    }
    clearEpisodeLimit();
    listHost.scrollTop = 0;
    mountKids(listHost, loadingEl('Loading episodes…'));
    // Abort the previous season fetch instead of letting parallel loads race;
    // chain the view signal manually so the listener is removed on settle.
    try { seasonLoadAc?.abort(); } catch { /* ignore */ }
    const mine = new AbortController();
    seasonLoadAc = mine;
    const onViewAbort = () => mine.abort(signal?.reason);
    if (signal?.aborted) mine.abort(signal.reason);
    else signal?.addEventListener?.('abort', onViewAbort, { once: true });
    try {
      const res = await api.season(detail.slug, n, mine.signal);
      if (isDisposed() || seq !== loadSeq) return;
      episodes = res.episodes || [];
      renderEpisodes();
    } catch (err) {
      if (isDisposed() || seq !== loadSeq) return;
      clearEpisodeLimit();
      mountKids(listHost, h('p', { class: 'form-error' }, err.message || 'Could not load that season.'));
    } finally {
      try { signal?.removeEventListener?.('abort', onViewAbort); } catch { /* ignore */ }
    }
  }

  let seasonSelect = null;
  let seasonMenu = null;
  if (seasons.length > 1) {
    seasonMenu = createMenuSelect({
      className: 'season-select',
      ariaLabel: 'Season',
      placeholder: 'Select season',
      options: seasons.map((s) => ({
        value: String(s.season),
        label: s.name || `Season ${s.season}`,
      })),
      value: String(currentSeason),
      onChange: (value) => loadSeason(Number(value)),
    });
    seasonSelect = seasonMenu.root;
  }

  function epState(ep) {
    if (!progress || progress.season !== ep.season || progress.episode !== ep.episode) {
      return { watched: false, current: false, percent: 0 };
    }
    if (progress.finished || progress.percent >= 95) {
      return { watched: true, current: false, percent: 100 };
    }
    return { watched: false, current: true, percent: progress.percent };
  }

  function epRow(ep) {
    const st = epState(ep);
    return h(
      'a',
      {
        class: `ep-card ${st.current ? 'is-current' : ''} ${st.watched ? 'is-watched' : ''}`,
        href: watchHref(detail, ep.season, ep.episode),
        'data-link': '',
        'aria-label': `${epCode(ep.season, ep.episode)} ${ep.name || ''}`,
      },
      h(
        'div',
        { class: 'ep-thumb' },
        h('img', { src: ep.still, alt: '', loading: 'lazy', decoding: 'async' }),
        h('span', { class: 'ep-play' }, icon('play', 22)),
        st.percent > 0 && !st.watched
          ? h(
              'span',
              { class: 'ep-progress' },
              h('span', { style: { width: `${Math.max(3, Math.min(100, st.percent))}%` } }),
            )
          : null,
      ),
      h(
        'div',
        { class: 'ep-info' },
        h(
          'div',
          { class: 'ep-top' },
          h('span', { class: 'ep-code' }, epCode(ep.season, ep.episode)),
          ep.runtime ? h('span', { class: 'ep-runtime' }, fmtRuntime(ep.runtime)) : null,
          ep.airDate ? h('span', { class: 'ep-air' }, fmtDate(ep.airDate)) : null,
          ep.rating ? h('span', { class: 'ep-rating' }, `★ ${fmtRating(ep.rating)}`) : null,
          st.current
            ? h(
                'span',
                { class: 'ep-tag ep-tag-resume' },
                st.percent >= 1 ? `Resume · ${Math.round(st.percent)}%` : 'Resume',
              )
            : null,
          st.watched ? h('span', { class: 'ep-tag' }, 'Watched') : null,
        ),
        h('div', { class: 'ep-name' }, ep.name || `Episode ${ep.episode}`),
        ep.overview ? h('p', { class: 'ep-overview' }, ep.overview) : null,
      ),
    );
  }

  function renderEpisodes() {
    clearEpisodeLimit();
    listHost.scrollTop = 0;
    if (!episodes.length) {
      mountKids(listHost, h('p', { class: 'muted-note' }, 'No episodes listed for this season yet.'));
      return;
    }
    mountKids(listHost, episodes.map(epRow));
    scheduleEpisodeLimit();
  }

  renderEpisodes();

  return {
    el: h(
      'section',
      { class: 'detail-section ep-section' },
      h(
        'div',
        { class: 'section-head' },
        h('h2', { class: 'section-title' }, 'Episodes'),
        seasonSelect,
      ),
      listHost,
    ),
    cleanup: () => {
      if (seasonMenu) seasonMenu.close();
      if (listResizeObserver) {
        listResizeObserver.disconnect();
        listResizeObserver = null;
      }
      if (limitFrame) {
        cancelAnimationFrame(limitFrame);
        limitFrame = 0;
      }
    },
  };
}

/* ---------------------------------- person ---------------------------------- */

export function personView(el, ctx, params = {}) {
  const id = String(params.id || '');
  const ac = new AbortController();
  let disposed = false;
  ctx.setSearchInput('');
  let painted = false;
  let paintedSig = '';
  const cached = readPersonCache(id);
  if (cached) {
    painted = true;
    paintedSig = JSON.stringify(cached);
    ctx.setTitle(cached.name);
    renderPerson(el, cached);
  } else {
    mountKids(el, loadingEl('Loading person…'));
  }

  (async () => {
    let person;
    try {
      person = await api.person(id, ac.signal);
    } catch (err) {
      if (disposed || err?.name === 'AbortError') return;
      if (painted) return;
      if (err?.status === 404) {
        mountKids(el, notFoundEl('Person not found', 'That person is not in the database (yet).'));
      } else {
        mountKids(el, errorEl('Could not load this person', err.message, () => ctx.navigate(location.pathname)));
      }
      return;
    }
    if (disposed) return;
    writePersonCache(id, person);
    if (painted && paintedSig === JSON.stringify(person)) return;
    ctx.setTitle(person.name);
    renderPerson(el, person);
  })();

  return () => {
    disposed = true;
    ac.abort();
  };
}

function renderPerson(el, person) {
  const metaBits = [];
  if (person.birthday) {
    metaBits.push(person.deathday ? `${fmtDate(person.birthday)} – ${fmtDate(person.deathday)}` : `Born ${fmtDate(person.birthday)}`);
  }
  if (person.placeOfBirth) metaBits.push(person.placeOfBirth);

  const photo = person.profile
    ? h('img', {
        class: 'person-photo-img',
        src: person.profile,
        alt: `${person.name} photo`,
        width: 185,
        height: 278,
        loading: 'lazy',
        decoding: 'async',
        onerror: (e) => {
          e.currentTarget.replaceWith(castInitialsEl(person.name, 'person-photo person-initials-lg'));
        },
      })
    : castInitialsEl(person.name, 'person-photo person-initials-lg');
  const photoWrap = h('div', { class: 'person-photo-wrap' }, photo);

  const head = h(
    'section',
    { class: 'person-head' },
    photoWrap,
    h(
      'div',
      { class: 'person-info' },
      h(
        'div',
        { class: 'person-badges' },
        person.knownForDepartment ? h('span', { class: 'badge badge-accent' }, person.knownForDepartment) : null,
      ),
      h('h1', { class: 'person-name' }, person.name),
      metaBits.length ? h('div', { class: 'person-meta' }, metaBits.join(' · ')) : null,
      h('p', { class: 'person-bio' }, person.biography || 'No biography yet.'),
    ),
  );

  const filmography = Array.isArray(person.filmography) ? person.filmography : [];
  const movies = Array.isArray(person.movies) ? person.movies : filmography.filter((i) => i.type === 'movie');
  const series = Array.isArray(person.series) ? person.series : filmography.filter((i) => i.type === 'series');
  const filmographyCard = (item) => cardEl(item, { note: item.character ? `as ${item.character}` : '' });
  const body = h(
    'div',
    { class: 'detail-body person-body' },
    movies.length ? rowSection('Movies', movies, { renderItem: filmographyCard }) : null,
    series.length ? rowSection('Series', series, { renderItem: filmographyCard }) : null,
    !movies.length && !series.length
      ? h('div', { class: 'empty-state' }, h('h2', null, 'No filmography yet'), h('p', null, 'No linked movies or series are in the library for this person.'))
      : null,
  );

  mountKids(el, h('div', { class: 'page-person' }, head, body));
}

/* ---------------------------------- watch ---------------------------------- */

export function watchView(el, ctx, params = {}) {
  const slug = String(params.slug || '');
  const reloadNavigation = isReloadNavigation();
  const ac = new AbortController();
  let disposed = false;
  let player = null;
  let playerLoading = false;
  let reportHandler = null;
  let prefsHandler = null;
  // Background tabs must not start players, embeds or addon searches: opening a watch
  // link in a new tab used to load/autoplay embeds and burn radio on Stremio probes for
  // up to the 180 s addon timeout, unseen. All of that defers until visibility returns.
  let watchPageVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
  let watchDeferredWorkPending = false;
  let watchVisibilityHandler = null;
  let watchDeferredStremio = false;
  let watchDeferredNeighbors = false;
  let watchDeferredEmbedProbe = false;
  let stremioCleanup = null;
  let prefCleanup = null;
  let seasonMenuCleanup = null;
  // pagehide runs before the player's own listener (registered later), so a final
  // unload flush can use the keepalive beacon while in-app saves stay awaitable.
  let watchPageHiding = false;
  const watchPageHideHandler = () => {
    watchPageHiding = true;
  };
  const watchPageShowHandler = () => {
    watchPageHiding = false;
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', watchPageHideHandler);
    window.addEventListener('pageshow', watchPageShowHandler);
  }
  ctx.setSearchInput('');
  mountKids(el, loadingEl('Preparing player…'));

  (async () => {
    let detail;
    try {
      await waitForProgressWrites();
      if (disposed) return;
      detail = await api.title(slug, ac.signal);
    } catch (err) {
      if (disposed || err?.name === 'AbortError') return;
      if (err?.status === 404) {
        mountKids(el, notFoundEl('Title not found', 'That title is not in the library.'));
      } else {
        mountKids(
          el,
          errorEl('Could not load the player', err.message, () => ctx.navigate(location.pathname + location.search)),
        );
      }
      return;
    }
    if (disposed) return;

    const isSeries = detail.type === 'series';
    let season = null;
    let episode = null;
    let episodes = [];
    let explicitEpisode = null;

    if (isSeries) {
      const qs = toIntParam(params.season);
      const qe = toIntParam(params.episode);
      const seasonList = detail.seasons || [];
      const firstSeason =
        seasonList.find((s) => s.episodeCount > 0 && s.season > 0) ||
        seasonList.find((s) => s.episodeCount > 0) ||
        seasonList[0];
      const baseSeason = detail.initialSeason ?? firstSeason?.season ?? 1;
      if (qs !== null && qs >= 0) {
        season = qs;
        if (qe !== null && qe >= 1) explicitEpisode = qe;
      } else {
        const t = resumeTarget(detail);
        if (t) {
          season = t.season;
          episode = t.episode;
          explicitEpisode = t.episode;
        } else {
          season = baseSeason;
        }
      }

      try {
        if (season === detail.initialSeason && detail.episodes?.length) {
          episodes = detail.episodes;
        } else {
          const res = await api.season(slug, season, ac.signal);
          episodes = res.episodes || [];
        }
      } catch (err) {
        if (err?.name === 'AbortError' || disposed) return;
        episodes = [];
      }
      if (disposed) return;
      episode = explicitEpisode ?? episodes[0]?.episode ?? null;
      if (episode !== null && !episodes.some((e) => e.episode === episode)) {
        // Explicit episode does not exist in this season — fall back to the first one.
        episode = episodes[0]?.episode ?? null;
      }
    }

    const renderSeriesPlaceholder = (heading, message) => {
      ctx.setTitle(detail.title);
      mountKids(
        el,
        h(
          'div',
          { class: 'page-watch' },
          h(
            'div',
            { class: 'watch-wrap' },
            h(
              'div',
              { class: 'watch-top' },
              h(
                'a',
                { class: 'btn btn-ghost btn-sm watch-back', href: titleHref(detail), 'data-link': '' },
                icon('arrowLeft', 18),
                h('span', null, 'Back'),
              ),
              h('div', { class: 'watch-heading' }, h('h1', { class: 'watch-title' }, heading)),
            ),
            h(
              'div',
              { class: 'watch-stage' },
              h(
                'div',
                { class: 'no-sources' },
                h('div', { class: 'no-sources-mark' }, icon('alert', 30)),
                h('h3', null, 'No episodes to play'),
                h('p', null, message),
                h(
                  'div',
                  { class: 'empty-actions' },
                  h('a', { class: 'btn btn-primary', href: titleHref(detail), 'data-link': '' }, 'Back to title'),
                ),
              ),
            ),
          ),
        ),
      );
    };

    if (isSeries && episode === null) {
      renderSeriesPlaceholder(detail.title, 'This season has no episodes listed yet. Pick another season from the title page.');
      return;
    }

    /* --------------------------------- sources --------------------------------- */

    let sourceData = { sources: [], skipped: [] };
    let sourcesError = null;
    try {
      sourceData = await api.sources(slug, isSeries ? { season, episode } : {}, ac.signal);
    } catch (err) {
      if (disposed || err?.name === 'AbortError') return;
      sourcesError = err;
    }
    if (disposed) return;

    const sources = sourcesError ? [] : sourceData.sources || [];
    const skipped = sourcesError ? [] : sourceData.skipped || [];
    let prefs = loadPrefs();
    const stremioArgs = {
      type: isSeries ? 'series' : 'movie',
      imdbId: detail.imdbId || '',
      tmdbId: detail.tmdbId || null,
      season: isSeries ? season : null,
      episode: isSeries ? episode : null,
    };
    let stremioPlan = planStremioStreams(activeStremioAddons(prefs.stremioAddons, prefs.stremioEnabled), stremioArgs);
    const stremioStatus = new Map(); // addon.url → { addon, state, count, error, timeoutSec }
    const stremioStarted = new Set(); // addon.url already requested on this view
    const stremioBatches = new Map(); // addon.url → { controller, timer }
    const deferredStremioReloads = new Set(); // addon.url queued while the tab is hidden
    const stremioSourceKey = (src) => src?.resolvedFrom || src?.url || '';
    const stremioSeenUrls = new Set(sources.map(stremioSourceKey).filter(Boolean));

    // Remember the active source per watch target so a browser reload plays it again instead
    // of snapping back to the first source. Only consulted on an actual reload navigation.
    const sourceStoreKey = watchSourceStoreKey(detail, isSeries, season, episode);
    let pendingRestore = reloadNavigation ? readStoredWatchSource(sourceStoreKey) : null;

    /* ------------------------------ prev / next episode ------------------------------ */

    let prevEp = null;
    let nextEp = null;
    const neighborLookups = [];
    if (isSeries) {
      const idx = episodes.findIndex((e) => e.episode === episode);
      if (idx > 0) prevEp = episodes[idx - 1];
      if (idx >= 0 && idx < episodes.length - 1) nextEp = episodes[idx + 1];
      if (season !== 0) {
        const seasonsWithEps = (detail.seasons || [])
          .filter((s) => s.episodeCount > 0 && s.season > 0)
          .sort((a, b) => a.season - b.season);
        if (!nextEp) {
          const later = seasonsWithEps.find((s) => s.season > season);
          if (later) neighborLookups.push({ dir: 'next', season: later.season });
        }
        if (!prevEp) {
          const earlier = [...seasonsWithEps].reverse().find((s) => s.season < season);
          if (earlier) neighborLookups.push({ dir: 'prev', season: earlier.season });
        }
      }
    }

    /* -------------------------------- start position -------------------------------- */

    const progress = detail.progress;
    let startAt = 0;
    if (progress && progress.duration > 0 && progress.percent < 95 && progress.position > 1) {
      const sameTarget = isSeries
        ? progress.season === season && progress.episode === episode
        : true;
      if (sameTarget) startAt = progress.position;
    }

    if (isSeries) ctx.setUrl(watchHref(detail, season, episode));
    const currentEpisode = isSeries ? episodes.find((e) => e.episode === episode) ?? null : null;
    const epName = currentEpisode?.name || `Episode ${episode}`;
    ctx.setTitle(isSeries ? `${detail.title} · ${epCode(season, episode)}` : detail.title);

    /* ----------------------------------- DOM ----------------------------------- */

    const backHref = titleHref(detail);
    const playerMount = h('div', { class: 'player-mount' });
    // Helper buttons, Report and the download action live under the player so they never cover embed controls.
    const embedToolsHost = h('div', { class: 'embed-tools-host' });
    const downloadHost = h('div', { class: 'download-host' });
    const reportBtn = h(
      'button',
      {
        class: 'embed-tool watch-report-btn',
        type: 'button',
        title: 'Report a problem with this source',
        'aria-label': 'Report a problem with this source',
        onclick: () => openReport(),
      },
      icon('alert', 14),
      h('span', null, 'Report'),
    );
    let underbarOpen = false;
    const underbarBody = h(
      'div',
      { class: 'watch-underbar-body hidden', id: 'watch-underbar-actions' },
      downloadHost,
      embedToolsHost,
      reportBtn,
    );
    const underbarToggle = h(
      'button',
      {
        class: 'watch-underbar-toggle',
        type: 'button',
        'aria-expanded': 'false',
        'aria-controls': 'watch-underbar-actions',
        onclick: () => {
          underbarOpen = !underbarOpen;
          syncUnderbar();
        },
      },
      h('span', null, 'More actions'),
      icon('chevronDown', 16, 'watch-underbar-chevron'),
    );
    const underBar = h('div', { class: 'watch-underbar hidden' }, underbarToggle, underbarBody);
    const playerShell = h('div', { class: 'player-shell' }, playerMount, underBar);
    let activeSourceIndex = -1;

    function persistActiveSource(source) {
      if (!source || !source.id) return;
      // While a delayed Stremio source is still being restored, don't overwrite the stored
      // target with the temporary fallback that plays in the meantime.
      if (pendingRestore && !sourceMatchesWatchRestore(source, pendingRestore)) return;
      writeStoredWatchSource(sourceStoreKey, source);
    }

    function stremioStillPending() {
      for (const entry of stremioStatus.values()) {
        if (entry.state === 'pending') return true;
      }
      return false;
    }

    function clearPendingRestoreIfSettled() {
      if (!pendingRestore || stremioStillPending()) return;
      // The player module loads lazily; keep a local-source restore until
      // buildPlayer can honor it instead of discarding it beforehand.
      if (!player && sources.some((src) => src.origin !== 'stremio' && sourceMatchesWatchRestore(src, pendingRestore))) {
        return;
      }
      pendingRestore = null;
      const active = sources[activeSourceIndex];
      if (active) writeStoredWatchSource(sourceStoreKey, active);
    }

    const openReport = () =>
      openReportModal({
        titleId: detail.id,
        title: detail.title,
        season: isSeries ? season : null,
        episode: isSeries ? episode : null,
        providerId: sources[activeSourceIndex]?.providerId || null,
      });

    const episodeLink = (ep) =>
      ep
        ? {
            label: `${epCode(ep.season, ep.episode)}${ep.name ? ` · ${ep.name}` : ''}`,
            onPlay: () => ctx.navigate(watchHref(detail, ep.season, ep.episode)),
          }
        : null;
    const navLink = (label, iconName, dir, href, title) =>
      href
        ? h(
            'a',
            { class: 'btn btn-ghost btn-sm watch-nav', href, 'data-link': '', title: title || label, 'aria-label': title || label },
            dir === 'prev' ? icon(iconName, 18) : null,
            h('span', null, label),
            dir === 'next' ? icon(iconName, 18) : null,
          )
        : h(
            'span',
            { class: 'btn btn-ghost btn-sm watch-nav is-disabled', 'aria-disabled': 'true', title: title || label },
            dir === 'prev' ? icon(iconName, 18) : null,
            h('span', null, label),
            dir === 'next' ? icon(iconName, 18) : null,
          );
    const makeNeighborNav = (dir) => {
      const ep = dir === 'prev' ? prevEp : nextEp;
      const label = dir === 'prev' ? 'Prev' : 'Next';
      const kind = dir === 'prev' ? 'Previous' : 'Next';
      return navLink(
        label,
        dir === 'prev' ? 'arrowLeft' : 'arrowRight',
        dir,
        ep ? watchHref(detail, ep.season, ep.episode) : null,
        ep ? `${kind}: ${epCode(ep.season, ep.episode)}` : `No ${kind.toLowerCase()} episode`,
      );
    };
    let prevNavEl = isSeries ? makeNeighborNav('prev') : null;
    let nextNavEl = isSeries ? makeNeighborNav('next') : null;
    const refreshNeighborNav = () => {
      if (!isSeries) return;
      const nextPrev = makeNeighborNav('prev');
      const nextNext = makeNeighborNav('next');
      prevNavEl.replaceWith(nextPrev);
      nextNavEl.replaceWith(nextNext);
      prevNavEl = nextPrev;
      nextNavEl = nextNext;
    };

    const topbar = h(
      'div',
      { class: 'watch-top' },
      h(
        'div',
        { class: 'watch-top-left' },
        h(
          'a',
          { class: 'btn btn-ghost btn-sm watch-back', href: backHref, 'data-link': '', 'aria-label': `Back to ${detail.title}` },
          icon('arrowLeft', 18),
          h('span', null, 'Back'),
        ),
        h(
          'div',
          { class: 'watch-heading' },
          h('h1', { class: 'watch-title' }, detail.title),
          h(
            'div',
            { class: 'watch-sub' },
            isSeries
              ? `${epCode(season, episode)} · ${epName}`
              : [detail.year, detail.runtime ? fmtRuntime(detail.runtime) : '', detail.rating ? `★ ${fmtRating(detail.rating)}` : '']
                  .filter(Boolean)
                  .join(' · '),
          ),
        ),
      ),
      isSeries
        ? h('div', { class: 'watch-top-right' }, prevNavEl, nextNavEl)
        : null,
    );

    /* ------------------------------ no-source panel ------------------------------ */

    function skippedListEl() {
      return skipped.length
        ? h(
            'ul',
            { class: 'skipped-list' },
            skipped.map((s) => h('li', null, h('strong', null, s.providerId), ' — ', s.reason || 'not playable in a browser')),
          )
        : null;
    }

    function emptyActions() {
      return h(
        'div',
        { class: 'empty-actions' },
        h('a', { class: 'btn btn-primary', href: backHref, 'data-link': '' }, icon('arrowLeft', 18), 'Back to title'),
        sourcesError
          ? h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => ctx.navigate(location.pathname + location.search) }, icon('refresh', 18), 'Try again')
          : null,
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: openReport }, icon('alert', 18), 'Report a problem'),
      );
    }

    function noSourcesPanel() {
      return h(
        'div',
        { class: 'no-sources' },
        h('div', { class: 'no-sources-mark' }, icon('alert', 30)),
        h('h3', null, sourcesError ? 'Could not check the sources' : 'No playable sources for this one yet'),
        h(
          'p',
          null,
          sourcesError
            ? sourcesError.message || 'The source resolver did not answer.'
            : `Nothing currently in the catalog passes the browser-playability check for this ${isSeries ? 'episode' : 'film'}. A direct MP4/HLS provider added in the admin panel will show up here once it verifies.`,
        ),
        skippedListEl(),
        emptyActions(),
      );
    }

    let pendingPanelEl = null;
    let pendingRefs = null;

    function buildPendingPanel() {
      const mark = h('div', { class: 'no-sources-mark stremio-pending-mark' }, icon('refresh', 30));
      const title = h('h3', null, 'Searching Stremio addons…');
      const text = h('p', null, '');
      pendingRefs = { mark, title, text };
      return h(
        'div',
        { class: 'no-sources stremio-pending' },
        mark,
        title,
        text,
        skippedListEl(),
        emptyActions(),
      );
    }

    /* ------------------------------- sources block ------------------------------- */

    let orderedSources = sortSources(sources, prefs);
    const rawIndexOf = (sourceId) => sources.findIndex((s) => s.id === sourceId);

    const sourceSelect = createMenuSelect({
      className: 'source-select',
      ariaLabel: 'Playback source',
      placeholder: 'Select a source',
      onChange: (sourceId) => pickSourceById(sourceId),
    });
    const favoriteBtn = h(
      'button',
      { class: 'star-btn source-fav-btn', type: 'button', 'aria-label': 'Favorite provider', disabled: true },
      icon('star', 18),
    );
    // Click-to-open popovers shared by the source preference notices and the
    // Sources help icon. Global listeners attach only while open (battery).
    function createAnchoredPopover({ wrapClass, triggerClass, noteClass, id, label, triggerContent }) {
      const trigger = h(
        'button',
        {
          class: triggerClass,
          type: 'button',
          'aria-label': label,
          'aria-haspopup': 'true',
          'aria-expanded': 'false',
          'aria-controls': id,
        },
        triggerContent,
      );
      const note = h('div', { class: `${noteClass} hidden`, id });
      const wrap = h('span', { class: wrapClass }, trigger, note);
      let open = false;
      const onDocPointer = (e) => {
        if (!wrap.contains(e.target)) close();
      };
      const onDocKey = (e) => {
        if (e.key !== 'Escape') return;
        close();
        trigger.focus();
      };
      const onViewport = () => close();
      function close() {
        if (!open) return;
        open = false;
        note.classList.add('hidden');
        trigger.setAttribute('aria-expanded', 'false');
        document.removeEventListener('pointerdown', onDocPointer, true);
        document.removeEventListener('keydown', onDocKey, true);
        window.removeEventListener('resize', onViewport);
        window.removeEventListener('scroll', onViewport, true);
      }
      function openPopover() {
        if (open) return;
        open = true;
        note.classList.remove('hidden');
        trigger.setAttribute('aria-expanded', 'true');
        const rect = trigger.getBoundingClientRect();
        const popRect = note.getBoundingClientRect();
        const margin = 8;
        let left = rect.left;
        if (left + popRect.width > window.innerWidth - margin) left = window.innerWidth - margin - popRect.width;
        left = Math.max(margin, left);
        let top = rect.bottom + 6;
        if (top + popRect.height > window.innerHeight - margin && rect.top - popRect.height - 6 >= margin) {
          top = rect.top - popRect.height - 6;
        }
        note.style.left = `${Math.round(left)}px`;
        note.style.top = `${Math.round(top)}px`;
        document.addEventListener('pointerdown', onDocPointer, true);
        document.addEventListener('keydown', onDocKey, true);
        window.addEventListener('resize', onViewport);
        window.addEventListener('scroll', onViewport, { capture: true, passive: true });
      }
      trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        if (open) close();
        else openPopover();
      });
      return { wrap, trigger, note, close };
    }

    const sourceMeta = h('div', { class: 'source-meta' });
    const prefPopover = createAnchoredPopover({
      wrapClass: 'source-pref-wrap hidden',
      triggerClass: 'source-pref-trigger',
      noteClass: 'source-pref-note',
      id: 'source-pref-note',
      label: 'Source preference notices',
      triggerContent: h('span', { 'aria-hidden': 'true' }, '!'),
    });
    const prefTrigger = prefPopover.trigger;
    const prefNote = prefPopover.note;
    const prefWrap = prefPopover.wrap;
    const sourcesInfo = createAnchoredPopover({
      wrapClass: 'source-info-wrap hidden',
      triggerClass: 'source-info-trigger',
      noteClass: 'source-info-note',
      id: 'source-info-note',
      label: 'About sources',
      triggerContent: icon('info', 13),
    });
    const localSourceRow = h('div', { class: 'source-select-row source-local-row' }, sourceSelect.root, favoriteBtn);
    const stremioStatusHost = h('div', { class: 'stremio-status hidden', role: 'status', 'aria-live': 'polite' });
    const stremioSelects = new Map(); // providerId -> menu-select api
    const sourcePicker = h(
      'div',
      { class: 'source-picker' },
      localSourceRow,
      stremioStatusHost,
      sourceMeta,
    );

    prefCleanup = () => {
      prefPopover.close();
      sourcesInfo.close();
      sourceSelect.close();
      for (const menu of stremioSelects.values()) menu.close();
    };

    function paintSourcesInfo() {
      if (!sources.length) {
        sourcesInfo.note.textContent = '';
        sourcesInfo.wrap.classList.add('hidden');
        sourcesInfo.close();
        return;
      }
      const hasEmbed = sources.some((s) => s.mode === 'embed');
      const hasDirect = sources.some((s) => s.mode === 'direct');
      const hasStremio = sources.some((s) => s.origin === 'stremio');
      let text;
      if (hasEmbed) {
        text = hasDirect
          ? 'Direct sources passed the playability check; embeds load in your browser. Captcha checks can be solved in-frame or in a new tab. Favorites load first.'
          : 'Embeds load in your browser from third-party providers. Captcha checks can be solved in-frame or in a new tab. Favorites load first.';
      } else if (hasStremio) {
        text = 'Direct sources and browser-fetched Stremio links are prepared for playback. Favorites load first.';
      } else {
        text = 'Every direct source passed the browser-playability check. Favorites load first.';
      }
      sourcesInfo.note.textContent = text;
      sourcesInfo.wrap.classList.remove('hidden');
    }

    function syncUnderbar() {
      const active = sources[activeSourceIndex] || null;
      const target = downloadFileTarget(active);
      if (target) {
        const filename = downloadFileName({
          title: detail.title,
          year: detail.year,
          season: isSeries ? season : null,
          episode: isSeries ? episode : null,
          ext: target.ext,
        });
        const href = /^\/api\/proxy\?/i.test(target.href)
          ? `${target.href}&fn=${encodeURIComponent(filename)}`
          : target.href;
        downloadHost.replaceChildren(
          h(
            'a',
            {
              class: 'btn btn-ghost btn-sm download-btn',
              href,
              download: filename,
              title: `Download ${filename}`,
              'aria-label': `Download ${filename}`,
            },
            icon('download', 16),
            h('span', null, 'Download'),
          ),
        );
      } else {
        downloadHost.replaceChildren();
      }
      if (!active) underbarOpen = false;
      const showBody = Boolean(active && underbarOpen);
      underBar.classList.toggle('hidden', !active);
      underBar.classList.toggle('is-open', showBody);
      underbarToggle.setAttribute('aria-expanded', showBody ? 'true' : 'false');
      underbarBody.classList.toggle('hidden', !showBody);
    }

    function pickSourceById(sourceId) {
      const idx = rawIndexOf(sourceId);
      if (idx < 0) return;
      pendingRestore = null;
      activeSourceIndex = idx;
      if (player) player.selectSource(idx, { gesture: true });
      else ensurePlayer();
      paintSourceMeta();
    }

    function syncSourceMenus(active) {
      sourceSelect.setValue(active && active.origin !== 'stremio' ? active.id : null);
      for (const [pid, menu] of stremioSelects) {
        menu.setValue(active && active.origin === 'stremio' && active.providerId === pid ? active.id : null);
      }
    }

    function paintSourceMeta() {
      prefPopover.close();
      const active = sources[activeSourceIndex] || null;
      const activeLocal = active && active.origin !== 'stremio';
      if (!activeLocal) {
        favoriteBtn.disabled = true;
        favoriteBtn.classList.remove('is-fav');
        favoriteBtn.setAttribute('aria-pressed', 'false');
        favoriteBtn.title = 'Mark provider as favorite';
      } else {
        const favorite = prefs.favoriteProviders.includes(String(active.providerId || '').toLowerCase());
        favoriteBtn.disabled = false;
        favoriteBtn.classList.toggle('is-fav', favorite);
        favoriteBtn.setAttribute('aria-pressed', favorite ? 'true' : 'false');
        favoriteBtn.setAttribute(
          'aria-label',
          `${favorite ? 'Remove' : 'Add'} ${active.providerName} ${favorite ? 'from' : 'to'} favorites`,
        );
        favoriteBtn.title = favorite ? 'Favorite provider — loads first' : 'Mark provider as favorite';
      }
      if (!active) {
        sourceMeta.replaceChildren();
      } else {
        const badges = [
          h(
            'span',
            { class: `badge ${active.mode === 'embed' ? 'badge-soft' : 'badge-ok'}` },
            active.mode === 'embed' ? 'Embed' : String(active.kind || 'direct').toUpperCase(),
          ),
        ];
        if (active.quality) badges.push(h('span', { class: 'badge' }, active.quality === 'Auto' ? 'Auto quality' : active.quality));
        if (active.language) badges.push(h('span', { class: 'badge' }, languageLabel(active.language)));
        const subs = subtitleLanguageSummary(active);
        if (subs) badges.push(h('span', { class: 'badge badge-soft' }, `Subs ${subs}`));
        const probe = active.mode === 'embed' ? active.embedProbe : null;
        if (probe?.frameBlocked) {
          badges.push(h('span', { class: 'badge badge-warn' }, probe.waf?.captcha ? 'Check blocks embedding' : 'Blocks embedding'));
        } else if (probe?.waf) {
          badges.push(h('span', { class: 'badge badge-warn' }, probe.waf.label));
        } else if (probe?.status === 'challenge' || probe?.status === 'captcha') {
          badges.push(h('span', { class: 'badge badge-warn' }, 'Verification check'));
        } else if (probe?.status === 'http_error') {
          badges.push(h('span', { class: 'badge badge-warn' }, `HTTP ${probe.httpStatus ?? 'error'}`));
        }
        const notes = preferenceNotes(sources, prefs, active);
        prefNote.replaceChildren(...notes.map((note) => h('p', null, note)));
        prefTrigger.title = notes.join('\n');
        prefWrap.classList.toggle('hidden', notes.length === 0);
        if (notes.length) badges.push(prefWrap);
        sourceMeta.replaceChildren(...badges);
      }
      syncSourceMenus(active);
      syncUnderbar();
    }

    function rebuildSourceOptions() {
      prefs = loadPrefs();
      orderedSources = sortSources(sources, prefs);
      const localSources = orderedSources.filter((s) => s.origin !== 'stremio');
      const active = sources[activeSourceIndex] || null;
      const activeLocal = active && active.origin !== 'stremio' ? active : null;
      sourceSelect.setOptions(
        localSources.map((s) => ({
          value: s.id,
          ...sourceOptionParts(s, prefs.favoriteProviders.includes(String(s.providerId || '').toLowerCase())),
        })),
        { value: activeLocal ? activeLocal.id : null },
      );
      localSourceRow.classList.toggle('hidden', localSources.length === 0);
      renderStremioStatus();
      paintSourceMeta();
      paintSourcesInfo();
    }

    favoriteBtn.addEventListener('click', () => {
      const active = sources[activeSourceIndex];
      if (!active || active.origin === 'stremio') return;
      savePrefs({ favoriteProviders: toggleFavoriteProvider(active.providerId, loadPrefs()) });
    });

    rebuildSourceOptions();

    /* ------------------------------- Stremio addons ------------------------------- */

    function statusLineText(entry) {
      switch (entry.state) {
        case 'pending':
          return `Searching… up to ${entry.timeoutSec}s`;
        case 'ok':
          return `${entry.count} playable link${entry.count === 1 ? '' : 's'}`;
        case 'empty':
          return 'No playable links';
        case 'timeout':
          return `Timed out after ${entry.timeoutSec}s`;
        case 'cancelled':
          return 'Cancelled';
        case 'error':
        default:
          return entry.error || 'Could not load addon';
      }
    }

    function renderStremioStatus() {
      const entries = [...stremioStatus.values()];
      stremioStatusHost.classList.toggle('hidden', entries.length === 0);
      if (!entries.length) {
        stremioStatusHost.replaceChildren();
        return;
      }
      const active = sources[activeSourceIndex] || null;
      const favs = prefs.favoriteProviders;
      for (const menu of stremioSelects.values()) menu.close();
      stremioSelects.clear();
      stremioStatusHost.replaceChildren(
        h('div', { class: 'stremio-status-title' }, 'Stremio addons'),
        ...entries.map((entry) => {
          const addonName = entry.addon.name || 'Stremio addon';
          const pid = stremioProviderId(entry.addon);
          const favorite = favs.includes(pid);
          const reloading = entry.state === 'pending';
          const reloadBtn = h(
            'button',
            {
              class: `icon-btn source-addon-reload ${reloading ? 'is-busy' : ''}`.trim(),
              type: 'button',
              'aria-label': `Reload sources from ${addonName}`,
              'aria-busy': reloading ? 'true' : 'false',
              title: reloading
                ? `Reloading sources from ${addonName}`
                : `Reload sources from ${addonName}`,
            },
            icon('refresh', 16),
          );
          reloadBtn.disabled = reloading;
          reloadBtn.addEventListener('click', () => {
            if (entry.state === 'pending') return; // already reloading; don't restart the batch
            reloadStremioAddon(entry.addon.url);
          });
          const favBtn = h(
            'button',
            {
              class: `star-btn source-addon-fav ${favorite ? 'is-fav' : ''}`,
              type: 'button',
              'aria-pressed': favorite ? 'true' : 'false',
              'aria-label': `${favorite ? 'Remove' : 'Add'} ${addonName} ${favorite ? 'from' : 'to'} favorites`,
              title: favorite ? 'Favorite addon — loads first' : 'Mark addon as favorite',
            },
            icon('star', 16),
          );
          favBtn.addEventListener('click', () => {
            savePrefs({ favoriteProviders: toggleFavoriteProvider(pid, loadPrefs()) });
          });
          const addonSources = sortSources(
            sources.filter((s) => s.origin === 'stremio' && s.providerId === pid),
            prefs,
          );
          let addonSelect = null;
          if (addonSources.length) {
            addonSelect = createMenuSelect({
              className: 'source-addon-select',
              ariaLabel: `Playback source from ${addonName}`,
              placeholder: 'Select a source',
              options: addonSources.map((s) => ({
                value: s.id,
                ...sourceOptionParts(s, favorite),
              })),
              value: active && active.origin === 'stremio' && active.providerId === pid ? active.id : null,
              onChange: (sourceId) => pickSourceById(sourceId),
            });
            stremioSelects.set(pid, addonSelect);
          }
          return h(
            'div',
            { class: `stremio-status-row is-${entry.state}`, 'data-provider-id': pid },
            h(
              'div',
              { class: 'stremio-status-head' },
              h('span', { class: 'stremio-status-dot', 'aria-hidden': 'true' }),
              h('span', { class: 'stremio-status-name' }, addonName),
              h('div', { class: 'source-addon-actions' }, reloadBtn, favBtn),
              h('span', { class: 'stremio-status-text' }, statusLineText(entry)),
            ),
            addonSelect ? h('div', { class: 'source-addon-row' }, addonSelect.root) : null,
          );
        }),
      );
      syncSourceMenus(active);
    }

    function paintPendingPanel() {
      if (!pendingRefs) return;
      const entries = [...stremioStatus.values()];
      const pending = entries.filter((e) => e.state === 'pending');
      if (pending.length) {
        const total = stremioPlan ? stremioPlan.addons.length : pending.length;
        const wait = Math.max(...pending.map((e) => e.timeoutSec));
        pendingRefs.title.textContent = 'Searching Stremio addons…';
        pendingRefs.text.textContent = `Checking ${total} addon${total === 1 ? '' : 's'} for playable HLS, DASH, MP4, WebM, MKV or MOV links. Waiting up to ${wait}s.`;
        pendingRefs.mark.classList.remove('is-done');
        pendingRefs.mark.replaceChildren(icon('refresh', 30));
        return;
      }
      if (sources.length) return; // player/playerShell takes over once sources exist
      pendingRefs.title.textContent = 'No playable sources found';
      const failed = entries.filter((e) => e.state === 'error' || e.state === 'timeout');
      let detail =
        entries.length && entries.every((e) => e.state === 'empty')
          ? 'The Stremio addons answered, but none offered a playable HLS, DASH, MP4, WebM, MKV or MOV link for this title.'
          : failed.length
            ? 'The Stremio addons were checked, but none returned a playable HLS, DASH, MP4, WebM, MKV or MOV link. Per-addon details are listed under Sources.'
            : 'No Stremio addon returned a playable HLS, DASH, MP4, WebM, MKV or MOV link for this title.';
      if (sourcesError) detail = `${sourcesError.message || 'The source resolver did not answer.'} ${detail}`;
      pendingRefs.text.textContent = detail;
      pendingRefs.mark.classList.add('is-done');
      pendingRefs.mark.replaceChildren(icon('alert', 30));
    }

    function applyStremioSources(fresh) {
      const accepted = [];
      for (const src of Array.isArray(fresh) ? fresh : []) {
        if (!src || !src.url) continue;
        const key = stremioSourceKey(src);
        if (stremioSeenUrls.has(key)) continue;
        if (sources.some((s) => s.id === src.id || stremioSourceKey(s) === key || s.url === src.url)) continue;
        stremioSeenUrls.add(key);
        accepted.push(src);
      }
      if (!accepted.length) return 0;
      for (const src of accepted) sources.push(src);
      rebuildSourceOptions();
      if (player) {
        if (stage.firstElementChild !== playerShell) stage.replaceChildren(playerShell);
        const restoreSrc = pendingRestore
          ? accepted.find((src) => sourceMatchesWatchRestore(src, pendingRestore))
          : null;
        player.addSources(accepted, restoreSrc ? { preferredId: restoreSrc.id } : undefined);
      } else {
        ensurePlayer();
      }
      if (pendingRestore) {
        const match = sources.findIndex((src) => sourceMatchesWatchRestore(src, pendingRestore));
        if (match >= 0) {
          pendingRestore = null;
          activeSourceIndex = match;
          if (player && player.getState()?.index !== match) player.selectSource(match);
          paintSourceMeta();
        }
      }
      return accepted.length;
    }

    function armStremioBatchTimer(batch, timeoutSec) {
      if (batch.timer !== null) clearTimeout(batch.timer);
      batch.timeoutSec = timeoutSec;
      const remainingMs = timeoutSec * 1000 - (Date.now() - batch.startedAt);
      if (remainingMs <= 0) {
        batch.timer = null;
        if (!batch.controller.signal.aborted) batch.controller.abort('stremio-timeout');
        return;
      }
      batch.timer = setTimeout(() => {
        batch.timer = null;
        if (!batch.controller.signal.aborted) batch.controller.abort('stremio-timeout');
      }, remainingMs);
    }

    /** Seen-URL set for a reload: release this addon's previous links so they can be fetched again. */
    function stremioSeenUrlsExcludingProvider(pid) {
      const seen = new Set(stremioSeenUrls);
      for (const src of sources) {
        if (src?.origin !== 'stremio' || src.providerId !== pid) continue;
        const key = stremioSourceKey(src);
        if (key) seen.delete(key);
        if (src.url) seen.delete(src.url);
      }
      return seen;
    }

    /**
     * Reconciles one reloaded addon's fresh links against the sources list and player:
     * unchanged links are updated in place (same stream id/url), new links are appended, and
     * links the addon no longer returns are removed from both `sources` and the player.
     */
    function applyStremioReloadSources(pid, fresh) {
      const activeBefore = sources[activeSourceIndex] || null;
      const oldSources = sources.filter((s) => s.origin === 'stremio' && s.providerId === pid);
      const oldById = new Map();
      const oldByKey = new Map();
      const oldByUrl = new Map();
      for (const src of oldSources) {
        if (src.id) oldById.set(src.id, src);
        const key = stremioSourceKey(src);
        if (key) oldByKey.set(key, src);
        if (src.url) oldByUrl.set(src.url, src);
      }
      const freshSources = [];
      const kept = new Set();
      const freshIds = new Set();
      const freshKeys = new Set();
      let accepted = 0;
      for (const src of Array.isArray(fresh) ? fresh : []) {
        if (!src || !src.url) continue;
        const key = stremioSourceKey(src);
        const dedupeKey = key || src.url;
        if ((src.id && freshIds.has(src.id)) || freshKeys.has(dedupeKey)) continue;
        const duplicateElsewhere = sources.some(
          (s) =>
            !(s.origin === 'stremio' && s.providerId === pid) &&
            (s.id === src.id || s.url === src.url || (key && stremioSourceKey(s) === key)),
        );
        if (duplicateElsewhere) continue;
        freshIds.add(src.id || dedupeKey);
        freshKeys.add(dedupeKey);
        const existing =
          (src.id && oldById.get(src.id)) ||
          oldByKey.get(dedupeKey) ||
          oldByUrl.get(src.url);
        if (existing && !kept.has(existing)) {
          const previousKey = stremioSourceKey(existing);
          for (const prop of Object.keys(existing)) delete existing[prop];
          Object.assign(existing, src);
          const nextKey = stremioSourceKey(existing);
          if (previousKey && previousKey !== nextKey) stremioSeenUrls.delete(previousKey);
          if (nextKey) stremioSeenUrls.add(nextKey);
          kept.add(existing);
          freshSources.push(existing);
          accepted += 1;
        } else if (!existing) {
          freshSources.push(src);
        }
      }
      const stale = oldSources.filter((src) => !kept.has(src));
      const staleSet = new Set(stale);
      for (let i = sources.length - 1; i >= 0; i--) {
        if (!staleSet.has(sources[i])) continue;
        const removed = sources[i];
        sources.splice(i, 1);
        const key = stremioSourceKey(removed);
        if (key && !sources.some((s) => stremioSourceKey(s) === key)) stremioSeenUrls.delete(key);
      }
      const added = [];
      for (const src of freshSources) {
        if (kept.has(src)) continue;
        if (sources.some((s) => s.id === src.id || s.url === src.url)) continue;
        const key = stremioSourceKey(src);
        if (key && stremioSeenUrls.has(key)) continue;
        sources.push(src);
        if (key) stremioSeenUrls.add(key);
        added.push(src);
        accepted += 1;
      }
      if (player) {
        if (stale.length) {
          player.removeSources((src) => staleSet.has(src));
          const st = player.getState();
          activeSourceIndex = st?.source ? sources.indexOf(st.source) : -1;
        }
        if (stage.firstElementChild !== playerShell) stage.replaceChildren(playerShell);
      } else if (stale.length) {
        activeSourceIndex = activeBefore ? sources.indexOf(activeBefore) : -1;
      }
      rebuildSourceOptions();
      if (sources.length) {
        if (player) {
          const restoreAdded = pendingRestore
            ? added.find((src) => sourceMatchesWatchRestore(src, pendingRestore))
            : null;
          if (added.length) {
            player.addSources(added, restoreAdded ? { preferredId: restoreAdded.id } : undefined);
          }
        } else if (added.length) {
          ensurePlayer();
        }
        if (pendingRestore) {
          const match = sources.findIndex((src) => sourceMatchesWatchRestore(src, pendingRestore));
          if (match >= 0) {
            pendingRestore = null;
            activeSourceIndex = match;
            if (player && player.getState()?.index !== match) player.selectSource(match);
            paintSourceMeta();
          }
        }
      } else {
        if (player) {
          try {
            player.destroy();
          } catch {
            /* already gone */
          }
          player = null;
        }
        activeSourceIndex = -1;
        showEmptyStage();
      }
      return accepted;
    }

    function startStremioAddon(plan, addon, { reload = false } = {}) {
      const key = addon.url;
      const pid = stremioProviderId(addon);
      const previous = stremioBatches.get(key);
      if (previous) {
        if (previous.timer !== null) {
          clearTimeout(previous.timer);
          previous.timer = null;
        }
        try {
          previous.controller.abort('stremio-reload');
        } catch {
          /* already aborted */
        }
        stremioBatches.delete(key);
      }
      stremioStarted.add(key);
      const timeoutSec = normalizeStremioTimeout(prefs.stremioTimeoutSec);
      const entry = { addon, state: 'pending', count: 0, error: '', timeoutSec };
      stremioStatus.set(key, entry);
      const controller = new AbortController();
      const batch = { controller, timer: null, startedAt: Date.now(), timeoutSec };
      stremioBatches.set(key, batch);
      armStremioBatchTimer(batch, timeoutSec);
      const seenUrls = reload ? stremioSeenUrlsExcludingProvider(pid) : new Set(stremioSeenUrls);
      (async () => {
        let res;
        try {
          // Try each supported id prefix under the same deadline: preferred,
          // then altIds. Alt fallbacks now also engage when every preferred-id
          // link dies in enrichment (previously gated on fetch success only).
          const tryIds = [...new Set([addon.streamId || plan.id, ...(addon.streamAltIds || [])].filter(Boolean))];
          res = { ok: false, code: 'empty', error: 'Addon returned no streams.' };
          for (const tryId of tryIds) {
            if (controller.signal.aborted) {
              res = {
                ok: false,
                aborted: controller.signal.reason !== 'stremio-timeout',
                code: controller.signal.reason === 'stremio-timeout' ? 'timeout' : 'aborted',
                error: 'Addon request cancelled.',
              };
              break;
            }
            const fetched = await fetchStreamsFromAddon(addon, {
              type: plan.type,
              id: tryId,
              altIds: [],
              signal: controller.signal,
              // The per-addon controller timer is the single deadline for fetch + enrichment;
              // disable the default 15 s fetch timer so it cannot cut a 5–180 s pref short.
              timeoutMs: 0,
              // Fresh copy per id so the addon's own dedupe doesn't consume entries before the shared set sees them.
              seenUrls: new Set(seenUrls),
            });
            if (!fetched.ok || !Array.isArray(fetched.sources) || !fetched.sources.length) {
              res = fetched;
              continue;
            }
            // Keep the per-addon timer running until proxy signing / page resolution completes.
            const prepared = await enrichStremioSources(fetched.sources, { signal: controller.signal });
            if (prepared.ok && prepared.sources.length) {
              res = {
                ...fetched,
                sources: prepared.sources,
                ...(prepared.partialError ? { partialError: prepared.partialError } : {}),
              };
              break;
            }
            res = prepared.ok
              ? { ...fetched, sources: [] }
              : { ok: false, aborted: prepared.aborted === true, code: prepared.code, error: prepared.error };
          }
        } catch (err) {
          res = { ok: false, error: 'Could not prepare the addon streams.', code: 'error', aborted: false };
        } finally {
          if (batch.timer !== null) {
            clearTimeout(batch.timer);
            batch.timer = null;
          }
          if (stremioBatches.get(key) === batch) stremioBatches.delete(key);
        }
        if (disposed) return;
        // A reload/remove replaced this entry; a stale completion must not overwrite the newer state.
        if (stremioStatus.get(key) !== entry) return;
        if (res.ok) {
          const accepted = reload
            ? applyStremioReloadSources(pid, res.sources)
            : applyStremioSources(res.sources);
          entry.count = accepted;
          entry.state = accepted ? 'ok' : 'empty';
          if (res.partialError) entry.error = `Some links could not be prepared — ${res.partialError}`;
        } else if (
          (controller.signal.aborted && controller.signal.reason === 'stremio-timeout') ||
          res.code === 'timeout'
        ) {
          entry.state = 'timeout';
        } else if (res.aborted || res.code === 'aborted' || controller.signal.aborted) {
          entry.state = 'cancelled';
        } else {
          entry.state = 'error';
          entry.error = res.error || 'Addon request failed.';
        }
        renderStremioStatus();
        paintPendingPanel();
        clearPendingRestoreIfSettled();
        showEmptyStage();
      })();
    }

    function startStremioFor(plan) {
      if (plan && !disposed && !watchPageVisible) {
        watchDeferredStremio = true;
        renderStremioStatus();
        paintPendingPanel();
        return;
      }
      if (!plan || disposed) {
        renderStremioStatus();
        paintPendingPanel();
        clearPendingRestoreIfSettled();
        return;
      }
      for (const addon of plan.addons) {
        if (stremioStarted.has(addon.url)) continue;
        startStremioAddon(plan, addon);
      }
      renderStremioStatus();
      paintPendingPanel();
      clearPendingRestoreIfSettled();
    }

    function reloadStremioAddon(key) {
      if (disposed || !stremioPlan) return;
      const addon = stremioPlan.addons.find((a) => a.url === key);
      if (!addon) return;
      if (!watchPageVisible) {
        deferredStremioReloads.add(key);
        return;
      }
      startStremioAddon(stremioPlan, addon, { reload: true });
      renderStremioStatus();
      paintPendingPanel();
      clearPendingRestoreIfSettled();
    }

    function syncStremioPlan() {
      if (disposed) return;
      prefs = loadPrefs();
      const nextPlan = planStremioStreams(activeStremioAddons(prefs.stremioAddons, prefs.stremioEnabled), stremioArgs);
      const keep = new Set(nextPlan ? nextPlan.addons.map((a) => a.url) : []);
      const activeProviderIds = new Set(nextPlan ? nextPlan.addons.map((a) => stremioProviderId(a)) : []);
      for (const [key, batch] of [...stremioBatches]) {
        if (keep.has(key)) continue;
        if (batch.timer !== null) {
          clearTimeout(batch.timer);
          batch.timer = null;
        }
        batch.controller.abort('stremio-removed');
        stremioBatches.delete(key);
      }
      for (const key of [...stremioStatus.keys()]) {
        if (!keep.has(key)) stremioStatus.delete(key);
      }
      for (const key of [...stremioStarted]) {
        if (!keep.has(key)) stremioStarted.delete(key);
      }
      for (const key of [...deferredStremioReloads]) {
        if (!keep.has(key)) deferredStremioReloads.delete(key);
      }
      const nextTimeoutSec = normalizeStremioTimeout(prefs.stremioTimeoutSec);
      let rescheduled = false;
      for (const [key, batch] of stremioBatches) {
        if (!keep.has(key) || batch.timeoutSec === nextTimeoutSec) continue;
        armStremioBatchTimer(batch, nextTimeoutSec);
        const entry = stremioStatus.get(key);
        if (entry && entry.state === 'pending') entry.timeoutSec = nextTimeoutSec;
        rescheduled = true;
      }
      if (rescheduled) {
        renderStremioStatus();
        paintPendingPanel();
      }

      // Disabled or removed addons drop their links from the picker and the player right away.
      let pruned = 0;
      for (let i = sources.length - 1; i >= 0; i--) {
        const src = sources[i];
        if (src?.origin !== 'stremio' || activeProviderIds.has(src.providerId)) continue;
        sources.splice(i, 1);
        const key = stremioSourceKey(src);
        if (key) stremioSeenUrls.delete(key);
        pruned += 1;
      }
      if (pruned) {
        if (player && sources.length) {
          player.removeSources((s) => s?.origin === 'stremio' && !activeProviderIds.has(s.providerId));
          const st = player.getState();
          activeSourceIndex = st?.source ? sources.indexOf(st.source) : -1;
        } else if (player) {
          try {
            player.destroy();
          } catch {
            /* already gone */
          }
          player = null;
          activeSourceIndex = -1;
        } else {
          activeSourceIndex = -1;
        }
      }

      stremioPlan = nextPlan;
      if (nextPlan) startStremioFor(nextPlan);
      else renderStremioStatus();
      showEmptyStage();
    }

    function showEmptyStage() {
      if (disposed || player || sources.length) return;
      if (stremioPlan && stremioPlan.addons.length) {
        if (!pendingPanelEl) pendingPanelEl = buildPendingPanel();
        if (stage.firstElementChild !== pendingPanelEl) stage.replaceChildren(pendingPanelEl);
        paintPendingPanel();
      } else if (!stage.querySelector('.no-sources:not(.stremio-pending)')) {
        stage.replaceChildren(noSourcesPanel());
      }
    }

    function ensurePlayer() {
      if (player || disposed || !sources.length || playerLoading) return player;
      if (!watchPageVisible) {
        watchDeferredWorkPending = true;
        return player;
      }
      playerLoading = true;
      loadPlayerModule()
        .then((mod) => {
          playerLoading = false;
          if (disposed || player || !sources.length) return;
          buildPlayer(mod.createPlayer);
        })
        .catch((err) => {
          playerLoading = false;
          if (disposed) return;
          console.error('[watch] player failed to load', err);
          // Replace any pending/Stremio placeholder so the import error is visible.
          if (stage.firstElementChild !== playerShell) stage.replaceChildren(playerShell);
          mountKids(
            playerMount,
            h(
              'div',
              { class: 'no-sources' },
              h('h3', null, 'Player failed to load'),
              h('p', null, err?.message || 'Unknown player error.'),
            ),
          );
        });
      return player;
    }

    function buildPlayer(createPlayer) {
      if (player || disposed || !sources.length) return player;
      if (stage.firstElementChild !== playerShell) stage.replaceChildren(playerShell);
      try {
        prefs = loadPrefs();
        orderedSources = sortSources(sources, prefs);
        const selectedRawIndex =
          activeSourceIndex >= 0 && activeSourceIndex < sources.length ? activeSourceIndex : -1;
        const restoredRawIndex = pendingRestore
          ? sources.findIndex((src) => sourceMatchesWatchRestore(src, pendingRestore))
          : -1;
        const initialRawIndex =
          selectedRawIndex >= 0
            ? selectedRawIndex
            : restoredRawIndex >= 0
              ? restoredRawIndex
              : rawIndexOf(orderedSources[0]?.id);
        const mediaArtwork = [];
        if (detail.backdrop && !/\.svg(\?|$)/i.test(detail.backdrop)) {
          mediaArtwork.push({ src: detail.backdrop, sizes: '1280x720', type: 'image/jpeg' });
        }
        if (detail.poster && !/\.svg(\?|$)/i.test(detail.poster)) {
          mediaArtwork.push({ src: detail.poster, sizes: '342x513', type: 'image/jpeg' });
        }
        player = createPlayer({
          mount: playerMount,
          embedToolsHost,
          sources: sources.slice(),
          startIndex: initialRawIndex,
          poster: detail.backdrop || '',
          startAt,
          next: episodeLink(nextEp),
          prev: episodeLink(prevEp),
          media: {
            title: isSeries ? `${epCode(season, episode)}: ${epName}` : detail.title,
            artist: isSeries ? detail.title : detail.year ? `${detail.year}` : '',
            album: 'Reelraid',
            artwork: mediaArtwork,
          },
          onProgress: (position, duration, meta) => {
            if (!Number.isFinite(duration) || duration <= 0) return;
            if (!Number.isFinite(position) || position < 0) return;
            const payload = {
              titleId: detail.id,
              season: isSeries ? season : 0,
              episode: isSeries ? episode : 0,
              position: Math.round(position * 100) / 100,
              duration: Math.round(duration * 100) / 100,
            };
            invalidateHomeCache();
            // Real unload: pagehide already set the flag before the player flushes.
            // Keep using the beacon/keepalive path so the last position survives.
            if (meta?.final && watchPageHiding) {
              sendProgressBeacon(payload);
              return;
            }
            // In-page saves (including player.destroy during SPA navigation) stay
            // awaitable so the next home/list request sees the updated progress.
            trackProgressWrite(api.saveProgress(payload), meta?.final === true);
          },
          onSourceChange: (idx, changedSource, meta = {}) => {
            activeSourceIndex = idx;
            const active = changedSource || sources[idx] || null;
            if (active && pendingRestore) {
              if (sourceMatchesWatchRestore(active, pendingRestore)) pendingRestore = null;
              else if (meta.manual) pendingRestore = null;
            }
            paintSourceMeta();
            persistActiveSource(active);
          },
        });
      } catch (err) {
        console.error('[watch] player failed to start', err);
        mountKids(
          playerMount,
          h(
            'div',
            { class: 'no-sources' },
            h('h3', null, 'Player failed to start'),
            h('p', null, err?.message || 'Unknown player error.'),
          ),
        );
      }
      return player;
    }

    stremioCleanup = () => {
      for (const batch of stremioBatches.values()) {
        clearTimeout(batch.timer);
        try {
          batch.controller.abort('stremio-disposed');
        } catch {
          /* already aborted */
        }
      }
      stremioBatches.clear();
      deferredStremioReloads.clear();
    };

    const aboutBits = [];
    if (isSeries) {
      if (currentEpisode?.airDate) aboutBits.push(`Aired ${fmtDate(currentEpisode.airDate)}`);
      else if (detail.releaseDate) aboutBits.push(`Released ${fmtDate(detail.releaseDate)}`);
      else if (detail.year) aboutBits.push(String(detail.year));
      if (currentEpisode?.runtime) aboutBits.push(fmtRuntime(currentEpisode.runtime));
    } else {
      if (detail.releaseDate) aboutBits.push(`Released ${fmtDate(detail.releaseDate)}`);
      else if (detail.year) aboutBits.push(String(detail.year));
      if (detail.runtime) aboutBits.push(fmtRuntime(detail.runtime));
    }
    if (detail.rating) aboutBits.push(`★ ${fmtRating(detail.rating)}`);
    if (detail.genres?.length) aboutBits.push(detail.genres.join(', '));

    const aboutText = isSeries ? currentEpisode?.overview || detail.overview : detail.overview;

    // Long overviews clamp to four lines; the toggle only appears when the text actually overflows.
    let overviewExpanded = false;
    let aboutTextEl = null;
    let aboutToggle = null;
    const syncAboutToggle = () => {
      if (!aboutTextEl || !aboutToggle) return;
      const overflows = overviewExpanded || aboutTextEl.scrollHeight > aboutTextEl.clientHeight + 1;
      aboutToggle.classList.toggle('hidden', !overflows);
      aboutToggle.setAttribute('aria-expanded', overviewExpanded ? 'true' : 'false');
      aboutToggle.replaceChildren(
        document.createTextNode(overviewExpanded ? 'Show less' : 'Show more'),
        icon('chevronDown', 14, 'watch-overview-chevron'),
      );
    };
    if (aboutText) {
      aboutTextEl = h('p', { class: 'watch-overview is-collapsed', id: 'watch-overview' }, aboutText);
      aboutToggle = h(
        'button',
        {
          class: 'watch-overview-toggle hidden',
          type: 'button',
          'aria-controls': 'watch-overview',
          'aria-expanded': 'false',
          onclick: () => {
            overviewExpanded = !overviewExpanded;
            aboutTextEl.classList.toggle('is-collapsed', !overviewExpanded);
            syncAboutToggle();
          },
        },
        'Show more',
        icon('chevronDown', 14, 'watch-overview-chevron'),
      );
    }

    const infoColumn = h(
      'div',
      { class: 'watch-info' },
      h(
        'div',
        { class: 'watch-about' },
        h('h2', { class: 'watch-about-title' }, isSeries ? `${epCode(season, episode)} · ${epName}` : detail.title),
        aboutBits.length ? h('div', { class: 'watch-about-meta' }, aboutBits.join(' · ')) : null,
        aboutTextEl,
        aboutToggle,
      ),
      h(
        'div',
        { class: 'watch-sources' },
        h('div', { class: 'watch-sources-head' }, h('h3', null, 'Sources'), sourcesInfo.wrap),
        sourcePicker,
      ),
    );

    const stage = h('div', { class: 'watch-stage' });
    if (sources.length) stage.appendChild(playerShell);

    const layout = h(
      'div',
      { class: 'watch-layout' },
      stage,
      infoColumn,
    );

    let stripEl = null;
    if (isSeries && episodes.length) {
      const seasonOptions = (detail.seasons || [])
        .filter((s) => s.episodeCount > 0 || s.season === 0)
        .sort((a, b) => (a.season === 0 ? 1 : 0) - (b.season === 0 ? 1 : 0) || a.season - b.season);
      let seasonSelect = null;
      if (seasonOptions.length > 1) {
        const seasonMenu = createMenuSelect({
          className: 'season-select',
          ariaLabel: 'Season',
          placeholder: 'Select season',
          options: seasonOptions.map((s) => ({
            value: String(s.season),
            label: s.name || `Season ${s.season}`,
          })),
          value: String(season),
          onChange: (value) => ctx.navigate(watchSeasonHref(detail, Number(value))),
        });
        seasonSelect = seasonMenu.root;
        seasonMenuCleanup = () => seasonMenu.close();
      }
      const watchProgress = detail.progress;
      const strip = h(
        'div',
        { class: 'ep-strip', role: 'list' },
        episodes.map((ep) => {
          const active = ep.season === season && ep.episode === episode;
          const matchesProgress =
            watchProgress &&
            watchProgress.season === ep.season &&
            watchProgress.episode === ep.episode;
          const watched = Boolean(
            matchesProgress && (watchProgress.finished || watchProgress.percent >= 95),
          );
          const percent = matchesProgress && !watched ? Math.max(0, Math.min(100, watchProgress.percent || 0)) : 0;
          const classes = ['ep-chip', active ? 'is-active' : '', watched && !active ? 'is-watched' : '']
            .filter(Boolean)
            .join(' ');
          return h(
            'a',
            {
              class: classes,
              href: watchHref(detail, ep.season, ep.episode),
              'data-link': '',
              'aria-current': active ? 'page' : null,
              'aria-label': `${epCode(ep.season, ep.episode)} ${ep.name || ''}${active ? ' (now playing)' : watched ? ' (watched)' : ''}`,
              role: 'listitem',
            },
            h(
              'span',
              { class: 'ep-chip-thumb' },
              h('img', { src: ep.still, alt: '', loading: 'lazy', decoding: 'async' }),
              h('span', { class: 'ep-chip-play' }, icon('play', 20)),
              active
                ? h('span', { class: 'ep-chip-badge ep-chip-badge-now' }, 'Now playing')
                : watched
                  ? h('span', { class: 'ep-chip-badge ep-chip-badge-watched' }, icon('check', 12), 'Watched')
                  : null,
              percent > 0
                ? h(
                    'span',
                    { class: 'ep-progress' },
                    h('span', { style: { width: `${Math.max(3, percent)}%` } }),
                  )
                : null,
            ),
            h(
              'span',
              { class: 'ep-chip-body' },
              h('span', { class: 'ep-chip-code' }, epCode(ep.season, ep.episode)),
              h('span', { class: 'ep-chip-name' }, ep.name || `Episode ${ep.episode}`),
            ),
          );
        }),
      );
      stripEl = h(
        'section',
        { class: 'watch-episodes' },
        h('div', { class: 'section-head' }, h('h2', { class: 'section-title' }, 'Episodes'), seasonSelect),
        strip,
      );
    }

    mountKids(
      el,
      h('div', { class: 'page-watch' }, h('div', { class: 'watch-wrap' }, topbar, layout, stripEl)),
    );

    if (aboutTextEl) {
      requestAnimationFrame(() => {
        if (disposed) return;
        syncAboutToggle();
      });
    }

    if (stripEl) {
      // Bring the playing episode into view inside the strip only (never
      // scroll the page, which would move the player): the strip starts at
      // episode 1, so deep picks start off-screen on narrow viewports.
      requestAnimationFrame(() => {
        if (disposed) return;
        const activeChip = stripEl.querySelector('.ep-chip.is-active');
        const strip = stripEl.querySelector('.ep-strip');
        if (!activeChip || !strip) return;
        const chipRect = activeChip.getBoundingClientRect();
        const stripRect = strip.getBoundingClientRect();
        if (chipRect.left < stripRect.left || chipRect.right > stripRect.right) {
          strip.scrollLeft += chipRect.left - stripRect.left - (strip.clientWidth - chipRect.width) / 2;
        }
      });
    }

    /* ---------------------------------- player ---------------------------------- */

    function runDeferredWatchWork() {
      if (disposed || !watchPageVisible) return;
      if (watchDeferredWorkPending) {
        watchDeferredWorkPending = false;
        if (sources.length) ensurePlayer();
      }
      if (watchDeferredNeighbors) {
        watchDeferredNeighbors = false;
        runNeighborLookups();
      }
      if (watchDeferredStremio) {
        watchDeferredStremio = false;
        startStremioFor(stremioPlan);
      }
      if (deferredStremioReloads.size) {
        const keys = [...deferredStremioReloads];
        deferredStremioReloads.clear();
        for (const key of keys) reloadStremioAddon(key);
      }
      if (watchDeferredEmbedProbe) {
        watchDeferredEmbedProbe = false;
        runEmbedProbeFetch();
      }
    }

    watchVisibilityHandler = () => {
      const nowVisible = document.visibilityState !== 'hidden';
      if (nowVisible === watchPageVisible) return;
      watchPageVisible = nowVisible;
      if (nowVisible) runDeferredWatchWork();
    };
    document.addEventListener('visibilitychange', watchVisibilityHandler);

    if (watchPageVisible) {
      if (sources.length) ensurePlayer();
    } else {
      watchDeferredWorkPending = true;
    }

    // Adjacent-season lookups only decorate Prev/Next + Up next; never delay the page or player.
    function runNeighborLookups() {
      for (const lookup of neighborLookups) {
      api
        .season(slug, lookup.season, ac.signal)
        .then((res) => {
          if (disposed || !res?.episodes?.length) return;
          if (lookup.dir === 'next') {
            if (nextEp) return;
            nextEp = res.episodes[0];
          } else {
            if (prevEp) return;
            prevEp = res.episodes[res.episodes.length - 1];
          }
          refreshNeighborNav();
          if (player && typeof player.setAdjacentEpisodes === 'function') {
            player.setAdjacentEpisodes({ prev: episodeLink(prevEp), next: episodeLink(nextEp) });
          }
        })
        .catch((err) => {
          if (disposed || err?.name === 'AbortError') return;
          console.warn('[watch] adjacent season lookup failed', err);
        });
      }
    }

    if (neighborLookups.length) {
      if (watchPageVisible) runNeighborLookups();
      else watchDeferredNeighbors = true;
    }

    if (watchPageVisible) {
      startStremioFor(stremioPlan);
    } else {
      watchDeferredStremio = true;
    }
    if (!sources.length) showEmptyStage();

    // Embed WAF/framing hints load lazily so the player never waits on the probe round-trip.
    function runEmbedProbeFetch() {
      api
        .sources(slug, { ...(isSeries ? { season, episode } : {}), embedProbe: 1 }, ac.signal)
        .then((probeData) => {
          if (disposed) return;
          const probes = {};
          let changed = false;
          for (const ps of probeData.sources || []) {
            if (ps.mode !== 'embed' || !ps.embedProbe) continue;
            const local = sources.find((s) => s.id === ps.id);
            if (!local) continue;
            local.embedProbe = ps.embedProbe;
            probes[local.id] = ps.embedProbe;
            changed = true;
          }
          if (!changed) return;
          if (player) player.updateEmbedProbes(probes);
          paintSourceMeta();
        })
        .catch(() => {});
    }

    if (sources.some((s) => s.mode === 'embed')) {
      if (watchPageVisible) runEmbedProbeFetch();
      else watchDeferredEmbedProbe = true;
    }

    reportHandler = () => openReport();
    window.addEventListener('rr:report-source', reportHandler);

    prefsHandler = () => {
      const activeBefore = sources[activeSourceIndex] || null;
      prefs = loadPrefs();
      syncStremioPlan();
      rebuildSourceOptions();
      const newTop = orderedSources[0];
      if (player && newTop && (!activeBefore || activeBefore.id !== newTop.id)) {
        try {
          const st = player.getState();
          // Embeds report position 0 always (hidden <video>) — never restart them (M6).
          if (st?.mode !== 'embed' && (!st || st.position < 1)) {
            const idx = rawIndexOf(newTop.id);
            if (idx >= 0) {
              activeSourceIndex = idx;
              player.selectSource(idx);
            }
          }
        } catch {
          /* player gone */
        }
      }
    };
    window.addEventListener('rr:prefs-changed', prefsHandler);
  })();

  return () => {
    disposed = true;
    ac.abort();
    watchDeferredWorkPending = false;
    watchDeferredNeighbors = false;
    watchDeferredStremio = false;
    watchDeferredEmbedProbe = false;
    if (watchVisibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', watchVisibilityHandler);
      watchVisibilityHandler = null;
    }
    if (reportHandler) {
      window.removeEventListener('rr:report-source', reportHandler);
      reportHandler = null;
    }
    if (prefsHandler) {
      window.removeEventListener('rr:prefs-changed', prefsHandler);
      prefsHandler = null;
    }
    if (stremioCleanup) {
      stremioCleanup();
      stremioCleanup = null;
    }
    if (prefCleanup) {
      prefCleanup();
      prefCleanup = null;
    }
    if (seasonMenuCleanup) {
      seasonMenuCleanup();
      seasonMenuCleanup = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', watchPageHideHandler);
      window.removeEventListener('pageshow', watchPageShowHandler);
    }
    if (player) {
      try {
        player.destroy();
      } catch {
        /* already gone */
      }
      player = null;
    }
  };
}

/* ----------------------------------- list ----------------------------------- */

export function listView(el, ctx) {
  const ac = new AbortController();
  let disposed = false;
  ctx.setSearchInput('');
  mountKids(el, loadingEl('Loading your list…'));

  (async () => {
    let data;
    try {
      await waitForProgressWrites();
      if (disposed) return;
      data = await api.list(ac.signal);
    } catch (err) {
      if (disposed || err?.name === 'AbortError') return;
      mountKids(el, errorEl('Could not load your list', err.message, () => ctx.navigate('/list')));
      return;
    }
    if (disposed) return;

    const contHost = h('div', { class: 'list-block' });
    const wlHost = h('div', { class: 'list-block' });

    mountKids(
      el,
      h(
        'div',
        { class: 'page page-list' },
        h(
          'div',
          { class: 'page-head' },
          h('h1', { class: 'page-title' }, 'My List'),
          h(
            'p',
            { class: 'page-sub' },
            'Saved titles and everything you are part-way through. Stored for this browser.',
          ),
        ),
        h('section', { class: 'list-section' }, h('h2', { class: 'section-title' }, 'Continue watching'), contHost),
        h('section', { class: 'list-section' }, h('h2', { class: 'section-title' }, 'Saved titles'), wlHost),
      ),
    );

    function renderContinue(items) {
      if (!items.length) {
        mountKids(
          contHost,
          h(
            'div',
            { class: 'inline-empty' },
            h('p', null, 'Nothing in progress. Press play on something and it will show up here.'),
            h('a', { class: 'btn btn-ghost btn-sm', href: '/movies', 'data-link': '' }, 'Browse movies'),
          ),
        );
        return;
      }
      const grid = h('div', { class: 'grid grid-cards' });
      for (const item of items) {
        const href = watchHref(
          item,
          item.type === 'series' ? item.progress?.season ?? null : null,
          item.type === 'series' ? item.progress?.episode ?? null : null,
        );
        let removing = false;
        const node = cardEl(item, {
          href,
          progress: { percent: item.progress?.percent ?? 0 },
          note: progressLabel(item),
          removeLabel: 'Remove progress for',
          onRemove: async (it) => {
            if (removing) return;
            removing = true;
            const nextSibling = node.nextSibling;
            const idx = items.findIndex((x) => x.id === it.id);
            try {
              await api.removeProgress(it.id);
              if (disposed) return;
              node.remove();
              updateCachedListEntries((cachedList) => {
                if (!Array.isArray(cachedList.continue)) return false;
                const before = cachedList.continue.length;
                cachedList.continue = cachedList.continue.filter((entry) => entry.id !== it.id);
                return cachedList.continue.length !== before;
              });
              toast(`Removed “${it.title}” from Continue Watching.`, 'ok', 8000, {
                label: 'Undo',
                onClick: async () => {
                  if (disposed) return;
                  const p = it.progress || {};
                  try {
                    await api.saveProgress({
                      titleId: it.id,
                      season: p.season ?? 0,
                      episode: p.episode ?? 0,
                      position: p.position ?? 0,
                      duration: p.duration ?? 0,
                    });
                  } catch {
                    toast(`Could not restore “${it.title}”.`, 'error');
                    return;
                  }
                  if (disposed) return;
                  mountKids(contHost, grid);
                  grid.insertBefore(node, nextSibling);
                  updateCachedListEntries((cachedList) => {
                    if (!Array.isArray(cachedList.continue)) return false;
                    if (cachedList.continue.some((entry) => entry.id === it.id)) return false;
                    cachedList.continue.splice(
                      Math.max(0, Math.min(idx, cachedList.continue.length)),
                      0,
                      it,
                    );
                    return true;
                  });
                  toast(`Restored “${it.title}” in Continue Watching.`, 'ok');
                },
              });
              if (!grid.children.length) renderContinue([]);
            } catch (err) {
              if (disposed || err?.name === 'AbortError') return;
              toast(err.message || 'Could not remove progress.', 'error');
            } finally {
              removing = false;
            }
          },
        });
        grid.appendChild(node);
      }
      mountKids(contHost, grid);
    }

    function renderWatchlist(items) {
      if (!items.length) {
        mountKids(
          wlHost,
          h(
            'div',
            { class: 'inline-empty' },
            h('p', null, 'No saved titles yet. Hit “My List” on any title to keep it here.'),
            h('a', { class: 'btn btn-ghost btn-sm', href: '/movies', 'data-link': '' }, 'Browse movies'),
          ),
        );
        return;
      }
      const grid = h('div', { class: 'grid grid-cards' });
      for (const item of items) {
        let removing = false;
        const node = cardEl(item, {
          removeLabel: 'Remove from My List:',
          onRemove: async (it) => {
            if (removing) return;
            removing = true;
            const nextSibling = node.nextSibling;
            const idx = items.findIndex((x) => x.id === it.id);
            try {
              await api.toggleWatchlist(it.id);
              if (disposed) return;
              node.remove();
              updateCachedListEntries((cachedList) => {
                if (!Array.isArray(cachedList.watchlist)) return false;
                const before = cachedList.watchlist.length;
                cachedList.watchlist = cachedList.watchlist.filter((entry) => entry.id !== it.id);
                return cachedList.watchlist.length !== before;
              });
              toast(`Removed “${it.title}” from My List.`, 'ok', 8000, {
                label: 'Undo',
                onClick: async () => {
                  if (disposed) return;
                  try {
                    await api.toggleWatchlist(it.id);
                  } catch {
                    toast(`Could not restore “${it.title}”.`, 'error');
                    return;
                  }
                  if (disposed) return;
                  mountKids(wlHost, grid);
                  grid.insertBefore(node, nextSibling);
                  updateCachedListEntries((cachedList) => {
                    if (!Array.isArray(cachedList.watchlist)) return false;
                    if (cachedList.watchlist.some((entry) => entry.id === it.id)) return false;
                    cachedList.watchlist.splice(
                      Math.max(0, Math.min(idx, cachedList.watchlist.length)),
                      0,
                      it,
                    );
                    return true;
                  });
                  toast(`Added “${it.title}” back to My List.`, 'ok');
                },
              });
              if (!grid.children.length) renderWatchlist([]);
            } catch (err) {
              if (disposed || err?.name === 'AbortError') return;
              toast(err.message || 'Could not update My List.', 'error');
            } finally {
              removing = false;
            }
          },
        });
        grid.appendChild(node);
      }
      mountKids(wlHost, grid);
    }

    renderContinue(data.continue || []);
    renderWatchlist(data.watchlist || []);
  })();

  return () => {
    disposed = true;
    ac.abort();
  };
}

/* --------------------------------- not found --------------------------------- */

export function notFoundView(el, ctx) {
  ctx.setSearchInput('');
  mountKids(el, h('div', { class: 'page' }, notFoundEl('Page not found', 'That page does not exist or has moved.')));
}
