/* DOM helpers, icons, formatting, toasts, modals — no framework, no innerHTML with untrusted data. */

export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'src' || key === 'poster' || key === 'href') {
        const url = String(value);
        // '' would fetch the page URL (L22); unsafe schemes never reach DOM URL sinks.
        if (!url || !isSafeMediaUrl(url)) continue;
        el.setAttribute(key, url);
      }
      else if (key === 'dataset') Object.assign(el.dataset, value);
      else if (key === 'style') {
        if (typeof value === 'string') el.style.cssText = value;
        else Object.assign(el.style, value);
      } else if (key === 'html') el.innerHTML = value;
      else if (key === 'text') el.textContent = value;
      else if (key.startsWith('on') && typeof value === 'function') {
        el.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (key === 'value') el.value = value;
      else if (['checked', 'disabled', 'selected', 'muted'].includes(key)) el[key] = Boolean(value);
      else if (value === true) el.setAttribute(key, '');
      else el.setAttribute(key, String(value));
    }
  }
  appendChildren(el, children);
  return el;
}

function appendChildren(el, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) appendChildren(el, child);
    else if (child instanceof Node) el.appendChild(child);
    else el.appendChild(document.createTextNode(String(child)));
  }
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

/* ------------------------- media URL / download helpers ------------------------- */
// Kept here (not player.js) so the watch view can offer downloads without
// loading the full player module; player.js re-exports these for its tests.

/** Defence-in-depth (L28): only http(s)/relative/blob URLs may reach media sinks. */
export function isSafeMediaUrl(raw) {
  if (typeof raw !== 'string' || !raw) return false;
  // Browsers strip leading C0 controls/space and embedded tab/newline when
  // parsing URLs, so normalize the same way before scheme checks (L28):
  // ' java script:' / 'java\tscript:' must not slip past as "relative".
  const cleaned = raw.replace(/[\u0000-\u0020\u007f]+/g, '');
  if (/^(javascript|data|vbscript|livescript|mocha):/i.test(cleaned)) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(cleaned)) return /^(https?|blob):/i.test(cleaned);
  return true; // relative or protocol-relative
}

const DOWNLOADABLE_KINDS = new Set(['mp4', 'webm', 'mkv', 'mov']);

/**
 * Returns `{ href, ext }` when the source is a single-file direct stream that can be
 * downloaded; null for embeds, HLS manifests and unknown kinds. Proxy URLs get `dl=1`
 * so the server answers with an attachment disposition.
 */
export function downloadFileTarget(source) {
  if (!source || typeof source !== 'object' || source.mode === 'embed') return null;
  if (typeof source.url !== 'string' || !source.url || !isSafeMediaUrl(source.url)) return null;
  const kind = String(source.kind || '').toLowerCase();
  if (!DOWNLOADABLE_KINDS.has(kind)) return null;
  let href = source.url;
  if (/^\/api\/proxy(?:\?|$)/i.test(href)) href += `${href.includes('?') ? '&' : '?'}dl=1`;
  return { href, ext: kind };
}

/** Builds a safe suggested filename for a downloaded movie or episode. */
export function downloadFileName({ title, year, season, episode, ext } = {}) {
  const clean =
    String(title || 'download')
      .normalize('NFKC')
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120)
      .replace(/[. ]+$/g, '') || 'download';
  const hasEpisode = Number.isInteger(season) && Number.isInteger(episode);
  const suffix = hasEpisode
    ? ` S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`
    : year
      ? ` (${year})`
      : '';
  return `${clean}${suffix}.${ext}`;
}

/* ------------------------------- icons (trusted static SVG) ------------------------------- */

