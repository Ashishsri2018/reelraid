import { api } from './api.js';
import { h, icon, toast, openModal } from './ui.js';
import {
  DEFAULT_PREFS,
  LANGUAGE_OPTIONS,
  RESOLUTION_OPTIONS,
  languageLabel,
  loadPrefs,
  savePrefs,
  toggleFavoriteProvider,
} from './prefs.js';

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
  const parts = [p.kind === 'embed' ? 'Embed' : p.kind === 'direct' ? 'Direct' : 'Built-in'];
  if (p.language) parts.push(languageLabel(p.language));
  if (Array.isArray(p.subtitleLanguages) && p.subtitleLanguages.length) {
    parts.push(`subs: ${p.subtitleLanguages.map((c) => languageLabel(c)).join(', ')}`);
  }
  return parts.join(' · ');
}

/** Global settings dialog: playback preferences, auto-failover and favorite providers. */
export function openSettingsModal() {
  const saved = loadPrefs();
  let favorites = new Set(saved.favoriteProviders);
  let providers = null;
  let closed = false;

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

  const field = (labelText, control, hintText) =>
    h(
      'label',
      { class: 'field' },
      h('span', { class: 'field-label' }, labelText),
      control,
      hintText ? h('span', { class: 'form-hint' }, hintText) : null,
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
            savePrefs({
              streamLanguage: streamSelect.value,
              subtitleLanguage: subtitleSelect.value,
              preferredResolution: resolutionSelect.value,
              favoriteProviders: [...favorites],
              autoSwitchOnFail: autoSwitchInput.checked,
            });
            modal.close();
            toast('Settings saved.', 'ok');
          },
        },
        'Save settings',
      ),
    ],
    onClose: () => {
      closed = true;
    },
  });

  resetBtn.addEventListener('click', () => {
    streamSelect.value = DEFAULT_PREFS.streamLanguage;
    subtitleSelect.value = DEFAULT_PREFS.subtitleLanguage;
    resolutionSelect.value = DEFAULT_PREFS.preferredResolution;
    autoSwitchInput.checked = DEFAULT_PREFS.autoSwitchOnFail;
    favorites = new Set(DEFAULT_PREFS.favoriteProviders);
    renderProviders();
  });

  renderProviders();
  api
    .providers()
    .then((res) => {
      if (closed) return;
      providers = Array.isArray(res?.providers) ? res.providers : [];
      renderProviders();
    })
    .catch(() => {
      if (closed) return;
      providers = [];
      providerHost.replaceChildren(
        h('p', { class: 'form-hint settings-providers-note' }, 'Could not load providers — saved favorites are kept.'),
      );
    });
}
