import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { h } from '../public/js/ui.js';

const views = fs.readFileSync(new URL('../public/js/views.js', import.meta.url), 'utf8');

test('billboard rotation pauses independently for hover and keyboard focus', () => {
  const start = views.indexOf('function buildBillboard(slides)');
  assert.ok(start >= 0, 'buildBillboard exists');
  const block = views.slice(start, views.indexOf('/* ----------------------------------- home', start));
  assert.match(block, /let hovered = false;/);
  assert.match(block, /let focused = false;/);
  assert.doesNotMatch(block, /let paused = false;/);
  assert.match(block, /if \(reduced \|\| hovered \|\| focused \|\| !onScreen \|\| !pageVisible/);
  assert.match(block, /addEventListener\('pointerenter'[\s\S]{0,120}hovered = true/);
  assert.match(block, /addEventListener\('pointerleave'[\s\S]{0,120}hovered = false/);
  assert.match(block, /addEventListener\('focusin'[\s\S]{0,120}focused = true/);
  assert.match(block, /addEventListener\('focusout'[\s\S]{0,220}focused = false/);
});

test('mapLimit stops scheduling queued work when its signal aborts', async () => {
  const { mapLimit } = await import('../public/js/views.js');
  const gates = new Map();
  const ac = new AbortController();
  const seen = [];
  const pending = mapLimit(
    [1, 2, 3, 4],
    2,
    async (n) => {
      seen.push(n);
      await new Promise((resolve) => gates.set(n, resolve));
      return n * 10;
    },
    ac.signal,
  );
  await Promise.resolve();
  assert.deepEqual(seen, [1, 2]);
  ac.abort();
  gates.get(1)();
  gates.get(2)();
  const results = await pending;
  assert.deepEqual(seen, [1, 2]);
  assert.equal(results.length, 4);
  assert.equal(results[0], 10);
  assert.equal(results[1], 20);
  assert.equal(2 in results, false);
  assert.equal(3 in results, false);

  const preAborted = new AbortController();
  preAborted.abort();
  let called = 0;
  const empty = await mapLimit(
    [1, 2],
    1,
    async () => {
      called += 1;
      return 1;
    },
    preAborted.signal,
  );
  assert.equal(called, 0);
  assert.equal(empty.length, 2);
  assert.equal(0 in empty, false);
});

test('watch view keeps client lifecycle guards for restore, player mount and Stremio timers', () => {
  const watchStart = views.indexOf('export function watchView');
  const watch = views.slice(watchStart, views.indexOf('/* ----------------------------------- list', watchStart));
  assert.ok(watchStart >= 0 && watch.length > 0);
  assert.match(views, /const initialPagePath = currentDocumentPath\(\);/);
  assert.match(views, /initialPagePath\)\) return false;/);
  assert.match(watch, /if \(!player && sources\.some\(\(src\) => src\.origin !== 'stremio' && sourceMatchesWatchRestore\(src, pendingRestore\)\)\)/);
  assert.match(watch, /const selectedRawIndex =/);
  assert.match(watch, /player failed to load[\s\S]{0,220}stage\.replaceChildren\(playerShell\)/);
  assert.match(watch, /armStremioBatchTimer\(batch, nextTimeoutSec\)/);
  assert.match(watch, /entry\.timeoutSec = nextTimeoutSec/);
});

test('home and list views guard hidden-tab fetching and per-item removals', () => {
  const home = views.slice(views.indexOf('export function homeView'), views.indexOf('/* ---------------------------------- browse'));
  assert.match(home, /document\.visibilityState !== 'hidden'/);
  assert.match(home, /stremioFetchAc\.abort\(\)/);
  assert.match(home, /document\.addEventListener\('visibilitychange', onHomeVisibility\)/);
  assert.match(home, /document\.removeEventListener\('visibilitychange', onHomeVisibility\)/);
  assert.match(home, /deferredDefaultHome/);
  assert.match(home, /deferredStremioRows/);

  const list = views.slice(views.indexOf('export function listView'));
  assert.ok((list.match(/if \(removing\) return;/g) || []).length >= 2);
  assert.ok((list.match(/updateCachedListEntries\(/g) || []).length >= 2);
});

test('h only attaches safe href, src and poster URLs', () => {
  const prevDocument = globalThis.document;
  const elements = [];
  globalThis.document = {
    createElement: () => ({
      attrs: new Map(),
      setAttribute(name, value) {
        this.attrs.set(name, value);
      },
    }),
    createTextNode: (text) => ({ text }),
  };
  try {
    const make = (tag, props) => {
      const el = h(tag, props);
      elements.push(el);
      return el;
    };
    assert.equal(make('a', { href: 'javascript:alert(1)' }).attrs.has('href'), false);
    assert.equal(make('a', { href: ' java\tscript:alert(1)' }).attrs.has('href'), false);
    assert.equal(make('img', { src: 'data:text/html,x' }).attrs.has('src'), false);
    assert.equal(make('video', { poster: 'vbscript:msgbox(1)' }).attrs.has('poster'), false);
    assert.equal(make('a', { href: '' }).attrs.has('href'), false);
    assert.equal(make('a', { href: '/title/sintel-2010' }).attrs.get('href'), '/title/sintel-2010');
    assert.equal(make('img', { src: 'https://image.tmdb.org/t/p/w300/a.jpg' }).attrs.get('src'), 'https://image.tmdb.org/t/p/w300/a.jpg');
    assert.equal(make('img', { src: 'blob:https://example.com/id' }).attrs.get('src'), 'blob:https://example.com/id');
  } finally {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});

test('source menus expose multiline structured option parts and rich styling', async () => {
  const { sourceOptionParts, sourceOptionText } = await import('../public/js/views.js');
  const source = {
    providerName: 'Unified Streams',
    label: 'VegaMovies • 1080p • FSLv2',
    quality: '1080p',
    language: 'en',
    subtitleLanguages: ['en', 'es'],
    kind: 'mkv',
    mode: 'direct',
  };
  const parts = sourceOptionParts(source, true);
  assert.equal(parts.primary, '★ Unified Streams');
  assert.equal(parts.description, 'VegaMovies • 1080p • FSLv2');
  assert.equal(parts.meta, 'MKV · English · Subs English, Spanish');
  assert.match(parts.label, /Unified Streams/);
  assert.match(parts.title, /Unified Streams[\s\S]*MKV/);
  assert.equal(sourceOptionText(source, true), parts.label);
  const embed = sourceOptionParts({ providerName: 'Embed', label: 'External player', mode: 'embed', kind: 'embed' });
  assert.equal(embed.meta, 'Embed');

  const css = fs.readFileSync(new URL('../public/css/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.menu-select-option\.is-rich/);
  assert.match(css, /\.menu-select-option-description\s*\{[^}]*white-space:\s*normal/);
  assert.match(css, /\.source-addon-select \.menu-select-menu[\s\S]{0,180}width:\s*min\(460px/);
  assert.match(css, /\.source-select \.menu-select-menu,\s*\.source-addon-select \.menu-select-menu\s*\{[^}]*left:\s*auto;[^}]*right:\s*0;/);
  assert.match(views, /sourceOptionParts\(s/);
  const ui = fs.readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  assert.match(ui, /class: 'menu-select-option-description'/);
  assert.match(ui, /title: opt\.title \|\| opt\.label/);
});

test('duplicate subtitle tracks collapse into one counted badge and meta entry', async () => {
  const { sourceOptionParts } = await import('../public/js/views.js');
  const source = {
    providerName: 'Unified Streams',
    label: 'VegaMovies • 1080p',
    quality: '1080p',
    language: 'en',
    subtitleLanguages: ['en', 'en', 'en', 'en', 'en', 'es'],
    kind: 'mkv',
    mode: 'direct',
  };
  const parts = sourceOptionParts(source);
  assert.equal(parts.meta, 'MKV · English · Subs English(5), Spanish');

  const watch = views.slice(views.indexOf('export function watchView'), views.indexOf('/* ----------------------------------- list'));
  assert.match(watch, /const subs = subtitleLanguageSummary\(active\);/);
  assert.match(watch, /if \(subs\) badges\.push\(h\('span', \{ class: 'badge badge-soft' \}, `Subs \$\{subs\}`\)\);/);
  assert.doesNotMatch(watch, /for \(const sub of active\.subtitleLanguages/);

  const settings = fs.readFileSync(new URL('../public/js/settings.js', import.meta.url), 'utf8');
  assert.match(settings, /const subs = subtitleLanguageSummary\(p\);/);
  assert.match(settings, /if \(subs\) parts\.push\(`subs: \$\{subs\}`\);/);
});

test('watch underbar actions collapse behind an accessible toggle by default', () => {
  const watch = views.slice(views.indexOf('export function watchView'), views.indexOf('/* ----------------------------------- list'));
  assert.match(watch, /let underbarOpen = false;/);
  assert.match(
    watch,
    /const underbarBody = h\(\s*'div',\s*\{ class: 'watch-underbar-body hidden', id: 'watch-underbar-actions' \},\s*downloadHost,\s*embedToolsHost,\s*reportBtn,\s*\);/,
  );
  assert.match(
    watch,
    /const underbarToggle = h\(\s*'button',\s*\{\s*class: 'watch-underbar-toggle',\s*type: 'button',\s*'aria-expanded': 'false',\s*'aria-controls': 'watch-underbar-actions',\s*onclick: \(\) => \{\s*underbarOpen = !underbarOpen;\s*syncUnderbar\(\);\s*\},\s*\},\s*h\('span', null, 'More actions'\),\s*icon\('chevronDown', 16, 'watch-underbar-chevron'\),\s*\);/,
  );
  assert.match(watch, /const underBar = h\('div', \{ class: 'watch-underbar hidden' \}, underbarToggle, underbarBody\);/);
  assert.match(watch, /if \(!active\) underbarOpen = false;\s*const showBody = Boolean\(active && underbarOpen\);\s*underBar\.classList\.toggle\('hidden', !active\);\s*underBar\.classList\.toggle\('is-open', showBody\);\s*underbarToggle\.setAttribute\('aria-expanded', showBody \? 'true' : 'false'\);\s*underbarBody\.classList\.toggle\('hidden', !showBody\);/);

  const css = fs.readFileSync(new URL('../public/css/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.watch-underbar\s*\{[^}]*flex-direction:\s*column/);
  assert.match(css, /\.watch-underbar-toggle\s*\{/);
  assert.match(css, /\.watch-underbar-body\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.watch-underbar\.is-open \.watch-underbar-chevron\s*\{[^}]*rotate\(180deg\)/);
});

test('watch overview collapses long descriptions behind a show-more toggle', () => {
  const watch = views.slice(views.indexOf('export function watchView'), views.indexOf('/* ----------------------------------- list'));
  assert.match(watch, /class: 'watch-overview is-collapsed', id: 'watch-overview'/);
  assert.match(watch, /class: 'watch-overview-toggle hidden'/);
  assert.match(watch, /'aria-controls': 'watch-overview'/);
  assert.match(watch, /'aria-expanded': 'false'/);
  assert.match(watch, /overviewExpanded \? 'Show less' : 'Show more'/);
  assert.match(watch, /aboutTextEl\.classList\.toggle\('is-collapsed', !overviewExpanded\)/);
  assert.match(watch, /aboutTextEl\.scrollHeight > aboutTextEl\.clientHeight \+ 1/);
  assert.match(watch, /icon\('chevronDown', 14, 'watch-overview-chevron'\)/);

  const css = fs.readFileSync(new URL('../public/css/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.watch-overview\.is-collapsed\s*\{[^}]*-webkit-line-clamp:\s*4[^}]*overflow:\s*hidden/);
  assert.match(css, /\.watch-overview-toggle\s*\{/);
  assert.match(css, /\.watch-overview-toggle\[aria-expanded='true'\] \.watch-overview-chevron svg\s*\{[^}]*rotate\(180deg\)/);
});

test('watch source picks and underbar state stay wired to the player', () => {
  const watch = views.slice(views.indexOf('export function watchView'), views.indexOf('/* ----------------------------------- list'));
  assert.match(watch, /if \(player\) player\.selectSource\(idx, \{ gesture: true \}\);/);
  assert.match(watch, /else ensurePlayer\(\);/);
});

test('watch episode strip renders thumbnail cards and progress writes refresh Continue Watching', () => {
  const watch = views.slice(views.indexOf('export function watchView'), views.indexOf('/* ----------------------------------- list'));
  assert.match(watch, /class: 'ep-chip-thumb'/);
  assert.match(watch, /src: ep\.still/);
  assert.match(watch, /ep-chip-badge-now/);
  assert.match(watch, /ep-chip-badge-watched/);
  assert.match(watch, /class: 'ep-progress'/);
  assert.match(watch, /is-watched/);
  const css = fs.readFileSync(new URL('../public/css/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.ep-chip-thumb\s*\{[^}]*aspect-ratio:\s*16\s*\/\s*9/);
  assert.match(css, /\.ep-chip\.is-active\s*\{/);
  assert.match(css, /\.ep-chip\.is-watched\s*\{/);

  assert.match(views, /pendingProgressWrites/);
  assert.match(views, /function invalidateHomeCache\(\)\s*\{\s*homeDataCache\.clear\(\);/);
  assert.match(watch, /meta\?\.final && watchPageHiding/);
  assert.match(watch, /sendProgressBeacon\(payload\)/);
  assert.match(watch, /trackProgressWrite\(api\.saveProgress\(payload\), meta[?][.]final === true\)/);
  assert.match(watch, /removeEventListener\('pagehide', watchPageHideHandler\)[\s\S]{0,260}player\.destroy\(\)/);
  assert.match(views, /await waitForProgressWrites\(\);[\s\S]{0,180}api\.list\(/);
  assert.match(watch, /await waitForProgressWrites\(\);[\s\S]{0,180}api\.title\(/);
});

test('watch Stremio cards expose a per-addon reload control that refetches and reconciles sources', () => {
  const watch = views.slice(
    views.indexOf('export function watchView'),
    views.indexOf('/* ----------------------------------- list'),
  );
  assert.match(watch, /source-addon-actions/);
  assert.match(watch, /source-addon-reload/);
  assert.match(watch, /icon\('refresh', 16\)/);
  assert.match(watch, /'aria-label': `Reload sources from \$\{addonName\}`/);
  assert.match(watch, /'aria-busy': reloading \? 'true' : 'false'/);
  assert.match(watch, /reloadBtn\.addEventListener\('click',[\s\S]{0,140}reloadStremioAddon\(entry\.addon\.url\)/);

  assert.match(watch, /function reloadStremioAddon\(key\)/);
  assert.match(watch, /const addon = stremioPlan\.addons\.find\(\(a\) => a\.url === key\)/);
  assert.match(watch, /startStremioAddon\(stremioPlan, addon, \{ reload: true \}\)/);
  assert.match(watch, /function startStremioAddon\(plan, addon, \{ reload = false \} = \{\}\)/);
  assert.match(watch, /previous\.controller\.abort\('stremio-reload'\)/);
  assert.match(watch, /stremioStatus\.get\(key\) !== entry/);
  assert.match(watch, /stremioSeenUrlsExcludingProvider\(pid\)/);
  assert.match(watch, /if \(res\.ok\) \{[\s\S]{0,180}reload\s*\?\s*applyStremioReloadSources\(pid, res\.sources\)\s*:\s*applyStremioSources\(res\.sources\)/);
  const applyStart = watch.indexOf('function applyStremioReloadSources(pid, fresh)');
  assert.ok(applyStart >= 0, 'applyStremioReloadSources exists');
  const applyBlock = watch.slice(applyStart, watch.indexOf('function startStremioAddon', applyStart));
  assert.match(applyBlock, /const stale = oldSources\.filter\(\(src\) => !kept\.has\(src\)\)/);
  assert.match(applyBlock, /sources\.splice\(i, 1\)/);
  assert.match(applyBlock, /stremioSeenUrls\.delete\(key\)/);
  assert.match(applyBlock, /player\.removeSources\(\(src\) => staleSet\.has\(src\)\)/);
  assert.match(applyBlock, /player\.addSources\(added, restoreAdded \? \{ preferredId: restoreAdded\.id \} : undefined\)/);
  assert.match(applyBlock, /else \{[\s\S]{0,160}player\.destroy\(\)[\s\S]{0,240}showEmptyStage\(\)/);
  assert.match(watch, /deferredStremioReloads/);
  assert.match(watch, /deferredStremioReloads\.clear\(\)/);

  const css = fs.readFileSync(new URL('../public/css/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.source-addon-actions\s*\{[^}]*grid-column:\s*3[^}]*display:\s*inline-flex/);
  assert.match(css, /\.source-addon-reload\.is-busy svg\s*\{[^}]*animation:\s*spin/);
});

test('home Stremio rows reuse custom menus, expand to multiline and hide Load more until expanded', () => {
  assert.match(views, /row-stremio-controls/);
  assert.match(views, /row-stremio-search/);
  assert.match(views, /row-stremio-more/);
  assert.match(views, /loadMoreStremioRow/);
  assert.match(views, /fetchAddonMeta/);
  assert.match(views, /isGenericStremioId/);
  assert.match(views, /if \(!payload\.imdbId && !payload\.tmdbId && genericId\)/);
  assert.match(views, /const genericId =\s*!payload\.imdbId && !payload\.tmdbId/);
  assert.match(views, /let meta = null;[\s\S]{0,500}fetchAddonMeta/);
  assert.match(views, /meta\?\.ok && meta\.item && \(meta\.item\.imdbId \|\| meta\.item\.tmdbId\)/);

  const homeStart = views.indexOf('export function homeView');
  const homeEnd = views.indexOf('/* ---------------------------------- browse', homeStart);
  assert.ok(homeStart >= 0 && homeEnd > homeStart, 'homeView block exists');
  const home = views.slice(homeStart, homeEnd);
  assert.match(views, /catalogGenreChoices/);
  assert.match(home, /createMenuSelect\(\{\s*className:\s*'row-stremio-genre'/);
  assert.doesNotMatch(home, /h\(\s*'select',\s*\{\s*class:\s*'select row-stremio-genre'/);
  assert.match(home, /const genreOptions = choices \? choices\.options : \[\]/);
  assert.match(home, /const showGenre = hasGenre && genreOptions\.length > 0/);
  assert.match(home, /if \(!showGenre && !hasSearch\) return null/);
  assert.match(views, /function stremioRowExtras\(row\)[\s\S]{0,160}catalogGenreChoices\(row\?\.catalog\)\.defaultValue/);
  assert.doesNotMatch(home, /stremioAllUnsupported/);
  assert.doesNotMatch(home, /optimisticAttempt/);
  assert.match(home, /fetchRowCatalog/);
  assert.match(home, /syncStremioRowExpanded/);
  assert.match(home, /titleAction:\s*expandBtn/);
  assert.match(home, /class:\s*'row-expand-btn icon-btn'/);
  assert.match(home, /'aria-expanded':\s*'false'/);
  assert.match(home, /class:\s*'btn btn-ghost btn-sm row-stremio-more hidden'/);
  assert.match(home, /entry\.moreBtn\.classList\.toggle\('hidden',\s*!\(expanded && st\?\.hasMore\)\)/);
  assert.match(home, /current\.track\.appendChild\(stremioHomeCard/);
  assert.match(home, /if \(st && !st\.items && Array\.isArray\(res\.items\)\)/);
  assert.match(home, /if \(st && !st\.paged\)/);
  assert.match(home, /st\.paged = true/);

  const ui = fs.readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  assert.match(ui, /titleAction = null/);
  assert.match(ui, /class: 'row-title-wrap'/);
  assert.match(ui, /titleAction,/);

  const css = fs.readFileSync(new URL('../public/css/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.row-title-wrap\s*\{/);
  assert.match(css, /\.row-expand-btn\s*\{/);
  assert.match(css, /\.row-expand-btn\[aria-expanded='true'\] svg\s*\{[^}]*transform:\s*rotate\(90deg\)/);
  assert.match(css, /\.row-stremio-controls \.menu-select\s*\{/);
  assert.match(css, /\.row\.is-expanded \.row-wrap \.row-arrow\s*\{[^}]*display:\s*none/);
  assert.match(css, /\.row\.is-expanded \.row-track\s*\{[^}]*flex-wrap:\s*wrap[^}]*overflow-x:\s*visible/);
});

test('title detail shows cast names and caps long seasons to a scrollable first 10 episodes', () => {
  const detail = views.slice(views.indexOf('export function detailView'), views.indexOf('/* ---------------------------------- watch'));
  assert.match(views, /const EPISODE_PREVIEW_COUNT = 10;/);
  assert.match(views, /function normalizeCastMembers\(detail\)/);
  assert.match(detail, /normalizeCastMembers\(detail\)/);
  assert.match(detail, /class: 'detail-cast'/);
  assert.match(detail, /class: 'detail-cast-label'/);
  assert.match(detail, /class: 'cast-list'/);
  assert.match(views, /class: 'cast-card'/);
  assert.match(views, /href: personHref\(member\.id\)/);
  assert.match(detail, /const cards = listHost\.querySelectorAll\(':scope > \.ep-card'\);/);
  assert.match(detail, /cards\.length <= EPISODE_PREVIEW_COUNT/);
  assert.match(detail, /cards\[EPISODE_PREVIEW_COUNT - 1\]/);
  assert.match(detail, /lastVisible\.offsetTop \+ lastVisible\.offsetHeight/);
  assert.match(detail, /listHost\.style\.maxHeight = `\$\{maxHeight\}px`;/);
  assert.match(detail, /new ResizeObserver\(scheduleEpisodeLimit\)/);
  assert.match(detail, /listHost\.setAttribute\('role', 'region'\)/);
  assert.match(detail, /listResizeObserver\.disconnect\(\)/);

  const css = fs.readFileSync(new URL('../public/css/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.detail-cast\s*\{/);
  assert.match(css, /\.ep-list\s*\{[^}]*position:\s*relative/);
  assert.match(css, /\.ep-list\.is-scrollable\s*\{[^}]*overflow-y:\s*auto[^}]*scrollbar-gutter:\s*stable/);
  assert.doesNotMatch(
    css,
    /\.ep-list\.is-scrollable\s*\{[^}]*overscroll-behavior:\s*contain/,
    'episode list scroll chains to the title page',
  );
  assert.match(css, /\.ep-card\s*\{[^}]*flex:\s*0 0 auto/);
});

test('person pages route cast faces to a filmography view cached as JSON only (no images) in localStorage', () => {
  const app = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
  const apiJs = fs.readFileSync(new URL('../public/js/api.js', import.meta.url), 'utf8');
  assert.match(app, /personView,/);
  assert.match(app, /path\.match\(\/\^\\\/person\\\/\(\[\^\/\]\+\)\$\//);
  assert.match(views, /export function personView\(el, ctx, params = \{\}\)/);
  assert.match(views, /api\.person\(id, ac\.signal\)/);
  assert.match(views, /rowSection\('Movies', movies/);
  assert.match(views, /rowSection\('Series', series/);
  assert.match(apiJs, /person: \(id, signal\) => request\(`\/api\/person\/\$\{encodeURIComponent\(id\)\}`/);
  // localStorage holds the JSON payload (metadata + image URL strings), never image bytes/data URLs.
  assert.match(views, /PERSON_CACHE_PREFIX = 'rr_person_v1:';/);
  assert.match(views, /localStorage\.setItem\(PERSON_CACHE_PREFIX \+ id, JSON\.stringify\(\{ at: Date\.now\(\), person \}\)\)/);
  assert.doesNotMatch(views, /readAsDataURL|toDataURL|canvas\.toBlob/);

  const css = fs.readFileSync(new URL('../public/css/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.cast-list\s*\{[^}]*flex-wrap:\s*nowrap[^}]*overflow-x:\s*auto/);
  assert.match(css, /\.cast-card\s*\{[^}]*flex:\s*0 0 auto/);
  assert.match(views, /class: 'cast-list', tabindex: 0, role: 'region'/);
  assert.match(css, /\.cast-card\s*\{/);
  assert.match(css, /\.cast-face\s*\{[^}]*border-radius:\s*50%/);
  assert.match(css, /\.person-photo-wrap\s*\{/);
  assert.match(css, /\.person-bio\s*\{[^}]*white-space:\s*pre-line/);
});

test('embed probe UI hard-blocks only framing without a solvable check and persists dismissals per provider', () => {
  const player = fs.readFileSync(new URL('../public/js/player.js', import.meta.url), 'utf8');
  assert.match(player, /if \(probe\.frameBlocked && !probe\.waf\?\.captcha\) \{/);
  assert.match(player, /EMBED_DISMISS_KEY = 'rr_embed_dismiss_v1';/);
  assert.match(player, /localStorage\.setItem\(EMBED_DISMISS_KEY, JSON\.stringify\(\[\.\.\.persistedProbeDismissals\]\)\)/);
  assert.match(player, /function probeDismissed\(source\)/);
  assert.match(player, /rememberProbeDismissal\(currentSource\);/);
  assert.doesNotMatch(player, /!probe\?\.waf\?\.captcha \|\| probe\.frameBlocked\) return;/);
  assert.match(views, /probe\?\.frameBlocked && !probe\?\.waf\?\.captcha/);
});

test('card removals offer Undo and restore server state before repainting', () => {
  const undoCount = [...views.matchAll(/label: 'Undo'/g)].length;
  assert.ok(undoCount >= 3, `expected Undo on all three removal sites, found ${undoCount}`);
  assert.match(views, /api\.saveProgress\(\{[\s\S]{0,200}titleId: it\.id/);
  assert.ok([...views.matchAll(/api\.toggleWatchlist\(it\.id\)/g)].length >= 2, 'watchlist undo toggles back on');
  assert.match(views, /back to My List/);
});

test('billboard dots are plain buttons with aria-current, not tabs', () => {
  const start = views.indexOf('function buildBillboard(slides)');
  const block = views.slice(start, views.indexOf('/* ----------------------------------- home', start));
  assert.doesNotMatch(block, /role:\s*'tab'/);
  assert.doesNotMatch(block, /aria-selected/);
  assert.match(block, /aria-current/);
});

test('empty catalog offers Settings and drops the press-play subhead', () => {
  assert.match(views, /rr:open-settings/);
  assert.match(views, /headSub\?\.remove\(\)/);
});

test('router moves focus to main on navigation and opens Settings on request', () => {
  const app = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
  assert.match(app, /main\.focus\(\{ preventScroll: true \}\)/);
  assert.match(app, /addEventListener\('rr:open-settings'/);
});

test('billboard secondary action keeps a short visible label', () => {
  const start = views.indexOf('function buildBillboard(slides)');
  const block = views.slice(start, views.indexOf('/* ----------------------------------- home', start));
  assert.match(block, /'aria-label': `More info about \$\{item\.title\}`/);
  assert.match(block, /'More info',/);
  assert.equal(
    [...block.matchAll(/More info about \$\{item\.title\}/g)].length,
    1,
    'the long label lives only in the aria-label, not the visible text',
  );
});

test('billboard shortens when Continue Watching has entries', () => {
  const paintStart = views.indexOf('function paintDefaultHome');
  const paint = views.slice(paintStart, views.indexOf("rowSection('Continue Watching'", paintStart));
  assert.match(paint, /const cont = list\.continue/);
  assert.match(paint, /if \(cont\.length\) bb\.el\.classList\.add\('billboard-short'\)/);
  assert.equal([...paint.matchAll(/const cont =/g)].length, 1, 'cont is read once, before the billboard');
});

test('Stremio open failures toast instead of writing the end-of-page status note', () => {
  const openStart = views.indexOf('async function openStremioItem');
  const openBlock = views.slice(openStart, views.indexOf('function ensureRoot', openStart));
  assert.match(openBlock, /toast\(`Could not open/);
  assert.match(openBlock, /toast\(`“\$\{item\.title\}” has no IMDb or TMDB id/);
  assert.doesNotMatch(openBlock, /setStremioNote\(/);
  const rootStart = views.indexOf('function ensureRoot');
  const rootBlock = views.slice(rootStart, views.indexOf('function paintDefaultHome', rootStart));
  assert.match(rootBlock, /stremioNote, stremioHost/);
});

test('watch episode strip scrolls the active chip into view on mount', () => {
  const mountAt = views.indexOf("mountKids(\n      el,\n      h('div', { class: 'page-watch'");
  const block = views.slice(mountAt, views.indexOf('/* ---------------------------------- player', mountAt));
  assert.match(block, /\.ep-chip\.is-active/);
  assert.match(block, /strip\.scrollLeft \+=/);
  assert.doesNotMatch(block, /scrollIntoView/);
});