const ICONS = {
  play: '<path d="M7 4.3v15.4L20 12z" fill="currentColor" stroke="none"/>',
  pause: '<rect x="6" y="4.5" width="4" height="15" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="4.5" width="4" height="15" rx="1" fill="currentColor" stroke="none"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  check: '<path d="M4.5 12.5l5 5 10-11"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.5"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
  arrowLeft: '<path d="M15 5l-7 7 7 7"/>',
  arrowRight: '<path d="M9 5l7 7-7 7"/>',
  chevronLeft: '<path d="M14.5 5.5L8 12l6.5 6.5"/>',
  chevronRight: '<path d="M9.5 5.5L16 12l-6.5 6.5"/>',
  chevronDown: '<path d="M6 9l6 6 6-6"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  volume: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" fill="currentColor" stroke="none"/><path d="M15.5 9a4.2 4.2 0 010 6M18 6.5a8 8 0 010 11"/>',
  mute: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" fill="currentColor" stroke="none"/><path d="M16 9.5l5 5M21 9.5l-5 5"/>',
  fullscreen: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  exitFullscreen: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  pip: '<rect x="3" y="5" width="18" height="14" rx="2"/><rect x="12" y="11" width="7" height="5" rx="1" fill="currentColor" stroke="none"/>',
  captions: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M10.4 10.2a2.4 2.4 0 100 3.6M16.6 10.2a2.4 2.4 0 100 3.6"/>',
  hd: '<rect x="2.5" y="4.5" width="19" height="15" rx="3"/><text x="12" y="15.4" text-anchor="middle" font-size="8.5" font-weight="800" fill="currentColor" stroke="none" font-family="system-ui,sans-serif">HD</text>',
  back10: '<path d="M4.5 9.5A8 8 0 1112 20"/><path d="M4 4.5v5h5"/><text x="12" y="15.5" text-anchor="middle" font-size="7.5" font-weight="700" fill="currentColor" stroke="none" font-family="system-ui,sans-serif">10</text>',
  fwd10: '<path d="M19.5 9.5A8 8 0 1012 20"/><path d="M20 4.5v5h-5"/><text x="12" y="15.5" text-anchor="middle" font-size="7.5" font-weight="700" fill="currentColor" stroke="none" font-family="system-ui,sans-serif">10</text>',
  trash: '<path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 12.5h9l1-12.5M10 11v5M14 11v5"/>',
  edit: '<path d="M4 20h4l10.5-10.5-4-4L4 16z"/><path d="M13.5 5.5l4 4"/>',
  gear: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.38a2 2 0 0 0-.73-2.73l-.15-.09a2 2 0 0 1-1-1.74v-.51a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  refresh: '<path d="M20 11a8 8 0 10-2.3 6.3"/><path d="M20 5v6h-6"/>',
  download: '<path d="M12 4v11M7.5 11l4.5 4.5 4.5-4.5M5 19.5h14"/>',
  settings: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2.2"/><circle cx="8" cy="17" r="2.2"/>',
  film: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7.5 4v16M16.5 4v16M3 9h4.5M3 15h4.5M16.5 9H21M16.5 15H21"/>',
  tv: '<rect x="3" y="6.5" width="18" height="12" rx="2.5"/><path d="M8 3.5l4 3 4-3M8 21h8"/>',
  alert: '<path d="M12 4l9 15.5H3z"/><path d="M12 10v4.5M12 17.2v.3"/>',
  external: '<path d="M13 5h6v6M19 5l-8 8M11 7H6.5A1.5 1.5 0 005 8.5v9A1.5 1.5 0 006.5 19h9a1.5 1.5 0 001.5-1.5V13"/>',
  logout: '<path d="M10 5H6.5A1.5 1.5 0 005 6.5v11A1.5 1.5 0 006.5 19H10M15 8l4 4-4 4M19 12H9"/>',
  lock: '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V8a4 4 0 018 0v2.5"/>',
  shield: '<path d="M12 3l7.5 2.8v5.5c0 4.6-3 8.1-7.5 9.7-4.5-1.6-7.5-5.1-7.5-9.7V5.8z"/><path d="M9 12.2l2.1 2.1 4-4"/>',
  list: '<path d="M8 6.5h12M8 12h12M8 17.5h12"/><circle cx="4" cy="6.5" r="1" fill="currentColor" stroke="none"/><circle cx="4" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="4" cy="17.5" r="1" fill="currentColor" stroke="none"/>',
  home: '<path d="M4 11l8-7 8 7v8.5a1 1 0 01-1 1h-4.5V15h-5v5.5H5a1 1 0 01-1-1z"/>',
  star: '<path d="M12 3.8l2.55 5.17 5.7.83-4.13 4.02.98 5.68L12 16.82 6.9 19.5l.98-5.68L3.75 9.8l5.7-.83z"/>',
  sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2.2"/><circle cx="9" cy="17" r="2.2"/>',
};

