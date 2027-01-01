import { api } from './api.js?v=20270101-10';
import { h, icon, toast, openModal } from './ui.js?v=20270101-10';
import {
  DEFAULT_PREFS,
  LANGUAGE_OPTIONS,
  RESOLUTION_OPTIONS,
  languageLabel,
  subtitleLanguageSummary,
  loadPrefs,
  prefsPersisted,
  savePrefs,
  toggleFavoriteProvider,
} from './prefs.js?v=20270101-10';
import {
  STREMIO_TIMEOUT_DEFAULT,
  STREMIO_TIMEOUT_MAX,
  STREMIO_TIMEOUT_MIN,
  fetchManifest,
  STREMIO_MAX_ADDONS,
  migrateStremioFavorite,
  normalizeManifestUrl,
  normalizeStremioTimeout,
  refreshStoredAddon,
  stremioConfigureUrl,
  stremioProviderId,
} from './stremio.js?v=20270101-10';

function languageOptions(current, { includeOff = false, anyLabel }) {
  const options = [h('option', { value: 'any', selected: current === 'any' }, anyLabel)];
  if (includeOff) options.push(h('option', { value: 'off', selected: current === 'off' }, 'Off'));
  for (const lang of LANGUAGE_OPTIONS) {
    options.push(h('option', { value: lang.code, selected: current === lang.code }, lang.label));
  }
  const known = current === 'any' || (includeOff && current === 'off') || LANGUAGE_OPTIONS.some((l) => l.code === current);
  if (current && !known) {
    options.push(h('option', { value: current, selected: true }, `${current.toUpperCase()} (custom)`));
  }
  return options;
}

function resolutionOptions(current) {
  const options = RESOLUTION_OPTIONS.map((r) =>
    h('option', { value: r.value, selected: current === r.value }, r.label),
  );
  // Keep a saved custom resolution (e.g. 240p from a source quality) visible instead of overwriting it with Auto.
  if (current && !RESOLUTION_OPTIONS.some((r) => r.value === current)) {
    options.push(h('option', { value: current, selected: true }, `${current} (custom)`));
  }
  return options;
}

function providerMeta(p) {
  const parts = [p.kind === 'embed' ? 'Embed' : 'Direct'];
  if (p.language) parts.push(languageLabel(p.language));
  const subs = subtitleLanguageSummary(p);
  if (subs) parts.push(`subs: ${subs}`);
  return parts.join(' · ');
}

function addonHostLabel(addon) {
  try {
    return new URL(addon.base || addon.url).host;
  } catch {
    return addon.base || addon.url || '';
  }
}

function addonMeta(addon) {
  const labels = [];
  if (addon.resources?.includes('stream')) labels.push('sources');
  if (addon.catalogs?.length) labels.push(`${addon.catalogs.length} catalog${addon.catalogs.length === 1 ? '' : 's'}`);
  if (addon.version) labels.push(`v${addon.version}`);
  const head = addonHostLabel(addon);
  return labels.length ? `${head} · ${labels.join(' · ')}` : head;
}

let settingsModalOpen = false;

