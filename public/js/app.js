import { api } from './api.js?v=20270101-10';
import { loadPrefs } from './prefs.js?v=20270101-10';
import { activeStremioAddons, selectStremioCatalogs } from './stremio.js?v=20270101-10';
import { h, icon, closeAllModals, closeMenuSelects } from './ui.js?v=20270101-10';
import {
  homeView,
  browseView,
  searchView,
  detailView,
  personView,
  watchView,
  listView,
  notFoundView,
} from './views.js?v=20270101-10';
// Admin (39 KB) and Settings (18 KB) load only when opened — not on every
// page. Both are pure views/dialogs, so a dynamic import keeps them off the
// initial bundle without changing behavior.
let adminModulePromise = null;
function loadAdminModule() {
  if (!adminModulePromise) {
    adminModulePromise = import('./admin.js?v=20270101-10').catch((err) => {
      adminModulePromise = null;
      throw err;
    });
  }
  return adminModulePromise;
}
let settingsModulePromise = null;
function loadSettingsModule() {
  if (!settingsModulePromise) {
    settingsModulePromise = import('./settings.js?v=20270101-10').catch((err) => {
      settingsModulePromise = null;
      throw err;
    });
  }
  return settingsModulePromise;
}
let settingsOpening = false;
async function openSettingsLazy() {
  if (settingsOpening) return;
  settingsOpening = true;
  try {
    const mod = await loadSettingsModule();
    mod.openSettingsModal();
  } catch (err) {
    console.error('[settings] failed to load', err);
  } finally {
    settingsOpening = false;
  }
}
let adminViewImpl = null;

const appRoot = document.getElementById('app');

const site = {
  siteName: 'Reelraid',
  tagline: 'Movies and series. Press play.',
  config: null,
};

const NAV = [
  { href: '/', label: 'Home' },
  { href: '/movies', label: 'Movies' },
  { href: '/series', label: 'Series' },
  { href: '/anime', label: 'Anime' },
  { href: '/list', label: 'My List' },
];

let cleanup = null;
let renderSeq = 0;
let hasRendered = false;
let shell = null; // { header, main, searchInput, menuBtn }
let pendingHomePrefetch = null;

/* ---------------------------------- routing ---------------------------------- */

function currentLocation() {
  const url = new URL(location.href);
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    /* malformed escapes — match raw */
  }
  path = path.replace(/\/+$/, '') || '/';
  return {
    path,
    query: Object.fromEntries(url.searchParams.entries()),
  };
}

function matchRoute(path) {
  if (path === '/' || path === '/index.html') return { view: homeView, params: {}, title: '' };
  if (path === '/movies') return { view: browseView, params: { type: 'movie' }, title: 'Movies' };
  if (path === '/series') return { view: browseView, params: { type: 'series' }, title: 'Series' };
  if (path === '/anime') return { view: browseView, params: { type: 'anime' }, title: 'Anime' };
  if (path === '/search') return { view: searchView, params: {}, title: 'Search' };
  if (path === '/list') return { view: listView, params: {}, title: 'My List' };
  if (path === '/admin') return { view: adminViewLazy, params: {}, title: 'Admin' };
  let m = path.match(/^\/title\/([^/]+)$/);
  if (m) return { view: detailView, params: { slug: m[1] }, title: '' };
  m = path.match(/^\/person\/([^/]+)$/);
  if (m) return { view: personView, params: { id: m[1] }, title: 'Person' };
  m = path.match(/^\/watch\/([^/]+)$/);
  if (m) return { view: watchView, params: { slug: m[1] }, title: 'Watch' };
  return { view: notFoundView, params: {}, title: 'Not found' };
}

function navigate(url, { replace = false } = {}) {
  let target;
  try {
    target = new URL(url, location.origin);
  } catch {
    return;
  }
  if (target.origin !== location.origin) {
    // Only ever hard-navigate to http(s) (L28): javascript:/data: targets are dropped.
    if (target.protocol === 'http:' || target.protocol === 'https:') location.href = target.href;
    return;
  }
  const next = target.pathname + target.search + target.hash;
  try {
    if (replace) history.replaceState({ rr: true }, '', next);
    else history.pushState({ rr: true }, '', next);
  } catch {
    location.href = next;
    return;
  }
  render();
}