export function icon(name, size = 20, className = '') {
  const span = document.createElement('span');
  span.className = `icon ${className}`.trim();
  span.setAttribute('aria-hidden', 'true');
  const n = Number(size);
  const dim = Number.isFinite(n) && n > 0 ? String(Math.round(n)) : '20'; // coerce: never interpolate raw input (L28)
  span.innerHTML = `<svg viewBox="0 0 24 24" width="${dim}" height="${dim}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ''}</svg>`;
  return span;
}

/* --------------------------------- formatting --------------------------------- */

export function fmtRuntime(minutes) {
  const m = Number(minutes);
  if (!Number.isFinite(m) || m <= 0) return '';
  if (m < 60) return `${Math.round(m)}m`;
  const h = Math.floor(m / 60);
  const rem = Math.round(m % 60);
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

export function fmtTime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export function fmtDate(dateStr) {
  if (!dateStr) return '';
  const raw = String(dateStr);
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  let d;
  if (dateOnly) {
    // Parse strict YYYY-MM-DD as a local calendar date: new Date('YYYY-MM-DD')
    // is UTC midnight and can shift a day in negative UTC offsets.
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    d = new Date(year, month - 1, day);
    if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return '';
  } else {
    d = new Date(raw);
    if (Number.isNaN(d.getTime())) return '';
  }
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function fmtRating(rating) {
  const r = Number(rating);
  if (!Number.isFinite(r) || r <= 0) return '';
  return r.toFixed(1);
}

export function epCode(season, episode) {
  if (season === 0) return `Special ${episode}`;
  return `S${season} E${episode}`;
}

export function timeAgo(ts) {
  if (!ts) return 'never';
  const diff = Math.max(0, Date.now() - Number(ts));
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function debounce(fn, ms = 250) {
  let t = null;
  const wrapped = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
  wrapped.cancel = () => clearTimeout(t);
  return wrapped;
}

export function watchHref(item, season = null, episode = null) {
  const base = `/watch/${encodeURIComponent(item.slug)}`;
  if (item.type === 'series' && season !== null && episode !== null) {
    return `${base}?season=${season}&episode=${episode}`;
  }
  return base;
}

export function titleHref(item) {
  return `/title/${encodeURIComponent(item.slug)}`;
}

export function personHref(id) {
  return `/person/${encodeURIComponent(id)}`;
}

export function personInitials(name) {
  return String(name || '?')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('') || '?';
}

export function resumeTarget(item) {
  const p = item.progress;
  if (!p) return null;
  const finished = p.duration > 0 && (p.finished || p.percent >= 95);
  if (finished) {
    if (item.type === 'series' && p.next) {
      return { season: p.next.season, episode: p.next.episode, position: 0, percent: 0, next: true };
    }
    return null;
  }
  if (item.type === 'series') {
    return { season: p.season ?? 1, episode: p.episode ?? 1, position: p.position, percent: p.percent };
  }
  return { season: null, episode: null, position: p.position, percent: p.percent };
}

/** Where the detail page's main Watch button should go, given a title detail payload. */
export function watchTargetFor(detail) {
  if (detail.type === 'series') {
    const r = resumeTarget(detail);
    if (r) return { season: r.season, episode: r.episode, label: r.next ? `Next up · ${epCode(r.season, r.episode)}` : `Resume · ${epCode(r.season, r.episode)}` };
    const seasons = detail.seasons || [];
    const first =
      seasons.find((s) => s.episodeCount > 0 && s.season > 0) ||
      seasons.find((s) => s.episodeCount > 0) ||
      seasons[0];
    const season = first ? first.season : 1;
    const firstEp = detail.episodes?.length ? detail.episodes[0].episode : 1;
    return { season, episode: firstEp, label: `Watch ${epCode(season, firstEp)}` };
  }
  const r = resumeTarget(detail);
  if (r) return { season: null, episode: null, label: 'Resume' };
  return { season: null, episode: null, label: 'Watch now' };
}

export function progressLabel(item) {
  const p = item.progress;
  if (!p) return '';
  if (item.type === 'series') {
    const code = epCode(p.season ?? 1, p.episode ?? 1);
    return p.episodeName ? `${code} · ${p.episodeName}` : code;
  }
  const left = p.duration > 0 ? Math.max(0, Math.round((p.duration - p.position) / 60)) : 0;
  return left > 0 ? `${left}m left` : '';
}

/* ----------------------------------- toasts ----------------------------------- */

export function toast(message, kind = 'info', ms = 3600, action = null) {
  const root = document.getElementById('toasts');
  if (!root) return;
  let timer = null;
  let gone = false;
  const dismiss = () => {
    if (gone) return;
    gone = true;
    if (timer !== null) clearTimeout(timer);
    el.classList.remove('show');
    setTimeout(() => el.remove(), 260);
  };
  const kids = [message];
  if (action) {
    kids.push(
      h(
        'button',
        {
          class: 'toast-action',
          type: 'button',
          onclick: () => {
            dismiss();
            action.onClick?.();
          },
        },
        action.label || 'Undo',
      ),
    );
  }
  const el = h(
    'div',
    { class: `toast toast-${kind}${action ? ' has-action' : ''}`, role: 'status' },
    ...kids,
  );
  root.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  timer = setTimeout(dismiss, ms);
}

/* ----------------------------------- modals ----------------------------------- */

const openModals = new Set();

/** Closes every open modal (and runs its onClose cleanup: trailer iframe teardown, etc.). */
export function closeAllModals() {
  for (const modal of [...openModals]) {
    try {
      modal.close();
    } catch (err) {
      console.error('[ui] modal close failed', err);
    }
  }
}

export function openModal({ title, body, footer, wide = false, onClose }) {
  const previouslyFocused = document.activeElement;
  const closeBtn = h('button', { class: 'icon-btn modal-close', type: 'button', 'aria-label': 'Close' }, icon('close', 20));
  const modal = h(
    'div',
    { class: `modal ${wide ? 'modal-wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'modal-head' }, h('h2', null, title), closeBtn),
    h('div', { class: 'modal-body' }, body),
    footer ? h('div', { class: 'modal-foot' }, footer) : null,
  );
  const backdrop = h('div', { class: 'modal-backdrop' }, modal);

  let closing = false;
  let api = null;
  const onKey = (e) => {
    // Only the topmost open modal reacts; stop immediate propagation
    // so stacked modals close one at a time (top-down).
    let top = null;
    for (const open of openModals) top = open;
    if (top !== api) return;
    if (e.key === 'Tab') {
      // Focus trap: aria-modal must not let Tab reach page controls behind.
      const focusables = [...modal.querySelectorAll(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
      )].filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
      return;
    }
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    api.close();
  };
  const close = () => {
    if (closing) return; // double-close within the fade window must not re-fire onClose (L25)
    closing = true;
    document.removeEventListener('keydown', onKey, true);
    if (api) openModals.delete(api);
    backdrop.classList.remove('show');
    setTimeout(() => backdrop.remove(), 160);
    if (typeof onClose === 'function') onClose();
    if (previouslyFocused && typeof previouslyFocused.focus === 'function') previouslyFocused.focus();
  };
  api = { close, modal, backdrop };
  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close();
  });
  document.addEventListener('keydown', onKey, true);
  openModals.add(api);
  document.body.appendChild(backdrop);
  requestAnimationFrame(() => backdrop.classList.add('show'));
  const focusEl = modal.querySelector('input, textarea, select, button:not(.modal-close)');
  if (focusEl) focusEl.focus();
  return api;
}

/* ------------------------------ custom select menu ------------------------------ */

// Styled replacement for native <select> so season/source menus match the site.
// Keeps ARIA listbox semantics, keyboard navigation, outside-click/Escape dismiss
// and viewport-aware flipping.
let openMenuSelect = null;

/** Closes the currently open custom select menu (route changes use this to drop global listeners). */
export function closeMenuSelects({ restoreFocus = false } = {}) {
  const menu = openMenuSelect;
  if (!menu) return;
  menu.close();
  if (restoreFocus) {
    try {
      menu.trigger.focus();
    } catch {
      /* trigger detached */
    }
  }
}

/**
 * Clamps a popover's horizontal viewport position within an edge margin.
 * Returns the clamped viewport-space left and whether it moved.
 */
export function clampMenuLeft({ desiredLeft = 0, menuWidth = 0, viewportWidth = 0, margin = 10 } = {}) {
  const viewport = Number(viewportWidth) || 0;
  const wanted = Number(desiredLeft) || 0;
  if (viewport <= 0) return { left: Math.max(0, wanted), clamped: false };
  const minLeft = Math.max(0, Number(margin) || 0);
  const maxLeft = Math.max(minLeft, viewport - minLeft - (Number(menuWidth) || 0));
  const left = Math.min(Math.max(wanted, minLeft), maxLeft);
  return { left, clamped: left !== wanted };
}

export function createMenuSelect({
  className = '',
  ariaLabel = '',
  placeholder = 'Select…',
  options = [],
  value = null,
  onChange = null,
  disabled = false,
} = {}) {
  let items = [];
  let currentValue = null;
  let selectedIndex = -1;
  let isOpen = false;
  let changeHandler = typeof onChange === 'function' ? onChange : null;

  const labelEl = h('span', { class: 'menu-select-label' });
  const trigger = h(
    'button',
    {
      class: 'menu-select-trigger',
      type: 'button',
      'aria-haspopup': 'listbox',
      'aria-expanded': 'false',
      'aria-label': ariaLabel || placeholder,
      disabled: Boolean(disabled),
    },
    labelEl,
    icon('chevronDown', 15, 'menu-select-arrow'),
  );
  const menu = h('div', {
    class: 'menu-select-menu hidden',
    role: 'listbox',
    'aria-label': ariaLabel || placeholder,
  });
  const root = h('div', { class: `menu-select ${className}`.trim() }, trigger, menu);

  function normalizeOptions(list) {
    return (Array.isArray(list) ? list : []).map((opt) => {
      if (opt && typeof opt === 'object') {
        const primary = opt.primary === null || opt.primary === undefined ? '' : String(opt.primary);
        const description = opt.description === null || opt.description === undefined ? '' : String(opt.description);
        const meta = opt.meta === null || opt.meta === undefined ? '' : String(opt.meta);
        const structured = Boolean(primary || description || meta);
        const label = String(opt.label ?? (primary || opt.value) ?? '');
        const title =
          opt.title !== null && opt.title !== undefined
            ? String(opt.title)
            : structured
              ? [primary || label, description, meta].filter(Boolean).join('\n')
              : label;
        return {
          value: String(opt.value ?? ''),
          label,
          primary,
          description,
          meta,
          title,
          structured,
          disabled: Boolean(opt.disabled),
        };
      }
      const text = String(opt ?? '');
      return { value: text, label: text, primary: '', description: '', meta: '', title: text, structured: false, disabled: false };
    });
  }

  function paintLabel() {
    const selected = selectedIndex >= 0 ? items[selectedIndex] : null;
    labelEl.textContent = selected ? selected.label : placeholder;
    labelEl.classList.toggle('is-placeholder', !selected);
    trigger.title = selected ? selected.title || selected.label : placeholder;
    root.classList.toggle('has-value', Boolean(selected));
  }

  function onDocPointerDown(e) {
    if (root.contains(e.target)) return;
    closeMenu();
  }

  function onDocKeyDown(e) {
    if (!isOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMenu({ restoreFocus: true });
    } else if (e.key === 'Tab') {
      closeMenu({ restoreFocus: true });
    }
  }

  function onViewportChange(e) {
    if (e?.target && menu.contains(e.target)) return;
    closeMenu();
  }

  function closeMenu({ restoreFocus = false } = {}) {
    if (!isOpen) return;
    isOpen = false;
    menu.classList.add('hidden');
    menu.classList.remove('is-up');
    root.classList.remove('is-open');
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onDocPointerDown, true);
    document.removeEventListener('keydown', onDocKeyDown, true);
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('scroll', onViewportChange, true);
    if (openMenuSelect === api) openMenuSelect = null;
    if (restoreFocus) trigger.focus();
  }

  function positionMenu() {
    menu.classList.remove('is-up');
    // Clear any previous viewport clamp so CSS placement is measured fresh.
    menu.style.left = '';
    menu.style.right = '';
    const rect = trigger.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const menuHeight = menu.offsetHeight;
    const margin = 10;
    const spaceBelow = window.innerHeight - rect.bottom;
    if (spaceBelow < menuHeight + margin && rect.top > menuHeight + margin) {
      menu.classList.add('is-up');
    }
    // Wide source menus right-align to a narrow trigger and can extend past the
    // left edge on mobile; clamp the rendered rect horizontally to the viewport.
    const positioned = clampMenuLeft({
      desiredLeft: menuRect.left,
      menuWidth: menuRect.width,
      viewportWidth: window.innerWidth,
      margin,
    });
    if (positioned.clamped) {
      const rootRect = root.getBoundingClientRect();
      const containingLeft = rootRect.left + (root.clientLeft || 0);
      menu.style.left = `${Math.round(positioned.left - containingLeft)}px`;
      menu.style.right = 'auto';
    }
  }

  function renderOptions() {
    // Preserve keyboard focus across live rebuilds (setOptions/setValue while
    // open): replacing the focused option button drops focus to <body> and
    // strands arrow-key navigation with aria-expanded still true.
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const focusedIdx =
      activeEl && menu.contains(activeEl)
        ? [...menu.querySelectorAll('.menu-select-option')].indexOf(activeEl)
        : -1;
    if (!items.length) {
      menu.replaceChildren(h('div', { class: 'menu-select-empty' }, 'No options available'));
      return;
    }
    menu.replaceChildren(
      ...items.map((opt, index) => {
        const selected = index === selectedIndex;
        const body = opt.structured
          ? h(
              'span',
              { class: 'menu-select-option-body' },
              h('span', { class: 'menu-select-option-primary' }, opt.primary || opt.label),
              opt.description ? h('span', { class: 'menu-select-option-description' }, opt.description) : null,
              opt.meta ? h('span', { class: 'menu-select-option-meta' }, opt.meta) : null,
            )
          : h('span', { class: 'menu-select-option-text' }, opt.label);
        return h(
          'button',
          {
            class: `menu-select-option ${opt.structured ? 'is-rich' : ''} ${selected ? 'is-selected' : ''} ${opt.disabled ? 'is-disabled' : ''}`.trim(),
            type: 'button',
            role: 'option',
            'aria-selected': selected ? 'true' : 'false',
            disabled: opt.disabled,
            tabindex: '-1',
            title: opt.title || opt.label,
            onclick: () => chooseIndex(index),
          },
          body,
          h('span', { class: 'menu-select-check' }, selected ? icon('check', 14) : null),
        );
      }),
    );
    if (focusedIdx >= 0) {
      const opts = [...menu.querySelectorAll('.menu-select-option:not(:disabled)')];
      (opts[Math.min(focusedIdx, opts.length - 1)] || opts[0])?.focus?.({ preventScroll: true });
    }
  }

  function chooseIndex(index) {
    const opt = items[index];
    if (!opt || opt.disabled) return;
    const changed = currentValue !== opt.value;
    currentValue = opt.value;
    selectedIndex = index;
    paintLabel();
    closeMenu({ restoreFocus: true });
    if (changed && changeHandler) changeHandler(opt.value, opt);
  }

  function openMenu() {
    if (trigger.disabled || isOpen) return;
    if (openMenuSelect && openMenuSelect !== api) openMenuSelect.close();
    isOpen = true;
    openMenuSelect = api;
    renderOptions();
    menu.classList.remove('hidden');
    root.classList.add('is-open');
    trigger.setAttribute('aria-expanded', 'true');
    positionMenu();
    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('keydown', onDocKeyDown, true);
    window.addEventListener('resize', onViewportChange);
    // Passive: dismissing on scroll must not block compositor scrolling.
    window.addEventListener('scroll', onViewportChange, { capture: true, passive: true });
    const focusTarget =
      menu.querySelector('.menu-select-option[aria-selected="true"]:not(:disabled)') ||
      menu.querySelector('.menu-select-option:not(:disabled)');
    if (focusTarget) focusTarget.focus({ preventScroll: true });
  }

  trigger.addEventListener('click', () => {
    if (isOpen) closeMenu();
    else openMenu();
  });
  trigger.addEventListener('keydown', (e) => {
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !isOpen) {
      e.preventDefault();
      openMenu();
    }
  });
  menu.addEventListener('keydown', (e) => {
    const opts = [...menu.querySelectorAll('.menu-select-option:not(:disabled)')];
    if (!opts.length) return;
    const current = opts.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      opts[(current + 1) % opts.length].focus({ preventScroll: true });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      opts[(current - 1 + opts.length) % opts.length].focus({ preventScroll: true });
    } else if (e.key === 'Home') {
      e.preventDefault();
      opts[0].focus({ preventScroll: true });
    } else if (e.key === 'End') {
      e.preventDefault();
      opts[opts.length - 1].focus({ preventScroll: true });
    }
  });

  const api = {
    root,
    trigger,
    setOptions(nextOptions, { value: nextValue = currentValue } = {}) {
      items = normalizeOptions(nextOptions);
      if (nextValue === null || nextValue === undefined) {
        currentValue = null;
        selectedIndex = -1;
      } else {
        const wanted = String(nextValue);
        selectedIndex = items.findIndex((opt) => opt.value === wanted);
        currentValue = selectedIndex >= 0 ? wanted : null;
      }
      paintLabel();
      if (isOpen) renderOptions();
    },
    setValue(nextValue) {
      if (nextValue === null || nextValue === undefined) {
        currentValue = null;
        selectedIndex = -1;
      } else {
        const wanted = String(nextValue);
        selectedIndex = items.findIndex((opt) => opt.value === wanted);
        currentValue = selectedIndex >= 0 ? wanted : null;
      }
      paintLabel();
      if (isOpen) renderOptions();
    },
    getValue() {
      return currentValue;
    },
    setOnChange(fn) {
      changeHandler = typeof fn === 'function' ? fn : null;
    },
    setDisabled(flag) {
      trigger.disabled = Boolean(flag);
      if (trigger.disabled) closeMenu();
    },
    close() {
      closeMenu();
    },
    destroy() {
      closeMenu();
      root.remove();
    },
  };

  api.setOptions(options, { value });
  return api;
}

/* ------------------------------- shared builders ------------------------------ */

export function cardEl(
  item,
  { href = null, progress = null, onRemove = null, removeLabel = 'Remove', note = '', metaText = null } = {},
) {
  const link = href || titleHref(item);
  const metaParts = [];
  if (item.year) metaParts.push(item.year);
  if (item.type === 'series') metaParts.push(`${item.seasonsCount || 1} season${(item.seasonsCount || 1) === 1 ? '' : 's'}`);
  else if (item.runtime) metaParts.push(fmtRuntime(item.runtime));
  const metaLine = typeof metaText === 'string' ? metaText : metaParts.join(' · ');

  // No aria-label: the link name comes from the visible title + meta text, so
  // both are announced together instead of the title alone.
  const anchor = h(
    'a',
    { class: 'card', href: link, 'data-link': '' },
    h(
      'div',
      { class: 'card-poster' },
      h('img', { src: item.poster, alt: '', loading: 'lazy', decoding: 'async', width: 300, height: 450 }),
      item.rating ? h('span', { class: 'card-rating' }, `★ ${fmtRating(item.rating)}`) : null,
      h('span', { class: 'card-play' }, icon('play', 26)),
      progress
        ? h(
            'div',
            { class: 'card-progress', title: `${Math.round(progress.percent)}% watched` },
            h('span', { style: { width: `${Math.max(3, Math.min(100, progress.percent))}%` } }),
          )
        : null,
    ),
    h(
      'div',
      { class: 'card-body' },
      h('div', { class: 'card-title' }, item.title),
      h('div', { class: 'card-meta' }, metaLine),
      note ? h('div', { class: 'card-note' }, note) : null,
    ),
  );

  if (!onRemove) return anchor;

  const removeBtn = h(
    'button',
    {
      class: 'card-remove icon-btn',
      type: 'button',
      'aria-label': `${removeLabel} ${item.title}`,
      title: removeLabel,
      onclick: (e) => {
        e.preventDefault();
        e.stopPropagation();
        onRemove(item);
      },
    },
    icon('close', 16),
  );
  return h('div', { class: 'card-wrap' }, anchor, removeBtn);
}

export function rowSection(title, items, { seeAllHref = null, renderItem = null, titleAction = null } = {}) {
  const track = h('div', { class: 'row-track' });
  for (const item of items) track.appendChild(renderItem ? renderItem(item) : cardEl(item));

  const prev = h('button', { class: 'row-arrow row-prev icon-btn', type: 'button', 'aria-label': 'Scroll left' }, icon('chevronLeft', 26));
  const next = h('button', { class: 'row-arrow row-next icon-btn', type: 'button', 'aria-label': 'Scroll right' }, icon('chevronRight', 26));

  const step = (dir) => {
    const reduced =
      typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    track.scrollBy({
      left: dir * Math.max(280, track.clientWidth * 0.82),
      behavior: reduced ? 'auto' : 'smooth',
    });
  };
  prev.addEventListener('click', () => step(-1));
  next.addEventListener('click', () => step(1));

  // Coalesce scroll events into one layout read per animation frame.
  let arrowRaf = 0;
  const updateArrows = () => {
    arrowRaf = 0;
    const max = track.scrollWidth - track.clientWidth;
    prev.classList.toggle('is-hidden', track.scrollLeft <= 4);
    next.classList.toggle('is-hidden', track.scrollLeft >= max - 4 || max <= 0);
  };
  const scheduleArrowUpdate = () => {
    if (arrowRaf) return;
    arrowRaf = requestAnimationFrame(updateArrows);
  };
  track.addEventListener('scroll', scheduleArrowUpdate, { passive: true });
  scheduleArrowUpdate();

  return h(
    'section',
    { class: 'row' },
    h(
      'div',
      { class: 'row-head' },
      h(
        'div',
        { class: 'row-title-wrap' },
        h('h2', { class: 'row-title' }, title),
        titleAction,
      ),
      seeAllHref ? h('a', { class: 'row-more', href: seeAllHref, 'data-link': '' }, 'See all', icon('chevronRight', 16)) : null,
    ),
    h('div', { class: 'row-wrap' }, prev, track, next),
  );
}

export function loadingEl(label = 'Loading…') {
  return h('div', { class: 'page-loading' }, h('span', { class: 'spinner' }), h('span', null, label));
}

export function emptyEl(title, text, actions = []) {
  return h(
    'div',
    { class: 'empty-state' },
    h('div', { class: 'empty-mark' }, icon('film', 34)),
    h('h2', null, title),
    text ? h('p', null, text) : null,
    actions.length ? h('div', { class: 'empty-actions' }, actions) : null,
  );
}
