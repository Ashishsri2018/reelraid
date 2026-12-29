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