/** Global settings dialog: playback preferences, auto-failover, favorites and Stremio addons. */
export function openSettingsModal() {
  if (settingsModalOpen) return;
  settingsModalOpen = true;
  const saved = loadPrefs();
  let favorites = new Set(saved.favoriteProviders);
  let addons = saved.stremioAddons.map((a) => ({ ...a }));
  let pendingAdd = null;
  let pendingAddonOps = new Map(); // url -> AbortController for Refresh/Edit in flight (Settings-scoped)
  function abortPendingAddonOps() {
    for (const op of pendingAddonOps.values()) {
      try { op.abort(); } catch { /* ignore */ }
    }
    pendingAddonOps.clear();
  }
  function clearReplaceEditState() {
    replaceTargetUrl = null;
    replaceBtnVisible = false;
    addBtn.textContent = 'Add';
    addonUrlInput.value = '';
  }
  let providers = null;
  let closed = false;
  const providersAc = new AbortController();

  const streamSelect = h(
    'select',
    { class: 'select', name: 'streamLanguage', 'aria-label': 'Stream language' },
    languageOptions(saved.streamLanguage, { anyLabel: 'Any language' }),
  );
  const subtitleSelect = h(
    'select',
    { class: 'select', name: 'subtitleLanguage', 'aria-label': 'Subtitle language' },
    languageOptions(saved.subtitleLanguage, { includeOff: true, anyLabel: 'Auto (source default)' }),
  );
  const resolutionSelect = h(
    'select',
    { class: 'select', name: 'preferredResolution', 'aria-label': 'Preferred resolution' },
    resolutionOptions(saved.preferredResolution),
  );
  const autoSwitchInput = h('input', {
    type: 'checkbox',
    name: 'autoSwitchOnFail',
    checked: saved.autoSwitchOnFail,
  });
  const pauseHiddenInput = h('input', {
    type: 'checkbox',
    name: 'pauseWhenHidden',
    checked: saved.pauseWhenHidden,
  });

  const providerHost = h(
    'div',
    { class: 'settings-providers' },
    h('p', { class: 'form-hint settings-providers-note' }, 'Loading providers…'),
  );

  function renderProviders() {
    if (closed) return;
    if (providers === null) {
      providerHost.replaceChildren(
        h('p', { class: 'form-hint settings-providers-note' }, 'Loading providers…'),
      );
      return;
    }
    if (!providers.length) {
      providerHost.replaceChildren(
        h('p', { class: 'form-hint settings-providers-note' }, 'No enabled providers to favorite yet.'),
      );
      return;
    }
    const rows = providers.map((p) => {
      const isFav = favorites.has(p.id);
      const flag = h('span', { class: 'settings-provider-flag' }, isFav ? 'Favorite' : '');
      const btn = h(
        'button',
        {
          class: `settings-provider ${isFav ? 'is-fav' : ''}`,
          type: 'button',
          'aria-pressed': isFav ? 'true' : 'false',
          'aria-label': `${isFav ? 'Remove' : 'Add'} ${p.name} ${isFav ? 'from' : 'to'} favorites`,
          title: isFav ? 'Favorite — loads first' : 'Mark as favorite',
        },
        h('span', { class: 'settings-provider-star' }, icon('star', 18)),
        h(
          'span',
          { class: 'settings-provider-info' },
          h('span', { class: 'settings-provider-name' }, p.name),
          h('span', { class: 'settings-provider-meta' }, providerMeta(p)),
        ),
        flag,
      );
      btn.addEventListener('click', () => {
        favorites = new Set(toggleFavoriteProvider(p.id, { favoriteProviders: [...favorites] }));
        btn.classList.toggle('is-fav', favorites.has(p.id));
        btn.setAttribute('aria-pressed', favorites.has(p.id) ? 'true' : 'false');
        btn.setAttribute('aria-label', `${favorites.has(p.id) ? 'Remove' : 'Add'} ${p.name} ${favorites.has(p.id) ? 'from' : 'to'} favorites`);
        flag.textContent = favorites.has(p.id) ? 'Favorite' : '';
      });
      return btn;
    });
    providerHost.replaceChildren(...rows);
  }

  /* ------------------------------ Stremio addons ------------------------------ */

  const stremioMasterInput = h('input', {
    class: 'switch',
    type: 'checkbox',
    name: 'stremioEnabled',
    role: 'switch',
    checked: saved.stremioEnabled === true,
    'aria-label': 'Enable Stremio addons',
  });
  const addonUrlInput = h('input', {
    class: 'input',
    type: 'text',
    name: 'stremioAddonUrl',
    placeholder: 'https://addon.example/manifest.json',
    autocomplete: 'off',
    spellcheck: 'false',
    inputmode: 'url',
    'aria-label': 'Stremio addon manifest URL',
  });
  const addBtn = h('button', { class: 'btn btn-ghost btn-sm settings-addon-add', type: 'submit' }, 'Add');
  const addonStatus = h('p', { class: 'settings-addon-status', role: 'status', hidden: true });
  const addonHost = h('div', { class: 'settings-addons' });
  const timeoutInput = h('input', {
    class: 'input settings-timeout-input',
    type: 'number',
    name: 'stremioTimeoutSec',
    min: String(STREMIO_TIMEOUT_MIN),
    max: String(STREMIO_TIMEOUT_MAX),
    step: '5',
    value: String(saved.stremioTimeoutSec),
    inputmode: 'numeric',
    'aria-label': 'Stremio source timeout in seconds',
  });

  function setAddonStatus(text, kind = 'hint') {
    addonStatus.hidden = !text;
    addonStatus.textContent = text || '';
    addonStatus.classList.toggle('is-error', kind === 'error');
    addonStatus.classList.toggle('is-ok', kind === 'ok');
  }

  function renderAddons() {
    if (closed) return;
    if (!addons.length) {
      const startState = stremioMasterInput.checked
        ? 'start enabled while Stremio addons are on.'
        : 'start disabled while Stremio addons are off.';
      addonHost.replaceChildren(
        h(
          'p',
          { class: 'form-hint settings-providers-note' },
          `No Stremio addons configured yet. Add one by manifest URL — new addons ${startState}`,
        ),
      );
      return;
    }
    const rows = addons.map((addon, index) => {
      const pid = stremioProviderId(addon);
      const isFav = favorites.has(pid);
      const isEnabled = addon.enabled === true;
      const opBusy = pendingAddonOps.has(addon.url);
      const starBtn = h(
        'button',
        {
          class: `star-btn settings-addon-star ${isFav ? 'is-fav' : ''}`,
          type: 'button',
          'aria-pressed': isFav ? 'true' : 'false',
          'aria-label': `${isFav ? 'Remove' : 'Add'} ${addon.name} ${isFav ? 'from' : 'to'} favorites`,
          title: isFav ? 'Favorite — loads first' : 'Mark as favorite',
        },
        icon('star', 16),
      );
      starBtn.addEventListener('click', () => {
        favorites = new Set(toggleFavoriteProvider(pid, { favoriteProviders: [...favorites] }));
        renderAddons();
      });
      const flag = h('span', { class: 'settings-addon-flag' }, isEnabled ? 'Enabled' : 'Disabled');
      const configureUrl = stremioConfigureUrl(addon);
      const configRequired = addon.behaviorHints?.configurationRequired === true;
      const configureLink = configureUrl
        ? h(
            'a',
            {
              class: `icon-btn settings-addon-action settings-addon-configure ${configRequired ? 'is-required' : ''}`.trim(),
              href: configureUrl,
              target: '_blank',
              rel: 'noopener',
              'aria-label': `${configRequired ? 'Configure (required)' : 'Configure'} ${addon.name}`,
              title: configRequired
                ? 'This addon requires configuration — open its setup page in a new tab'
                : 'Open this addon’s configuration page in a new tab',
            },
            icon('gear', 15),
          )
        : null;
      const enableBtn = h('input', {
        class: 'switch settings-addon-switch',
        type: 'checkbox',
        role: 'switch',
        checked: isEnabled,
        'aria-label': `${isEnabled ? 'Disable' : 'Enable'} ${addon.name}`,
        title: isEnabled ? 'Enabled — click to disable' : 'Disabled — click to enable',
      });
      const refreshBtn = h(
        'button',
        {
          class: `icon-btn settings-addon-action settings-addon-refresh ${opBusy ? 'is-busy' : ''}`.trim(),
          type: 'button',
          'aria-label': `Refresh manifest for ${addon.name}`,
          'aria-busy': opBusy ? 'true' : 'false',
          title: opBusy
            ? `Refreshing manifest for ${addon.name}…`
            : 'Re-fetch this manifest (keeps Enabled + Favorite)',
          disabled: opBusy,
        },
        icon('refresh', 15),
      );
      refreshBtn.addEventListener('click', () => refreshAddon(addon, addon.url));
      const replaceBtn = h(
        'button',
        {
          class: 'icon-btn settings-addon-action settings-addon-replace',
          type: 'button',
          'aria-label': `Edit manifest URL for ${addon.name}`,
          title: 'Edit this addon’s manifest URL (keeps Enabled and Favorite when possible)',
          disabled: opBusy,
        },
        icon('edit', 15),
      );
      replaceBtn.addEventListener('click', () => startReplace(addon));
      const removeBtn = h(
        'button',
        {
          class: 'icon-btn settings-addon-remove',
          type: 'button',
          'aria-label': `Remove ${addon.name}`,
          title: 'Remove addon',
        },
        icon('close', 16),
      );
      removeBtn.addEventListener('click', () => {
        if (pendingAddonOps.has(addon.url)) return;
        addons = addons.filter((_, i) => i !== index);
        if (replaceTargetUrl === addon.url) clearReplaceEditState();
        renderAddons();
      });
      const row = h(
        'div',
        { class: `settings-addon ${isFav ? 'is-fav' : ''} ${isEnabled ? 'is-enabled' : ''}` },
        starBtn,
        h(
          'div',
          { class: 'settings-addon-info' },
          h(
            'span',
            { class: 'settings-addon-title' },
            h('span', { class: 'settings-addon-name' }, addon.name),
            flag,
          ),
          h('span', { class: 'settings-addon-meta' }, addonMeta(addon)),
          h('span', { class: 'settings-addon-actions' }, configureLink, refreshBtn, replaceBtn),
        ),
        enableBtn,
        removeBtn,
      );
      enableBtn.addEventListener('change', () => {
        addon.enabled = enableBtn.checked;
        row.classList.toggle('is-enabled', addon.enabled);
        flag.textContent = addon.enabled ? 'Enabled' : 'Disabled';
        enableBtn.setAttribute('aria-label', `${addon.enabled ? 'Disable' : 'Enable'} ${addon.name}`);
        enableBtn.title = addon.enabled ? 'Enabled — click to disable' : 'Disabled — click to enable';
      });
      return row;
    });
    addonHost.replaceChildren(...rows);
  }

  async function refreshAddon(existing, url) {
    if (closed || pendingAddonOps.has(existing.url)) return;
    const key = existing.url;
    const op = new AbortController();
    pendingAddonOps.set(key, op);
    renderAddons();
    setAddonStatus(`Refreshing ${existing.name}…`, 'hint');
    try {
      const fresh = await fetchManifest(url, { signal: op.signal });
      if (closed || op.signal.aborted) return;
      const at = addons.findIndex((a) => a.url === key);
      if (at < 0) return;
      const { addon: merged, oldProviderId, newProviderId, providerChanged } = refreshStoredAddon(addons[at], fresh);
      addons[at] = merged;
      if (providerChanged) favorites = new Set(migrateStremioFavorite([...favorites], oldProviderId, newProviderId));
      renderAddons();
      setAddonStatus(
        providerChanged
          ? `Updated ${merged.name} — its URL/config changed, so its Favorite star moved to the new address.`
          : `Refreshed ${merged.name}.`,
        'ok',
      );
    } catch (err) {
      if (closed || op.signal.aborted) return;
      setAddonStatus(err?.message || `Could not refresh ${existing.name}.`, 'error');
    } finally {
      if (pendingAddonOps.get(key) === op) pendingAddonOps.delete(key);
      if (!closed) renderAddons();
    }
  }

  function startReplace(existing) {
    if (closed || pendingAddonOps.has(existing.url)) return;
    addonUrlInput.value = existing.url;
    addonUrlInput.focus();
    addonUrlInput.select?.();
    setAddonStatus(
      `Editing ${existing.name}: paste the new configured manifest URL and press Save URL.`,
      'hint',
    );
    replaceTargetUrl = existing.url;
    addBtn.textContent = 'Save URL';
    replaceBtnVisible = true;
  }

  let replaceTargetUrl = null;
  let replaceBtnVisible = false;

  async function replaceAddon(newUrlRaw) {
    const targetUrl = replaceTargetUrl;
    if (!targetUrl || closed) return false;
    const normalized = normalizeManifestUrl(newUrlRaw);
    if (!normalized) {
      setAddonStatus('Enter a valid https:// addon manifest URL.', 'error');
      return true;
    }
    if (addons.some((a) => a.url !== targetUrl && a.url === normalized)) {
      setAddonStatus('That URL is already configured for another addon.', 'error');
      return true;
    }
    if (pendingAddonOps.has(targetUrl)) return true;
    const op = new AbortController();
    pendingAddonOps.set(targetUrl, op);
    renderAddons();
    setAddonStatus('Checking the new manifest…', 'hint');
    try {
      const fresh = await fetchManifest(normalized, { signal: op.signal });
      if (closed || op.signal.aborted) return true;
      const at = addons.findIndex((a) => a.url === targetUrl);
      if (at < 0) { clearReplaceEditState(); return true; } // target removed mid-edit: don't wedge in edit mode
      if (addons.some((a, i) => i !== at && a.url === fresh.url)) {
        setAddonStatus('That URL is already configured for another addon.', 'error');
        return true;
      }
      const { addon: merged, oldProviderId, newProviderId, providerChanged } = refreshStoredAddon(addons[at], fresh);
      addons[at] = merged;
      if (providerChanged) favorites = new Set(migrateStremioFavorite([...favorites], oldProviderId, newProviderId));
      addonUrlInput.value = '';
      replaceTargetUrl = null;
      replaceBtnVisible = false;
      addBtn.textContent = 'Add';
      renderAddons();
      setAddonStatus(
        providerChanged
          ? `Updated to ${merged.name} — URL/config changed, Favorite moved to the new address.`
          : `Updated to ${merged.name}.`,
        'ok',
      );
    } catch (err) {
      if (!closed && !op.signal.aborted) {
        setAddonStatus(err?.message || 'Could not load that manifest.', 'error');
      }
    } finally {
      if (pendingAddonOps.get(targetUrl) === op) pendingAddonOps.delete(targetUrl);
      if (!closed) renderAddons();
    }
    return true;
  }

  async function addAddon() {
    if (closed) return;
    if (replaceTargetUrl) {
      await replaceAddon(addonUrlInput.value.trim());
      return;
    }
    const raw = addonUrlInput.value.trim();
    if (!raw) {
      setAddonStatus('Paste an addon manifest URL first.', 'error');
      addonUrlInput.focus();
      return;
    }
    const normalized = normalizeManifestUrl(raw);
    if (!normalized) {
      setAddonStatus('Enter a valid https:// addon manifest URL.', 'error');
      addonUrlInput.focus();
      return;
    }
    if (addons.some((a) => a.url === normalized)) {
      setAddonStatus('That addon is already configured.', 'error');
      return;
    }
    if (addons.length >= STREMIO_MAX_ADDONS) {
      setAddonStatus(`You already have the maximum of ${STREMIO_MAX_ADDONS} addons. Remove one first.`, 'error');
      return;
    }
    if (pendingAdd) pendingAdd.abort();
    const ac = new AbortController();
    pendingAdd = ac;
    addBtn.disabled = true;
    addBtn.textContent = 'Checking…';
    setAddonStatus('Loading manifest…', 'hint');
    try {
      const manifest = await fetchManifest(normalized, { signal: ac.signal });
      if (closed || ac.signal.aborted || pendingAdd !== ac) return;
      if (addons.some((a) => a.url === manifest.url)) {
        setAddonStatus('That addon is already configured.', 'error');
        return;
      }
      const autoEnable = stremioMasterInput.checked === true;
      addons.push({ ...manifest, enabled: autoEnable });
      addonUrlInput.value = '';
      setAddonStatus(
        autoEnable
          ? `Added ${manifest.name} — enabled automatically.`
          : `Added ${manifest.name} — disabled by default.`,
        'ok',
      );
      renderAddons();
    } catch (err) {
      if (closed || ac.signal.aborted || pendingAdd !== ac) return;
      setAddonStatus(err?.message || 'Could not load that manifest.', 'error');
    } finally {
      if (pendingAdd === ac) {
        pendingAdd = null;
        addBtn.disabled = false;
        addBtn.textContent = 'Add';
      }
    }
  }

  const addonForm = h(
    'form',
    { class: 'settings-addon-form' },
    addonUrlInput,
    addBtn,
  );
  addonForm.addEventListener('submit', (e) => {
    e.preventDefault();
    addAddon();
  });

  const field = (labelText, control, hintText) =>
    h(
      'label',
      { class: 'field' },
      h('span', { class: 'field-label' }, labelText),
      control,
      hintText ? h('span', { class: 'form-hint' }, hintText) : null,
    );

  const stremioSection = h(
    'div',
    { class: 'settings-section settings-stremio' },
    h('h3', { class: 'settings-section-title' }, 'Stremio addons'),
    h(
      'p',
      { class: 'form-hint' },
      'Add Stremio catalog and source addons by manifest URL. Manifests and streams are fetched by this browser, never the server. Playable source links are listed with the other sources under the video.',
    ),
    h(
      'label',
      { class: 'checkbox-row settings-stremio-master' },
      stremioMasterInput,
      h(
        'span',
        null,
        'Enable Stremio addons',
        h(
          'span',
          { class: 'form-hint settings-inline-hint' },
          'Off by default. While this is on, newly added addons start enabled; existing addons still use their own switch below.',
        ),
      ),
    ),
    addonForm,
    addonStatus,
    addonHost,
    field(
      'Source timeout (seconds)',
      timeoutInput,
      'How long to wait for source addons before giving up. 5–180 seconds; 60 is the default.',
    ),
  );

  const body = h(
    'div',
    { class: 'form settings-form' },
    h(
      'p',
      { class: 'modal-lead' },
      'Preferences are saved in this browser and applied whenever you open a watch page.',
    ),
    h(
      'div',
      { class: 'form-grid' },
      field('Stream language', streamSelect, 'Sources in this language load first when a provider lists one.'),
      field('Subtitle language', subtitleSelect, 'Auto keeps the source default; Off disables selectable HLS subtitles.'),
      field('Preferred resolution', resolutionSelect, 'An exact match loads first; otherwise the server’s first source plays.'),
    ),
    stremioSection,
    h(
      'label',
      { class: 'checkbox-row settings-auto-switch' },
      autoSwitchInput,
      h(
        'span',
        null,
        'Auto-switch server when playback fails',
        h(
          'span',
          { class: 'form-hint settings-inline-hint' },
          'Direct MP4/HLS sources move to the next available source automatically. Cross-origin embeds cannot be monitored.',
        ),
      ),
    ),
    h(
      'label',
      { class: 'checkbox-row settings-auto-switch' },
      pauseHiddenInput,
      h(
        'span',
        null,
        'Pause playback when this tab is hidden',
        h(
          'span',
          { class: 'form-hint settings-inline-hint' },
          'Saves battery and data: an unseen video stops downloading and decoding, and resumes when you come back. Turn off to keep audio playing in a background tab. Picture-in-picture is unaffected.',
        ),
      ),
    ),
    h(
      'div',
      { class: 'settings-section' },
      h('h3', { class: 'settings-section-title' }, 'Favorite providers'),
      h(
        'p',
        { class: 'form-hint' },
        'Star providers to load them first. Favorites are saved with your other settings.',
      ),
      providerHost,
    ),
  );

  const resetBtn = h(
    'button',
    { class: 'btn btn-ghost btn-sm settings-reset', type: 'button' },
    'Reset to defaults',
  );

  const modal = openModal({
    title: 'Settings',
    body,
    footer: [
      resetBtn,
      h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => modal.close() }, 'Cancel'),
      h(
        'button',
        {
          class: 'btn btn-primary',
          type: 'button',
          onclick: () => {
            const saved = savePrefs({
              streamLanguage: streamSelect.value,
              subtitleLanguage: subtitleSelect.value,
              preferredResolution: resolutionSelect.value,
              favoriteProviders: [...favorites],
              autoSwitchOnFail: autoSwitchInput.checked,
              pauseWhenHidden: pauseHiddenInput.checked,
              stremioEnabled: stremioMasterInput.checked,
              stremioAddons: addons,
              stremioTimeoutSec: normalizeStremioTimeout(timeoutInput.value),
            });
            if (prefsPersisted(saved)) {
              modal.close();
              toast('Settings saved.', 'ok');
            } else {
              toast('Could not save settings. Browser storage is full or blocked; changes apply for this visit only.', 'error');
            }
          },
        },
        'Save settings',
      ),
    ],
    onClose: () => {
      closed = true;
      settingsModalOpen = false;
      providersAc.abort();
      if (pendingAdd) {
        pendingAdd.abort();
        pendingAdd = null;
      }
      abortPendingAddonOps();
      replaceTargetUrl = null;
      replaceBtnVisible = false;
    },
  });

  resetBtn.addEventListener('click', () => {
    streamSelect.value = DEFAULT_PREFS.streamLanguage;
    subtitleSelect.value = DEFAULT_PREFS.subtitleLanguage;
    resolutionSelect.value = DEFAULT_PREFS.preferredResolution;
    autoSwitchInput.checked = DEFAULT_PREFS.autoSwitchOnFail;
    pauseHiddenInput.checked = DEFAULT_PREFS.pauseWhenHidden;
    favorites = new Set(DEFAULT_PREFS.favoriteProviders);
    stremioMasterInput.checked = DEFAULT_PREFS.stremioEnabled;
    addons = [];
    if (pendingAdd) {
      pendingAdd.abort();
      pendingAdd = null;
    }
    abortPendingAddonOps();
    replaceTargetUrl = null;
    replaceBtnVisible = false;
    addBtn.disabled = false;
    addBtn.textContent = 'Add';
    addonUrlInput.value = '';
    setAddonStatus('', 'hint');
    timeoutInput.value = String(STREMIO_TIMEOUT_DEFAULT);
    renderAddons();
    renderProviders();
  });

  stremioMasterInput.addEventListener('change', () => {
    if (!addons.length) renderAddons();
  });
  renderAddons();
  renderProviders();
  api
    .providers(providersAc.signal)
    .then((res) => {
      if (closed) return;
      providers = Array.isArray(res?.providers) ? res.providers : [];
      renderProviders();
    })
    .catch((err) => {
      if (closed || err?.name === 'AbortError') return;
      providers = [];
      providerHost.replaceChildren(
        h('p', { class: 'form-hint settings-providers-note' }, 'Could not load providers — saved favorites are kept.'),
      );
    });
}
