import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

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
