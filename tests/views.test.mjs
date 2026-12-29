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

test('home Stremio rows expose genre/search controls and Load more pagination', () => {
  assert.match(views, /row-stremio-controls/);
  assert.match(views, /row-stremio-search/);
  assert.match(views, /row-stremio-more/);
  assert.match(views, /loadMoreStremioRow/);
  assert.match(views, /fetchAddonMeta/);
  assert.match(views, /isGenericStremioId/);
});