function closeMobileNav() {
  if (!shell) return;
  shell.header.classList.remove('is-open');
  shell.menuBtn.setAttribute('aria-expanded', 'false');
}

function syncNavActive(path) {
  if (!shell) return;
  for (const link of shell.header.querySelectorAll('a[data-nav]')) {
    const key = link.getAttribute('data-nav');
    let active = false;
    if (key === '/') active = path === '/';
    else if (key === '/movies') active = path === '/movies';
    else if (key === '/series') active = path === '/series';
    else if (key === '/anime') active = path === '/anime';
    else if (key === '/list') active = path === '/list';
    else if (key === '/admin') active = path === '/admin';
    link.classList.toggle('is-active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function setSearchInputValue(q) {
  if (!shell) return;
  const next = q || '';
  if (shell.searchInput.value !== next) shell.searchInput.value = next;
}

// Back/forward scroll restoration: track the outgoing page's scroll position
// (passive listener, no layout reads) and restore it on popstate renders.
const scrollByUrl = new Map();
let scrollTrackKey = '';
let scrollTrackY = 0;
if (typeof window !== 'undefined') {
  window.addEventListener('scroll', () => { scrollTrackY = window.scrollY; }, { passive: true });
}

function render({ restoreScroll = false } = {}) {
  if (!shell) return;
  const seq = ++renderSeq;
  const { path, query } = currentLocation();
  const route = matchRoute(path);
  const locationKey = `${path}${typeof location !== 'undefined' ? location.search : ''}`;
  if (scrollTrackKey && scrollTrackKey !== locationKey) {
    scrollByUrl.set(scrollTrackKey, scrollTrackY);
  }

  if (cleanup) {
    try {
      cleanup();
    } catch (err) {
      console.error('[router] view cleanup failed', err);
    }
    cleanup = null;
  }
  // Body-level overlays must not outlive the view that opened them: this stops
  // trailer iframes, clears open modal timers, and drops menu document listeners.
  closeAllModals();
  closeMenuSelects();
  closeMobileNav();
  syncNavActive(path);

  const main = shell.main;
  main.replaceChildren();
  if (!restoreScroll) window.scrollTo(0, 0);

  const homePrefetch = pendingHomePrefetch;
  pendingHomePrefetch = null;

  const ctx = {
    siteName: site.siteName,
    config: site.config,
    ...(homePrefetch ? { homePrefetch } : {}),
    navigate,
    setUrl(url) {
      try {
        history.replaceState({ rr: true }, '', url);
      } catch {
        /* ignore */
      }
    },
    setTitle(title) {
      document.title = title ? `${title} · ${site.siteName}` : `${site.siteName} — ${site.tagline}`;
    },
    setSearchInput(q) {
      if (seq !== renderSeq) return;
      setSearchInputValue(q);
    },
  };

  if (path !== '/search') setSearchInputValue('');
  ctx.setTitle(route.title);

  const params = { ...query, ...route.params };
  let result = null;
  try {
    result = route.view(main, ctx, params);
  } catch (err) {
    console.error('[router] view failed to render', err);
    main.replaceChildren(
      h(
        'div',
        { class: 'page' },
        h(
          'div',
          { class: 'empty-state' },
          h('h2', null, 'Something broke while drawing this page'),
          h('p', null, err?.message || 'Unknown rendering error.'),
          h('a', { class: 'btn btn-primary', href: '/', 'data-link': '' }, 'Go home'),
        ),
      ),
    );
  }
  cleanup = typeof result === 'function' ? result : null;
  // The clicked control lived inside the replaced main, so focus fell to
  // <body>; move it to the new page instead of making keyboard/SR users
  // re-tab through the header. First paint and back/forward keep theirs.
  if (!restoreScroll && hasRendered) main.focus({ preventScroll: true });
  hasRendered = true;
  scrollTrackKey = locationKey;
  scrollTrackY = 0;
  if (restoreScroll) {
    const savedY = scrollByUrl.get(locationKey) || 0;
    requestAnimationFrame(() => {
      if (seq === renderSeq && savedY > 0) window.scrollTo(0, savedY);
    });
  }
}

/* ----------------------------------- shell ----------------------------------- */

function buildShell() {
  const searchInput = h('input', {
    class: 'search-input',
    type: 'search',
    name: 'q',
    placeholder: 'Search movies and series',
    'aria-label': 'Search movies and series',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const searchForm = h(
    'form',
    { class: 'search-form', role: 'search' },
    searchInput,
    h('button', { class: 'search-submit', type: 'submit', 'aria-label': 'Search' }, icon('search', 18)),
  );
  searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = searchInput.value.trim();
    navigate(q ? `/search?q=${encodeURIComponent(q)}` : '/search');
    searchInput.blur();
  });

  const settingsBtn = h(
    'button',
    { class: 'nav-link nav-settings', type: 'button', title: 'Playback settings and favorite providers', 'aria-label': 'Settings' },
    icon('sliders', 18),
    h('span', { class: 'nav-settings-label' }, 'Settings'),
  );
  settingsBtn.addEventListener('click', () => openSettingsLazy());
  // Views dispatch this (e.g. the empty-catalog state) without importing the
  // lazy settings module, keeping it off the initial bundle.
  document.addEventListener('rr:open-settings', () => openSettingsLazy());

  const menuBtn = h(
    'button',
    { class: 'menu-btn icon-btn', type: 'button', 'aria-label': 'Menu', 'aria-expanded': 'false', 'aria-controls': 'primary-nav' },
    icon('list', 22),
  );

  const header = h(
    'header',
    { class: 'topbar' },
    h(
      'div',
      { class: 'topbar-inner' },
      h(
        'a',
        { class: 'brand', href: '/', 'data-link': '', 'aria-label': `${site.siteName} home` },
        h('span', {
          class: 'brand-mark',
          html: '<svg viewBox="0 0 32 32" width="28" height="28" aria-hidden="true"><rect x="2" y="5" width="28" height="22" rx="6" fill="currentColor"/><path d="M13 11.2v9.6l8.4-4.8z" fill="#0b0d12"/></svg>',
        }),
        h('span', { class: 'brand-name' }, site.siteName),
      ),
      h(
        'nav',
        { class: 'main-nav', id: 'primary-nav', 'aria-label': 'Primary' },
        NAV.map((n) => h('a', { class: 'nav-link', href: n.href, 'data-link': '', 'data-nav': n.href }, n.label)),
      ),
      h(
        'div',
        { class: 'topbar-tools' },
        searchForm,
        settingsBtn,
        h(
          'a',
          {
            class: 'nav-link nav-admin',
            href: '/admin',
            target: '_blank',
            rel: 'noopener',
            'data-nav': '/admin',
            title: 'Admin (opens in a new tab)',
            'aria-label': 'Admin (opens in a new tab)',
          },
          icon('shield', 18),
          h('span', { class: 'nav-admin-label' }, 'Admin'),
        ),
      ),
      menuBtn,
    ),
  );

  menuBtn.addEventListener('click', () => {
    const open = header.classList.toggle('is-open');
    menuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  });

  const main = h('main', { id: 'view', class: 'view', tabindex: '-1' });

  const footer = h(
    'footer',
    { class: 'footer' },
    h(
      'div',
      { class: 'footer-inner' },
      h('div', { class: 'footer-brand' }, h('strong', null, site.siteName)),
      h(
        'div',
        { class: 'footer-links' },
        h('a', { href: '/movies', 'data-link': '' }, 'Movies'),
        h('a', { href: '/series', 'data-link': '' }, 'Series'),
        h('a', { href: '/anime', 'data-link': '' }, 'Anime'),
        h('a', { href: '/list', 'data-link': '' }, 'My List'),
        h(
          'a',
          { href: '/admin', target: '_blank', rel: 'noopener', title: 'Admin (opens in a new tab)' },
          'Admin',
        ),
      ),
    ),
  );

  const toasts = h('div', { id: 'toasts', class: 'toasts', 'aria-live': 'polite' });

  appRoot.replaceChildren(header, main, footer, toasts);
  shell = { header, main, searchInput, menuBtn };
}

/** Lazy /admin route: loads admin.js on first visit, then delegates. */
function adminViewLazy(el, ctx, params) {
  let cancelled = false;
  let disposeAdmin = null;
  (async () => {
    if (!adminViewImpl) {
      const mod = await loadAdminModule();
      adminViewImpl = mod.adminView;
    }
    if (cancelled) return;
    const result = adminViewImpl(el, ctx, params);
    if (typeof result !== 'function') return;
    if (cancelled) result();
    else disposeAdmin = result;
  })().catch((err) => {
    if (cancelled) return;
    console.error('[admin] failed to load', err);
    el.replaceChildren(
      h(
        'div',
        { class: 'page' },
        h(
          'div',
          { class: 'empty-state' },
          h('h2', null, 'Could not load the admin panel'),
          h('p', null, err?.message || 'Unknown error.'),
          h('a', { class: 'btn btn-primary', href: '/', 'data-link': '' }, 'Go home'),
        ),
      ),
    );
  });
  // Return cleanup immediately so navigating away before/after admin.js loads
  // cancels the view instead of writing into the router's reused main element.
  return () => {
    cancelled = true;
    if (disposeAdmin) {
      const fn = disposeAdmin;
      disposeAdmin = null;
      try {
        fn();
      } catch (err) {
        console.error('[router] admin cleanup failed', err);
      }
    }
  };
}

async function boot() {
  appRoot.replaceChildren(
    h('div', { class: 'boot-loading' }, h('span', { class: 'spinner' }), h('span', null, 'Loading…')),
  );
  let homePrefetch = null;
  const initialPath = currentLocation().path;
  const prefs = loadPrefs();
  const stremioHomeActive =
    selectStremioCatalogs(activeStremioAddons(prefs.stremioAddons, prefs.stremioEnabled)).length > 0;
  // Active Stremio catalogs replace the default home; keep TMDB/list home traffic
  // off the boot path and let homeView fetch it lazily only for fallback. A hidden
  // boot tab also skips the prefetch; homeView loads on visibility return.
  const bootVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
  if ((initialPath === '/' || initialPath === '/index.html') && !stremioHomeActive && bootVisible) {
    const ac = new AbortController();
    const home = api.home(ac.signal);
    const list = api.list(ac.signal).catch((err) => {
      if (err?.name !== 'AbortError') console.warn('[boot] list prefetch failed', err);
      return { continue: [] };
    });
    // A fast prefetch rejection before config resolves must not surface as unhandled;
    // homeView still awaits `home` and shows the normal error state if it failed.
    home.catch(() => {});
    homePrefetch = { home, list, abort: () => ac.abort() };
  }
  let cfg;
  try {
    cfg = await api.config();
  } catch (err) {
    if (homePrefetch) homePrefetch.abort();
    appRoot.replaceChildren(
      h(
        'div',
        { class: 'boot-error' },
        h('h1', null, `${site.siteName} is not answering`),
        h('p', null, err?.message || 'The server did not respond.'),
        h('button', { class: 'btn btn-primary', type: 'button', onclick: () => boot() }, icon('refresh', 18), 'Try again'),
      ),
    );
    return;
  }
  site.siteName = cfg.siteName || site.siteName;
  site.tagline = cfg.tagline || site.tagline;
  site.config = cfg;
  pendingHomePrefetch = homePrefetch;
  buildShell();
  render();
}

/* ------------------------------- global wiring ------------------------------- */

document.addEventListener('click', (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const anchor = e.target instanceof Element ? e.target.closest('a[href]') : null;
  if (!anchor) {
    // Close the mobile menu when clicking elsewhere in the header region.
    if (shell && shell.header.classList.contains('is-open') && e.target instanceof Element && !shell.header.contains(e.target)) {
      closeMobileNav();
    }
    return;
  }
  if (anchor.target && anchor.target !== '_self') return;
  if (anchor.hasAttribute('download')) return;
  const href = anchor.getAttribute('href');
  if (!href || href.startsWith('#') || /^(mailto|tel|javascript):/i.test(href)) return;
  let url;
  try {
    url = new URL(href, location.href);
  } catch {
    return;
  }
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/vendor/')) return;
  e.preventDefault();
  navigate(url.pathname + url.search + url.hash);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && shell && shell.header.classList.contains('is-open')) closeMobileNav();
});

window.addEventListener('popstate', () => render({ restoreScroll: true }));

boot();
