import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  CRITICAL_CSS_EXTRA_MARKER,
  CRITICAL_CSS_MARKER,
  CRITICAL_CSS_PLACEHOLDER,
  criticalCssFrom,
  shellCssFrom,
  stampCriticalCss,
} from '../scripts/critical-css.mjs';
import { resolvePublicDir } from '../server/app.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('critical CSS is generated from app.css, never duplicated in the template', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const critical = criticalCssFrom(css);
  const shell = shellCssFrom(css);
  assert.ok(css.includes(CRITICAL_CSS_MARKER));
  assert.ok(css.includes(CRITICAL_CSS_EXTRA_MARKER));
  assert.ok(critical.includes(':root'), 'critical block carries the theme vars');
  assert.ok(!critical.includes('.card-poster'), 'pre-pages block excludes deferred sections');
  // Shell block (dev + build) also carries home essentials so content can
  // never paint at natural image size while the deferred sheet loads.
  assert.ok(shell.includes(':root'));
  assert.ok(shell.includes('.card-poster'), 'shell block includes card sizing');
  assert.ok(shell.includes('.row-track'), 'shell block includes row track sizing');
  assert.ok(shell.includes('.grid-cards'), 'shell block includes grid sizing');
  assert.ok(!shell.includes('.player-video'), 'below-fold player rules stay deferred');
  // Template carries the placeholder only — no pasted CSS copy.
  assert.ok(html.includes(CRITICAL_CSS_PLACEHOLDER));
  assert.ok(!html.includes(':root {'), 'index.html must not contain a CSS copy');
  assert.throws(() => stampCriticalCss('<p>no placeholder</p>', critical), /not found/);
  assert.throws(() => stampCriticalCss(html, 'x{}</style>'), /refusing/);
});

test('npm run build emits minified dist/public with a stamped shell', () => {
  execFileSync(process.execPath, ['scripts/build-assets.mjs'], { cwd: ROOT, stdio: 'pipe' });
  const dist = path.join(ROOT, 'dist', 'public');
  const builtHtml = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
  assert.ok(!builtHtml.includes(CRITICAL_CSS_PLACEHOLDER), 'placeholder replaced at build');
  assert.ok(builtHtml.includes('<style>'), 'critical CSS inlined at build');
  assert.ok(builtHtml.includes('data-defer-css'), 'deferred full stylesheet link kept');
  for (const rel of ['css/app.css', 'js/app.js', 'js/views.js', 'js/player.js', 'js/defer-css.js', 'favicon.svg']) {
    const src = fs.readFileSync(path.join(ROOT, 'public', rel));
    const out = fs.readFileSync(path.join(dist, rel));
    assert.ok(out.length > 0, `${rel} emitted`);
    if (/\.(js|css)$/i.test(rel)) {
      assert.ok(out.length < src.length, `${rel} minified (${out.length} < ${src.length})`);
    }
  }
  // Built JS parses as an ES module (files are type=module in the browser):
  // copy to .mjs and syntax-check with the same node that runs the tests.
  for (const rel of ['js/app.js', 'js/player.js', 'js/views.js']) {
    const srcPath = path.join(dist, rel);
    const tmpMjs = `${srcPath}.check.mjs`;
    fs.copyFileSync(srcPath, tmpMjs);
    try {
      execFileSync(process.execPath, ['--check', tmpMjs], { stdio: 'pipe' });
    } finally {
      fs.rmSync(tmpMjs, { force: true });
    }
  }
});

test('resolvePublicDir prefers dist, honors PUBLIC_DIR override', () => {
  const prev = process.env.PUBLIC_DIR;
  try {
    delete process.env.PUBLIC_DIR;
    assert.equal(resolvePublicDir(ROOT), path.join(ROOT, 'dist', 'public'));
    process.env.PUBLIC_DIR = 'public';
    assert.equal(resolvePublicDir(ROOT), path.join(ROOT, 'public'));
  } finally {
    if (prev === undefined) delete process.env.PUBLIC_DIR;
    else process.env.PUBLIC_DIR = prev;
  }
});
