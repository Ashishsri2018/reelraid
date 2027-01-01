import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { clampMenuLeft, epCode, fmtDate, progressLabel, resumeTarget, watchTargetFor } from '../public/js/ui.js';

test('fmtDate treats YYYY-MM-DD as a local calendar date and rejects impossible dates', () => {
  const expected = new Date(2024, 0, 15).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
  assert.equal(fmtDate('2024-01-15'), expected);
  assert.equal(fmtDate('2024-02-30'), '');
  assert.equal(fmtDate('2024-13-01'), '');
  assert.equal(fmtDate('not a date'), '');
  assert.equal(fmtDate(''), '');
  assert.ok(fmtDate('2024-01-15T10:20:30Z').includes('2024'));
});

test('clampMenuLeft keeps wide popovers inside the viewport with an edge margin', () => {
  assert.deepEqual(clampMenuLeft({ desiredLeft: 50, menuWidth: 200, viewportWidth: 800 }), {
    left: 50,
    clamped: false,
  });
  // Off-screen left on mobile (wide right-aligned source menu beside a narrow trigger).
  assert.deepEqual(clampMenuLeft({ desiredLeft: -140, menuWidth: 351, viewportWidth: 375, margin: 10 }), {
    left: 10,
    clamped: true,
  });
  // Off-screen right clamps against the right margin.
  assert.deepEqual(clampMenuLeft({ desiredLeft: 500, menuWidth: 200, viewportWidth: 400, margin: 10 }), {
    left: 190,
    clamped: true,
  });
  // Menu wider than the available viewport still pins to the left margin.
  assert.deepEqual(clampMenuLeft({ desiredLeft: 30, menuWidth: 600, viewportWidth: 375, margin: 12 }), {
    left: 12,
    clamped: true,
  });
  assert.deepEqual(clampMenuLeft(), { left: 0, clamped: false });
  assert.deepEqual(clampMenuLeft({ desiredLeft: 50, menuWidth: 200, viewportWidth: 800, margin: -5 }), {
    left: 50,
    clamped: false,
  });

  const ui = fs.readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  const start = ui.indexOf('function positionMenu()');
  const end = ui.indexOf('function renderOptions()', start);
  assert.ok(start >= 0 && end > start);
  const block = ui.slice(start, end);
  assert.match(block, /menu\.style\.left = '';\s*menu\.style\.right = '';/);
  assert.match(block, /const menuRect = menu\.getBoundingClientRect\(\);/);
  assert.match(block, /clampMenuLeft\(\{/);
  assert.match(block, /menu\.style\.left = `\$\{Math\.round\(positioned\.left - containingLeft\)\}px`;/);
  assert.match(block, /menu\.style\.right = 'auto';/);
});

test('mobile modals fit the dynamic viewport above safe-area navigation insets', () => {
  const css = fs.readFileSync(new URL('../public/css/app.css', import.meta.url), 'utf8');
  const backdrop = css.slice(css.indexOf('.modal-backdrop {'), css.indexOf('.modal-backdrop.show'));
  assert.ok(backdrop.length > 0);
  assert.match(backdrop, /height:\s*100vh;/);
  assert.match(backdrop, /height:\s*100dvh;/);
  assert.match(backdrop, /env\(safe-area-inset-bottom/);
  const modalStart = css.indexOf('\n.modal {');
  const modal = css.slice(modalStart, css.indexOf('\n.modal-backdrop.show .modal', modalStart));
  assert.ok(modal.length > 0);
  assert.match(modal, /max-height:\s*100%/);
  assert.doesNotMatch(modal, /100vh - 40px/);
  const body = css.slice(css.indexOf('.modal-body {'), css.indexOf('.modal-foot {'));
  assert.match(body, /min-height:\s*0/);
  const mobileStart = css.indexOf('@media (max-width: 600px)', css.indexOf('.modal-lead {'));
  assert.ok(mobileStart > 0);
  const mobile = css.slice(mobileStart, mobileStart + 900);
  assert.match(mobile, /\.modal-backdrop\s*\{[\s\S]{0,500}?safe-area-inset-bottom/);

  const ui = fs.readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  assert.match(ui, /\bedit:\s*'<path/);
  assert.match(ui, /\bgear:\s*'<path/);
});

test('season 0 specials are preserved in resume targets and labels', () => {
  const special = {
    type: 'series',
    progress: { season: 0, episode: 2, position: 10, percent: 10, duration: 100 },
  };
  assert.deepEqual(resumeTarget(special), {
    season: 0,
    episode: 2,
    position: 10,
    percent: 10,
  });
  assert.equal(progressLabel(special), 'Special 2');
  const target = watchTargetFor(special);
  assert.equal(target.season, 0);
  assert.equal(target.episode, 2);
  assert.equal(target.label, `Resume · ${epCode(0, 2)}`);
  assert.equal(target.label, 'Resume · Special 2');

  // Series with no progress prefers a regular season over specials.
  const withSpecials = {
    type: 'series',
    seasons: [
      { season: 0, episodeCount: 3 },
      { season: 1, episodeCount: 8 },
    ],
    episodes: [{ episode: 1 }],
  };
  assert.deepEqual(watchTargetFor(withSpecials), {
    season: 1,
    episode: 1,
    label: 'Watch S1 E1',
  });

  // A specials-only series still opens its specials instead of inventing season 1.
  const specialsOnly = {
    type: 'series',
    seasons: [{ season: 0, episodeCount: 3 }],
    episodes: [{ episode: 5 }],
  };
  assert.deepEqual(watchTargetFor(specialsOnly), {
    season: 0,
    episode: 5,
    label: 'Watch Special 5',
  });
});

test('toasts can carry an Undo action and card links keep visible text as their name', () => {
  const ui = fs.readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
  const toastStart = ui.indexOf('export function toast(');
  const toastBlock = ui.slice(toastStart, ui.indexOf('/*', toastStart + 10));
  assert.match(toastBlock, /action = null/);
  assert.match(toastBlock, /toast-action/);
  assert.match(toastBlock, /action\.onClick\?\.\(\)/);
  const cardStart = ui.indexOf('export function cardEl(');
  const cardBlock = ui.slice(cardStart, ui.indexOf('export function rowSection', cardStart));
  assert.doesNotMatch(cardBlock, /'aria-label': item\.title/);
});

test('primary buttons, card remove, billboard dots, and player focus stay usable', () => {
  const css = fs.readFileSync(new URL('../public/css/app.css', import.meta.url), 'utf8');
  const btnPrimary = css.slice(css.indexOf('.btn-primary {'), css.indexOf('.btn-primary:hover'));
  assert.match(btnPrimary, /color:\s*var\(--accent-ink\)/);
  const cardRemove = css.slice(css.indexOf('.card-remove {'), css.indexOf('.card-wrap:hover .card-remove'));
  assert.doesNotMatch(cardRemove, /opacity:\s*0/);
  assert.match(cardRemove, /width:\s*38px/);
  const bbDot = css.slice(css.indexOf('.bb-dot {'), css.indexOf('.bb-dot::before'));
  assert.match(bbDot, /height:\s*24px/);
  assert.match(css, /\.player:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent-soft\)/);
  assert.match(css, /\.pc-vol:focus-visible::-webkit-slider-thumb/);
  assert.match(css, /\.toast-action\s*\{/);
});

test('brand mark carries no glow and the short billboard keeps its bleed', () => {
  const css = fs.readFileSync(new URL('../public/css/app.css', import.meta.url), 'utf8');
  const markStart = css.indexOf('.brand-mark {');
  const mark = css.slice(markStart, css.indexOf('.brand-name {', markStart));
  assert.ok(mark.length > 0);
  assert.doesNotMatch(mark, /drop-shadow/);
  assert.doesNotMatch(css, /--accent-glow/);
  const nameStart = css.indexOf('.brand-name {');
  assert.match(css.slice(nameStart, nameStart + 400), /background-clip:\s*text/);
  assert.match(css, /\.billboard-short\s*\{[^}]*height:\s*clamp\(360px, 54vh, 580px\)/);
  assert.match(css, /\.billboard-short\s*\{[^}]*height:\s*clamp\(380px, 58vh, 540px\)/);
  const short = css.slice(css.indexOf('.billboard-short {'), css.indexOf('.billboard-short {') + 200);
  assert.doesNotMatch(short, /margin-top/);
  const master = css.slice(
    css.indexOf('.settings-stremio-master input'),
    css.indexOf('.switch {', css.indexOf('.settings-stremio-master input')),
  );
  assert.match(master, /width:\s*38px/);
  assert.match(master, /height:\s*22px/);
});
