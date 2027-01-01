import { api, getAdminToken, setAdminToken } from './api.js?v=20270101-10';
import {
  h,
  icon,
  toast,
  openModal,
  closeAllModals,
  loadingEl,
  emptyEl,
  fmtRuntime,
  fmtRating,
  epCode,
  timeAgo,
  titleHref,
} from './ui.js?v=20270101-10';

function fmtBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unit]}`;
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

function adminErrorEl(title, text, onRetry) {
  return emptyEl(title, text || 'Something went wrong.', [
    onRetry
      ? h('button', { class: 'btn btn-primary', type: 'button', onclick: onRetry }, icon('refresh', 18), 'Try again')
      : null,
    h('a', { class: 'btn btn-ghost', href: '/', 'data-link': '' }, 'Back to site'),
  ]);
}

/** Admin panel: token gate, overview, stream providers, reports and TMDB import. */
export function adminView(el, ctx) {
  let disposed = false;
  const viewAc = new AbortController();
  const signal = viewAc.signal;
  ctx.setSearchInput('');

  const state = {
    overview: null,
    providers: [],
    reports: [],
    tab: 'overview',
    reportFilter: 'open',
    reportFilterSet: false,
    tmdbQuery: '',
    tmdbResults: null,
    imported: new Map(), // "type:tmdbId" -> slug, survives tab re-renders
  };

  // Auth epoch: bumped on login/sign-out/401 so a slow op started under an
  // old token cannot clear the NEW token when it completes after re-login.
  let authEpoch = 0;
  const adminApi = new Proxy(api.admin, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== 'function') return value;
      return (...args) => {
        const epoch = authEpoch;
        return Promise.resolve(value.apply(target, args)).catch((err) => {
          if (err?.status === 401 && epoch === authEpoch) handle401(epoch);
          throw err;
        });
      };
    },
  });

  function handle401(epoch) {
    if (disposed) return;
    if (epoch !== undefined && epoch !== authEpoch) return; // stale op from a previous login
    authEpoch++;
    closeAllModals();
    setAdminToken('');
    renderLogin('Your admin token was rejected. Enter it again.');
  }

  /* ---------------------------------- login ---------------------------------- */

  function renderLogin(message = '') {
    const input = h('input', {
      class: 'input',
      type: 'password',
      name: 'token',
      placeholder: 'Admin token',
      autocomplete: 'current-password',
      spellcheck: 'false',
      required: true,
    });
    const errBox = h('p', { class: `form-error${message ? '' : ' hidden'}` }, message);
    const btn = h('button', { class: 'btn btn-primary btn-lg', type: 'submit' }, icon('lock', 18), 'Sign in');
    const form = h(
      'form',
      { class: 'form' },
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Admin token'), input),
      errBox,
      h('div', { class: 'form-actions' }, btn),
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const token = input.value.trim();
      if (!token || btn.disabled) return;
      btn.disabled = true;
      errBox.classList.add('hidden');
      try {
        await adminApi.auth(token, signal);
        if (disposed) return;
        setAdminToken(token);
        authEpoch++;
        await boot();
      } catch (err) {
        if (disposed || err?.name === 'AbortError') return;
        errBox.textContent = err.message || 'That token did not work.';
        errBox.classList.remove('hidden');
        btn.disabled = false;
        input.select();
      }
    });
    mountKids(
      el,
      h(
        'div',
        { class: 'page page-admin admin-gate' },
        h(
          'div',
          { class: 'admin-card admin-login' },
          h('div', { class: 'admin-login-mark' }, icon('lock', 30)),
          h('h1', null, 'Admin'),
          h(
            'p',
            { class: 'page-sub' },
            'Enter the admin token. It is printed in the server log at start and stored in data/admin-token.txt (or set with ADMIN_TOKEN).',
          ),
          form,
        ),
      ),
    );
    input.focus();
  }

  /* ----------------------------------- boot ----------------------------------- */

  async function boot() {
    if (disposed) return;
    mountKids(el, loadingEl('Loading admin…'));
    try {
      const [overview, providersRes, reportsRes] = await Promise.all([
        adminApi.overview(signal),
        adminApi.providers(signal),
        adminApi.reports(signal),
      ]);
      if (disposed) return;
      state.overview = overview;
      state.providers = providersRes.providers || [];
      state.reports = reportsRes.reports || [];
      renderDashboard();
    } catch (err) {
      if (disposed || err?.name === 'AbortError') return;
      if (err?.status === 401) {
                return;
      }
      mountKids(
        el,
        h(
          'div',
          { class: 'page page-admin' },
          adminErrorEl('Could not load the admin panel', err.message, () => boot()),
        ),
      );
    }
  }

  let refreshSeq = 0;
  /** Returns true when fresh data rendered; false leaves callers to re-enable their controls (L37). */
  async function refreshData() {
    if (disposed) return false;
    const seq = ++refreshSeq;
    try {
      const [overview, providersRes, reportsRes] = await Promise.all([
        adminApi.overview(signal),
        adminApi.providers(signal),
        adminApi.reports(signal),
      ]);
      if (disposed || seq !== refreshSeq) return false;
      state.overview = overview;
      state.providers = providersRes.providers || [];
      state.reports = reportsRes.reports || [];
      renderDashboard();
      return true;
    } catch (err) {
      if (disposed || err?.name === 'AbortError') return false;
      if (err?.status === 401) {
                return false;
      }
      toast(err.message || 'Could not refresh admin data.', 'error');
      return false;
    }
  }

  /* -------------------------------- dashboard -------------------------------- */

  function renderDashboard() {
    const ov = state.overview;
    if (!ov) {
      boot();
      return;
    }
    // Preserve keyboard focus across full rebuilds (tab clicks, refreshes):
    // remember the focused element's focus-key and restore it after mount.
    const focusedKey =
      typeof document !== 'undefined' ? document.activeElement?.dataset?.focusKey || null : null;
    const tabs = [
      ['overview', 'Overview', null],
      ['providers', 'Providers', String(ov.providers.total)],
      ['reports', 'Reports', ov.reportsOpen ? String(ov.reportsOpen) : null],
      ['catalog', 'Catalog', null],
    ];
    const tabBar = h(
      'div',
      { class: 'admin-tabs', role: 'tablist' },
      tabs.map(([key, label, badge]) =>
        h(
          'button',
          {
            class: `admin-tab ${state.tab === key ? 'is-active' : ''}`,
            type: 'button',
            'data-focus-key': `tab-${key}`,
            role: 'tab',
            'aria-selected': state.tab === key ? 'true' : 'false',
            onclick: () => {
              if (state.tab === key) return;
              state.tab = key;
              renderDashboard();
            },
          },
          label,
          badge ? h('span', { class: 'admin-tab-badge' }, badge) : null,
        ),
      ),
    );

    let panel;
    if (state.tab === 'providers') panel = providersTab();
    else if (state.tab === 'reports') panel = reportsTab();
    else if (state.tab === 'catalog') panel = catalogTab();
    else panel = overviewTab();

    mountKids(
      el,
      h(
        'div',
        { class: 'page page-admin' },
        h(
          'div',
          { class: 'admin-head' },
          h(
            'div',
            null,
            h('h1', { class: 'page-title' }, 'Admin'),
            h('p', { class: 'page-sub' }, `${ov.siteName} v${ov.version} — manage sources, reports and catalog.`),
          ),
          h(
            'button',
            {
              class: 'btn btn-ghost btn-sm',
              type: 'button',
              onclick: () => {
                authEpoch++;
                closeAllModals();
                setAdminToken('');
                renderLogin();
              },
            },
            icon('logout', 18),
            'Sign out',
          ),
        ),
        tabBar,
        h('div', { class: 'admin-panel', role: 'tabpanel' }, panel),
      ),
    );
    if (focusedKey && typeof document !== 'undefined') {
      const target = el.querySelector(`[data-focus-key="${focusedKey}"]`);
      if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
    }
  }

  /* --------------------------------- overview --------------------------------- */

  function statCard(label, value, hint, tone = '') {
    return h(
      'div',
      { class: `stat-card ${tone}` },
      h('div', { class: 'stat-label' }, label),
      h('div', { class: 'stat-value' }, String(value)),
      hint ? h('div', { class: 'stat-hint' }, hint) : null,
    );
  }

  function sysRow(label, value, ok) {
    return h(
      'div',
      { class: 'sys-row' },
      h('span', { class: 'sys-label' }, label),
      h('span', { class: `sys-value ${ok ? 'is-ok' : 'is-warn'}` }, value),
    );
  }

  function overviewTab() {
    const ov = state.overview;
    const c = ov.catalog;
    const mem = ov.memory || null;
    const memScope = mem?.effective?.scope === 'container' ? 'container limit' : 'system RAM';
    const memCards = mem
      ? [
          statCard(
            'Memory used',
            fmtBytes(mem.effective.used),
            `of ${fmtBytes(mem.effective.total)} ${memScope} · ${mem.effective.percentUsed}%`,
            mem.effective.percentUsed >= 85 ? 'stat-warn' : '',
          ),
          statCard('Memory available', fmtBytes(mem.effective.available), `free within ${memScope}`, mem.effective.percentUsed >= 85 ? 'stat-warn' : ''),
          statCard(
            'Node process RSS',
            fmtBytes(mem.process.rss),
            `heap ${fmtBytes(mem.process.heapUsed)} / ${fmtBytes(mem.process.heapTotal)}`,
          ),
        ]
      : [];
    const memRows = [];
    if (mem) {
      const sysPct = mem.system.total > 0 ? (mem.system.used / mem.system.total) * 100 : 0;
      memRows.push(
        sysRow(
          'System memory',
          `${fmtBytes(mem.system.used)} used · ${fmtBytes(mem.system.available)} available / ${fmtBytes(mem.system.total)}`,
          sysPct < 85,
        ),
      );
      if (mem.container && mem.container.limit !== null) {
        const cPct = mem.container.limit > 0 ? (mem.container.used / mem.container.limit) * 100 : 0;
        memRows.push(
          sysRow(
            'Container memory',
            `${fmtBytes(mem.container.used)} used · ${fmtBytes(mem.container.available)} available / ${fmtBytes(mem.container.limit)}`,
            cPct < 85,
          ),
        );
      } else {
        memRows.push(sysRow('Container memory', 'No cgroup cap — host RAM applies', true));
      }
      memRows.push(
        sysRow(
          'Node process memory',
          `RSS ${fmtBytes(mem.process.rss)} · heap ${fmtBytes(mem.process.heapUsed)} / ${fmtBytes(mem.process.heapTotal)}`,
          true,
        ),
      );
      memRows.push(
        sysRow('Memory sampled', new Date(mem.sampledAt).toLocaleTimeString(), true),
      );
    }

    const syncBtn = ov.tmdb
      ? h(
          'button',
          {
            class: 'btn btn-primary',
            type: 'button',
            onclick: async () => {
              if (syncBtn.disabled) return;
              syncBtn.disabled = true;
              syncBtn.replaceChildren(icon('refresh', 18), 'Syncing…');
              try {
                const res = await adminApi.sync(signal);
                if (disposed) return;
                toast(`TMDB sync done — ${res.succeeded} collection${res.succeeded === 1 ? '' : 's'} refreshed.`, 'ok');
                if (!(await refreshData())) {
                  if (disposed) return;
                  syncBtn.disabled = false;
                  syncBtn.replaceChildren(icon('refresh', 18), 'Sync TMDB collections');
                }
              } catch (err) {
                if (disposed || err?.name === 'AbortError') return;
                if (err?.status === 401) return;
                toast(err.message || 'TMDB sync failed.', 'error');
                if (!disposed) {
                  syncBtn.disabled = false;
                  syncBtn.replaceChildren(icon('refresh', 18), 'Sync TMDB now');
                }
              }
            },
          },
          icon('refresh', 18),
          'Sync TMDB now',
        )
      : null;

    return h(
      'div',
      { class: 'admin-tab-panel' },
      h(
        'div',
        { class: 'stat-grid' },
        statCard('Titles', c.total, `${c.movies} movies · ${c.series} series`),
        statCard('Episodes', c.episodes, `${c.tmdb} TMDB titles in catalog`),
        statCard('Providers', `${ov.providers.enabled} / ${ov.providers.total}`, `${ov.providers.direct} direct · ${ov.providers.embed} embed`),
        statCard('Open reports', ov.reportsOpen, 'submitted from the site', ov.reportsOpen ? 'stat-warn' : ''),
        statCard('Watchlist saves', ov.watchlistEntries, 'across all browsers'),
        statCard('Resume points', ov.progressEntries, 'stored playback positions'),
        ...memCards,
      ),
      h(
        'div',
        { class: 'admin-split' },
        h(
          'div',
          { class: 'admin-card' },
          h('h2', { class: 'section-title' }, 'System'),
          h(
            'div',
            { class: 'sys-list' },
            sysRow('TMDB metadata', ov.tmdb ? 'Connected' : 'Not configured', ov.tmdb),
            sysRow('ffprobe codec gate', ov.ffprobe ? 'Available' : 'Not found — container check only', ov.ffprobe),
            ...memRows,
            sysRow('Admin token source', ov.adminTokenFromEnv ? 'ADMIN_TOKEN env' : 'data/admin-token.txt', true),
            sysRow(
              'Collections last synced',
              ov.collectionsSyncedAt ? timeAgo(ov.collectionsSyncedAt) : 'never',
              Boolean(ov.collectionsSyncedAt),
            ),
          ),
          syncBtn ? h('div', { class: 'admin-card-actions' }, syncBtn) : null,
        ),
        h(
          'div',
          { class: 'admin-card' },
          h('h2', { class: 'section-title' }, 'How playback stays browser-safe'),
          h(
            'ul',
            { class: 'admin-list' },
            h('li', null, 'Every direct provider URL is fetched first — HTTP range check plus ffprobe codec allowlist (H.264, VP8, VP9, AV1 video; AAC, MP3, Opus, Vorbis, FLAC audio).'),
            h('li', null, 'Streams that fail the check are hidden from the site and listed under the player as skipped with a reason.'),
            h('li', null, 'Every source carries a signed /api/proxy URL (HLS/DASH manifests rewritten, range passthrough for MP4). HLS/DASH sources also carry a manifest-only proxy URL that fetches just the manifest server-side while variants and segments load directly from the provider. Sources that need no upstream headers also offer a direct link: the player asks the viewer first (Play direct / Use full proxy), remembers the choice for the tab, falls back from direct to manifest-only (HLS/DASH) automatically, and asks before using the full proxy if playback still fails.'),
          ),
        ),
      ),
    );
  }

  /* --------------------------------- providers --------------------------------- */

  function providersTab() {
    const list = h('div', { class: 'provider-list' });
    for (const p of state.providers) list.appendChild(providerRow(p));

    return h(
      'div',
      { class: 'admin-tab-panel' },
      h(
        'div',
        { class: 'admin-panel-head' },
        h(
          'div',
          null,
          h('h2', { class: 'section-title' }, 'Stream providers'),
          h(
            'p',
            { class: 'form-hint' },
            'Direct providers are verified (HTTP + ffprobe codecs) before any stream is listed. Placeholders: {tmdb} {imdb} {id} {season} {episode} {type} {title}. Lower priority runs first.',
          ),
        ),
        h(
          'button',
          { class: 'btn btn-primary', type: 'button', onclick: () => openProviderModal(null) },
          icon('plus', 18),
          'Add provider',
        ),
      ),
      list,
    );
  }

  function providerRow(p) {
    const resultEl = h('div', { class: 'provider-test-result hidden' });

    const testBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, icon('refresh', 16), 'Test');
    testBtn.addEventListener('click', async () => {
      if (testBtn.disabled) return;
      testBtn.disabled = true;
      resultEl.classList.remove('hidden');
      resultEl.className = 'provider-test-result';
      resultEl.textContent = 'Testing…';
      try {
        const res = await adminApi.testProviderById(p.id, signal);
        if (disposed) return;
        const lines = (res.results || []).map(
          (r) => `${r.target}: ${r.ok ? 'OK' : 'FAILED'} — ${r.detail || ''}`,
        );
        resultEl.className = `provider-test-result ${res.ok ? 'is-ok' : 'is-err'}`;
        resultEl.replaceChildren(...lines.map((line) => h('div', null, line)));
      } catch (err) {
        if (disposed || err?.name === 'AbortError') return;
        if (err?.status === 401) {
                    return;
        }
        resultEl.className = 'provider-test-result is-err';
        resultEl.textContent = err.message || 'Test failed.';
      } finally {
        if (!disposed) testBtn.disabled = false;
      }
    });

    const toggleBtn = h(
      'button',
      {
        class: `toggle ${p.enabled ? 'is-on' : ''}`,
        type: 'button',
        role: 'switch',
        'aria-checked': p.enabled ? 'true' : 'false',
        'aria-label': `${p.enabled ? 'Disable' : 'Enable'} ${p.name}`,
        title: p.enabled ? 'Enabled — click to disable' : 'Disabled — click to enable',
      },
      h('span', { class: 'toggle-knob' }),
    );
    toggleBtn.addEventListener('click', async () => {
      if (toggleBtn.disabled) return;
      toggleBtn.disabled = true;
      try {
        await adminApi.saveProvider({ id: p.id, enabled: !p.enabled }, signal);
        if (disposed) return;
        toast(`${p.name} ${p.enabled ? 'disabled' : 'enabled'}.`, 'ok');
        if (!(await refreshData())) {
          if (disposed) return;
          toggleBtn.disabled = false;
        }
      } catch (err) {
        if (disposed || err?.name === 'AbortError') return;
        if (err?.status === 401) {
                    return;
        }
        toast(err.message || 'Could not update provider.', 'error');
        if (!disposed) toggleBtn.disabled = false;
      }
    });

    const editBtn = h(
      'button',
      { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => openProviderModal(p) },
      icon('settings', 16),
      'Edit',
    );

    const delBtn = h(
      'button',
      { class: 'btn btn-ghost btn-sm btn-danger-ghost', type: 'button' },
      icon('trash', 16),
      'Delete',
    );
    delBtn.addEventListener('click', () => openDeleteModal(p));
    const actions = [toggleBtn, testBtn, editBtn, delBtn];

    const kindBadgeClass = p.kind === 'direct' ? 'badge-ok' : p.kind === 'embed' ? 'badge-soft' : 'badge-accent';
    const languageMeta = [];
    if (p.language) languageMeta.push(h('span', { class: 'badge' }, `Language: ${p.language}`));
    if (Array.isArray(p.subtitleLanguages) && p.subtitleLanguages.length) {
      languageMeta.push(h('span', { class: 'badge badge-soft' }, `Subtitles: ${p.subtitleLanguages.join(', ')}`));
    }

    return h(
      'div',
      { class: `provider-row ${p.enabled ? '' : 'is-disabled'}` },
      h(
        'div',
        { class: 'provider-main' },
        h(
          'div',
          { class: 'provider-name-row' },
          h('span', { class: 'provider-name' }, p.name),
          h('span', { class: `badge ${kindBadgeClass}` }, p.kind),
          h('span', { class: 'provider-priority' }, `priority ${p.priority}`),
          !p.enabled ? h('span', { class: 'badge badge-soft' }, 'disabled') : null,
        ),
        languageMeta.length ? h('div', { class: 'provider-meta' }, languageMeta) : null,
        p.note ? h('p', { class: 'provider-note' }, p.note) : null,
        p.movieUrl || p.seriesUrl
          ? h(
              'div',
              { class: 'provider-templates' },
              p.movieUrl ? h('div', null, h('span', { class: 'tpl-tag' }, 'Movie'), h('code', null, p.movieUrl)) : null,
              p.seriesUrl ? h('div', null, h('span', { class: 'tpl-tag' }, 'Series'), h('code', null, p.seriesUrl)) : null,
            )
          : null,
        p.kind === 'embed'
          ? h('p', { class: 'form-hint' }, 'Embed URLs load in the visitor browser. Test probes the page for WAF/captcha checks and framing headers; playback still happens in the viewer browser.')
          : null,
        resultEl,
      ),
      h('div', { class: 'provider-actions' }, actions),
    );
  }

  function openDeleteModal(p) {
    const modalAc = new AbortController();
    const modal = openModal({
      title: `Delete “${p.name}”?`,
      body: h(
        'p',
        { class: 'modal-lead' },
        'This provider and its URL templates will be removed. Titles that only had streams from this provider will show no playable sources until another provider covers them.',
      ),
      footer: [
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => modal.close() }, 'Cancel'),
        h(
          'button',
          {
            class: 'btn btn-danger',
            type: 'button',
            onclick: async (e) => {
              const btn = e.currentTarget;
              if (!btn || btn.disabled) return;
              btn.disabled = true;
              try {
                await adminApi.deleteProvider(p.id, modalAc.signal);
                if (disposed) return;
                modal.close();
                toast(`Deleted provider “${p.name}”.`, 'ok');
                await refreshData(); // false = stale list; toast already warned
              } catch (err) {
                if (disposed || err?.name === 'AbortError') return;
                if (err?.status === 401) {
                  modal.close();
                                    return;
                }
                toast(err.message || 'Could not delete provider.', 'error');
                btn.disabled = false;
              }
            },
          },
          icon('trash', 18),
          'Delete provider',
        ),
      ],
      onClose: () => modalAc.abort(),
    });
  }

  function openProviderModal(existing) {
    const isEdit = Boolean(existing);

    const field = (labelText, inputEl, hintText) =>
      h(
        'label',
        { class: 'field' },
        h('span', { class: 'field-label' }, labelText),
        inputEl,
        hintText ? h('span', { class: 'form-hint' }, hintText) : null,
      );

    const idInput = h('input', {
      class: 'input',
      type: 'text',
      value: existing?.id || '',
      placeholder: 'auto from name',
      disabled: isEdit,
      spellcheck: 'false',
      maxlength: '50',
    });
    const nameInput = h('input', {
      class: 'input',
      type: 'text',
      value: existing?.name || '',
      placeholder: 'My Stream CDN',
      maxlength: '60',
    });
    const kindSelect = h(
      'select',
      { class: 'select' },
      h('option', { value: 'direct', selected: (existing?.kind || 'direct') === 'direct' }, 'Direct — MP4 / WebM / MKV / MOV / HLS / DASH verified (direct when header-free; manifest-only fallback, full proxy on request)'),
      h('option', { value: 'embed', selected: existing?.kind === 'embed' }, 'Embed — third-party iframe'),
    );
    const movieInput = h('input', {
      class: 'input',
      type: 'text',
      value: existing?.movieUrl || '',
      placeholder: 'https://cdn.example.com/movie/{tmdb}.mp4',
      spellcheck: 'false',
    });
    const seriesInput = h('input', {
      class: 'input',
      type: 'text',
      value: existing?.seriesUrl || '',
      placeholder: 'https://cdn.example.com/series/{tmdb}/s{season}e{episode}.m3u8',
      spellcheck: 'false',
    });
    const headersInput = h('textarea', {
      class: 'input mono',
      rows: '3',
      placeholder: '{"Referer": "https://example.com/"}',
      spellcheck: 'false',
    });
    headersInput.value = existing ? JSON.stringify(existing.headers || {}, null, 2) : '{}';
    const priorityInput = h('input', {
      class: 'input',
      type: 'number',
      min: '0',
      max: '1000',
      step: '1',
      value: String(existing?.priority ?? 100),
    });
    const enabledInput = h('input', { type: 'checkbox', checked: existing ? existing.enabled : true });
    const languageInput = h('input', {
      class: 'input',
      type: 'text',
      value: existing?.language || '',
      placeholder: 'en',
      maxlength: '16',
      spellcheck: 'false',
      autocomplete: 'off',
    });
    const subtitlesInput = h('input', {
      class: 'input',
      type: 'text',
      value: Array.isArray(existing?.subtitleLanguages) ? existing.subtitleLanguages.join(', ') : '',
      placeholder: 'en, es, fr',
      maxlength: '200',
      spellcheck: 'false',
      autocomplete: 'off',
    });
    const noteInput = h('textarea', {
      class: 'input',
      rows: '2',
      maxlength: '300',
      placeholder: 'Where this stream comes from',
    });
    noteInput.value = existing?.note || '';

    const errBox = h('p', { class: 'form-error hidden' });
    const resultBox = h('div', { class: 'provider-test-result hidden' });
    const saveBtn = h('button', { class: 'btn btn-primary', type: 'button' }, isEdit ? 'Save changes' : 'Add provider');
    const testBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, icon('refresh', 18), 'Test template');

    function buildPayload() {
      const payload = {
        name: nameInput.value.trim(),
        kind: kindSelect.value,
        movieUrl: movieInput.value.trim(),
        seriesUrl: seriesInput.value.trim(),
        headers: headersInput.value.trim() || '{}',
        priority: Number(priorityInput.value),
        enabled: enabledInput.checked,
        note: noteInput.value.trim(),
        language: languageInput.value.trim(),
        subtitleLanguages: subtitlesInput.value.trim(),
      };
      if (!isEdit && idInput.value.trim()) payload.id = idInput.value.trim();
      return payload;
    }

    const form = h(
      'div',
      { class: 'form provider-form' },
      h(
        'div',
        { class: 'form-grid' },
        isEdit ? null : field('ID (optional)', idInput, 'URL-safe short name; generated from the name when blank.'),
        field('Name', nameInput),
      ),
      field('Kind', kindSelect),
      field(
        'Movie URL template',
        movieInput,
        'Must contain {tmdb}, {imdb} or {id}. Leave blank if this provider has no movies.',
      ),
      field(
        'Series URL template',
        seriesInput,
        'Must contain {tmdb}/{imdb}/{id} plus {season} and {episode}. Leave blank if this provider has no series.',
      ),
      field('Upstream headers (JSON)', headersInput, 'Optional. Allowed keys: Referer, User-Agent, Origin, Accept-Language.'),
      h(
        'div',
        { class: 'form-grid' },
        field(
          'Stream language',
          languageInput,
          'Optional ISO code like en or pt-br; ranks sources for viewer preferences.',
        ),
        field(
          'Subtitle languages',
          subtitlesInput,
          'Optional comma-separated codes, e.g. en, es, pt-br.',
        ),
      ),
      h(
        'div',
        { class: 'form-grid' },
        field('Priority', priorityInput, 'Lower runs first.'),
        h(
          'label',
          { class: 'field field-inline' },
          h('span', { class: 'field-label' }, 'Enabled'),
          h('span', { class: 'checkbox-row' }, enabledInput, h('span', null, 'List streams from this provider')),
        ),
      ),
      field('Note', noteInput),
      resultBox,
      errBox,
    );

    const footer = [
      h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => modal.close() }, 'Cancel'),
      testBtn,
      saveBtn,
    ];

    const modalAc = new AbortController();
    const modal = openModal({
      title: isEdit ? `Edit provider — ${existing.name}` : 'Add provider',
      body: form,
      footer,
      wide: true,
      // Cancel/Escape aborts in-flight test/save instead of letting the
      // mutation land (and toast/refresh) over whatever is on screen now.
      onClose: () => modalAc.abort(),
    });

    if (testBtn) {
      testBtn.addEventListener('click', async () => {
        if (testBtn.disabled) return;
        testBtn.disabled = true;
        resultBox.classList.remove('hidden');
        resultBox.className = 'provider-test-result';
        resultBox.textContent = 'Testing…';
        try {
          const payload = buildPayload();
          if (!payload.name) payload.name = 'Draft test';
          const res = await adminApi.testProvider(payload, modalAc.signal);
          if (disposed) return;
          const lines = (res.results || []).map(
            (r) => `${r.target}: ${r.ok ? 'OK' : 'FAILED'} — ${r.detail || ''}${r.url ? ` (${r.url})` : ''}`,
          );
          resultBox.className = `provider-test-result ${res.ok ? 'is-ok' : 'is-err'}`;
          resultBox.replaceChildren(...lines.map((line) => h('div', null, line)));
        } catch (err) {
          if (disposed || err?.name === 'AbortError') return;
          if (err?.status === 401) {
            modal.close();
                        return;
          }
          resultBox.className = 'provider-test-result is-err';
          resultBox.textContent = err.message || 'Test failed.';
        } finally {
          if (!disposed) testBtn.disabled = false;
        }
      });
    }

    saveBtn.addEventListener('click', async () => {
      if (saveBtn.disabled) return;
      saveBtn.disabled = true;
      errBox.classList.add('hidden');
      try {
        await adminApi.saveProvider(buildPayload(), modalAc.signal);
        if (disposed) return;
        modal.close();
        toast(isEdit ? `Saved “${nameInput.value.trim() || existing.name}”.` : `Added “${nameInput.value.trim()}”.`, 'ok');
        if (!(await refreshData())) {
          if (disposed) return;
          saveBtn.disabled = false;
        }
      } catch (err) {
        if (disposed || err?.name === 'AbortError') return;
        if (err?.status === 401) {
          modal.close();
                    return;
        }
        errBox.textContent = err.message || 'Could not save provider.';
        errBox.classList.remove('hidden');
        saveBtn.disabled = false;
      }
    });
  }

  /* ---------------------------------- reports ---------------------------------- */

  function reportsTab() {
    const reports = state.reports || [];
    const filter = state.reportFilter;
    const counts = {
      open: reports.filter((r) => !r.resolved).length,
      resolved: reports.filter((r) => r.resolved).length,
      all: reports.length,
    };
    const shown = reports.filter((r) =>
      filter === 'all' ? true : filter === 'open' ? !r.resolved : r.resolved,
    );
    const chips = h(
      'div',
      { class: 'chips', role: 'group', 'aria-label': 'Filter reports' },
      [
        ['open', 'Open'],
        ['resolved', 'Resolved'],
        ['all', 'All'],
      ].map(([key, label]) =>
        h(
          'button',
          {
            class: `chip ${filter === key ? 'is-active' : ''}`,
            type: 'button',
            'aria-pressed': filter === key ? 'true' : 'false',
            onclick: () => {
              state.reportFilter = key;
              renderDashboard();
            },
          },
          label,
          h('span', { class: 'chip-count' }, String(counts[key])),
        ),
      ),
    );

    const list = h('div', { class: 'report-list' });
    if (!shown.length) {
      mountKids(
        list,
        h(
          'p',
          { class: 'muted-note' },
          filter === 'open' && counts.all > 0
            ? 'No open reports — everything is resolved.'
            : 'No reports here yet. When a visitor hits “Report a problem” on a title or in the player, it lands here.',
        ),
      );
    } else {
      for (const r of shown) list.appendChild(reportRow(r));
    }

    return h(
      'div',
      { class: 'admin-tab-panel' },
      h(
        'div',
        { class: 'admin-panel-head' },
        h('div', null, h('h2', { class: 'section-title' }, 'Playback reports'), h('p', { class: 'form-hint' }, 'Visitor-submitted problems from the title page and the player fail screen.')),
        chips,
      ),
      list,
    );
  }

  function reportRow(r) {
    const resolveBtn = h(
      'button',
      { class: 'btn btn-ghost btn-sm', type: 'button' },
      icon('check', 16),
      'Mark resolved',
    );
    resolveBtn.addEventListener('click', async () => {
      if (resolveBtn.disabled) return;
      resolveBtn.disabled = true;
      try {
        await adminApi.resolveReport(r.id, signal);
        if (disposed) return;
        toast(`Report #${r.id} resolved.`, 'ok');
        if (!(await refreshData())) {
          if (disposed) return;
          resolveBtn.disabled = false;
        }
      } catch (err) {
        if (disposed || err?.name === 'AbortError') return;
        if (err?.status === 401) {
                    return;
        }
        toast(err.message || 'Could not resolve report.', 'error');
        if (!disposed) resolveBtn.disabled = false;
      }
    });

    return h(
      'div',
      { class: `report-row ${r.resolved ? 'is-resolved' : ''}` },
      h(
        'div',
        { class: 'report-main' },
        h(
          'div',
          { class: 'report-head-line' },
          h('span', { class: 'report-id' }, `#${r.id}`),
          r.slug
            ? h('a', { class: 'report-title', href: titleHref({ slug: r.slug }), 'data-link': '' }, r.title)
            : h('span', { class: 'report-title' }, r.title || r.titleId || 'Unknown title'),
          r.season !== null && r.season !== undefined
            ? h('span', { class: 'badge' }, epCode(r.season, r.episode))
            : null,
          r.providerId ? h('span', { class: 'badge badge-soft' }, r.providerId) : null,
          h(
            'span',
            { class: 'report-time', title: new Date(r.createdAt).toLocaleString() },
            timeAgo(r.createdAt),
          ),
        ),
        h('p', { class: 'report-note' }, r.note || '(no note)'),
      ),
      h('div', { class: 'report-actions' }, r.resolved ? h('span', { class: 'badge badge-ok' }, 'Resolved') : resolveBtn),
    );
  }

  /* ---------------------------------- catalog ---------------------------------- */

  function catalogTab() {
    const ov = state.overview;
    const wrap = h('div', { class: 'admin-tab-panel' });
    const c = ov.catalog;

    wrap.appendChild(
      h(
        'div',
        { class: 'stat-grid stat-grid-compact' },
        statCard('Titles', c.total, `${c.movies} movies · ${c.series} series`),
        statCard('TMDB titles', c.tmdb, 'live metadata rows'),
        statCard('Episodes', c.episodes, 'across all series'),
      ),
    );

    if (!ov.tmdb) {
      wrap.appendChild(
        h(
          'div',
          { class: 'admin-note' },
          h('h3', null, 'TMDB metadata is off'),
          h(
            'p',
            null,
            'Add TMDB_API_KEY (v3 key) or TMDB_READ_TOKEN (v4 read access token) to .env and restart the server to turn on live collections, search, details and seasons. The catalog stays empty until TMDB is configured.',
          ),
        ),
      );
      return wrap;
    }

    const input = h('input', {
      class: 'input',
      type: 'search',
      placeholder: 'Search TMDB for a movie or series…',
      value: state.tmdbQuery || '',
      'aria-label': 'Search TMDB',
    });
    const searchBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, icon('search', 18), 'Search');
    const resultsHost = h('div', { class: 'tmdb-results' });
    const form = h('form', { class: 'tmdb-search-form' }, input, searchBtn);

    function renderTmdbResults() {
      const items = state.tmdbResults;
      if (items === null) {
        mountKids(resultsHost);
        return;
      }
      if (!items.length) {
        mountKids(resultsHost, h('p', { class: 'muted-note' }, 'No TMDB matches. Try another spelling.'));
        return;
      }
      mountKids(
        resultsHost,
        items.map((item) => {
          const key = `${item.type}:${item.tmdbId}`;
          const importedSlug = state.imported.get(key);
          const importBtn = importedSlug
            ? h(
                'a',
                { class: 'btn btn-ghost btn-sm', href: `/title/${encodeURIComponent(importedSlug)}`, 'data-link': '' },
                icon('check', 16),
                'Open title',
              )
            : h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, 'Import');
          if (!importedSlug) {
            importBtn.addEventListener('click', async () => {
              if (importBtn.disabled) return;
              importBtn.disabled = true;
              importBtn.textContent = 'Importing…';
              try {
                const res = await adminApi.importTitle({ type: item.type, tmdbId: item.tmdbId }, signal);
                if (disposed) return;
                toast(`Imported “${res.title?.title || item.title}”.`, 'ok');
                if (res.title?.slug) state.imported.set(key, res.title.slug);
                if (!(await refreshData())) {
                  if (disposed) return;
                  importBtn.disabled = false;
                  importBtn.textContent = 'Import';
                }
              } catch (err) {
                if (disposed || err?.name === 'AbortError') return;
                if (err?.status === 401) {
                                    return;
                }
                toast(err.message || 'Import failed.', 'error');
                if (disposed) return;
                importBtn.disabled = false;
                importBtn.textContent = 'Import';
              }
            });
          }
          return h(
            'div',
            { class: 'tmdb-row' },
            item.poster ? h('img', { class: 'tmdb-poster', src: item.poster, alt: '', loading: 'lazy', width: 60, height: 90 }) : null,
            h(
              'div',
              { class: 'tmdb-info' },
              h(
                'div',
                { class: 'tmdb-title-line' },
                h('span', { class: 'tmdb-title' }, item.title),
                h('span', { class: `badge ${item.type === 'series' ? 'badge-soft' : 'badge-accent'}` }, item.type === 'series' ? 'Series' : 'Film'),
                item.year ? h('span', { class: 'tmdb-year' }, String(item.year)) : null,
                item.rating ? h('span', { class: 'tmdb-rating' }, `★ ${fmtRating(item.rating)}`) : null,
                h('span', { class: 'tmdb-id' }, `TMDB ${item.tmdbId}`),
              ),
              item.overview ? h('p', { class: 'tmdb-overview' }, item.overview) : null,
            ),
            h('div', { class: 'tmdb-actions' }, importBtn),
          );
        }),
      );
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = input.value.trim();
      if (!q || searchBtn.disabled) return;
      state.tmdbQuery = q;
      searchBtn.disabled = true;
      mountKids(resultsHost, loadingEl('Searching TMDB…'));
      try {
        const res = await adminApi.tmdbSearch(q, signal);
        if (disposed) return;
        state.tmdbResults = res.items || [];
        renderTmdbResults();
      } catch (err) {
        if (disposed || err?.name === 'AbortError') return;
        if (err?.status === 401) {
                    return;
        }
        mountKids(resultsHost, h('p', { class: 'form-error' }, err.message || 'TMDB search failed.'));
      } finally {
        if (!disposed) searchBtn.disabled = false;
      }
    });

    wrap.appendChild(
      h(
        'div',
        { class: 'admin-card' },
        h('h2', { class: 'section-title' }, 'Add from TMDB'),
        h(
          'p',
          { class: 'form-hint' },
          'Search TMDB and import a movie or series into the local catalog with full details, seasons and episodes. Streams appear only when a provider resolves and verifies them.',
        ),
        form,
        resultsHost,
      ),
    );
    renderTmdbResults();
    return wrap;
  }

  /* ----------------------------------- start ----------------------------------- */

  if (!getAdminToken()) renderLogin();
  else boot();

  return () => {
    disposed = true;
    viewAc.abort();
  };
}
