import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  INLINE_CSS_PLACEHOLDER,
  inlineCssFrom,
  stampInlineCss,
} from '../scripts/shell-css.mjs';
import { resolvePublicDir } from '../server/app.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the full app stylesheet is generated from app.css, never duplicated in the template', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const inline = inlineCssFrom(css);
  assert.ok(inline.includes(':root'), 'full sheet carries the theme vars');
  assert.ok(inline.includes('.card-poster'), 'full sheet includes card sizing');
  assert.ok(inline.includes('.row-track'), 'full sheet includes row track sizing');
  assert.ok(inline.includes('.grid-cards'), 'full sheet includes grid sizing');
  assert.ok(inline.includes('.player-video'), 'full sheet includes player rules');
  // Template carries the placeholder only — no pasted CSS copy, no deferred sheet link.
  assert.ok(html.includes(INLINE_CSS_PLACEHOLDER));
  assert.ok(!html.includes(':root {'), 'index.html must not contain a CSS copy');
  assert.ok(!html.includes('data-defer-css'), 'no deferred stylesheet link');
  assert.ok(!html.includes('defer-css.js'), 'no deferred stylesheet script');
  assert.doesNotMatch(html, /<link\b[^>]*\brel=["']stylesheet["']/i, 'template does not link an external stylesheet');
  assert.throws(() => inlineCssFrom('   '), /empty/);
  assert.throws(() => inlineCssFrom('x{}</style>'), /refusing/);
  assert.throws(() => stampInlineCss('<p>no placeholder</p>', css), /not found/);
  assert.throws(() => stampInlineCss(html, 'x{}</style>'), /refusing/);
});

test('npm run build emits minified dist/public with a stamped shell', () => {
  execFileSync(process.execPath, ['scripts/build-assets.mjs'], { cwd: ROOT, stdio: 'pipe' });
  const dist = path.join(ROOT, 'dist', 'public');
  const builtHtml = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
  assert.ok(!builtHtml.includes(INLINE_CSS_PLACEHOLDER), 'placeholder replaced at build');
  assert.ok(builtHtml.includes('<style>'), 'full CSS inlined at build');
  assert.doesNotMatch(builtHtml, /<link\b[^>]*\brel=["']stylesheet["']/i, 'built shell has no external stylesheet link');
  assert.ok(!builtHtml.includes('data-defer-css'), 'no deferred full stylesheet link');
  assert.ok(!builtHtml.includes('defer-css.js'), 'no deferred stylesheet script');
  const builtCss = fs.readFileSync(path.join(dist, 'css', 'app.css'), 'utf8');
  assert.ok(builtHtml.includes(builtCss.trim()), 'built shell carries the full minified stylesheet inline');
  assert.ok(builtCss.includes('.player-video'), 'minified app.css still emitted for compatibility');
  for (const rel of ['css/app.css', 'js/app.js', 'js/views.js', 'js/player.js', 'favicon.svg']) {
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

test('entry and module imports carry a cache-busting version query', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  assert.match(html, /<script type="module" src="\/js\/app\.js\?v=[^"]+"><\/script>/);
  const jsDir = path.join(ROOT, 'public/js');
  for (const name of fs.readdirSync(jsDir).filter((n) => n.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(jsDir, name), 'utf8');
    const imports = [
      ...src.matchAll(/\bfrom\s+['"](\.\/[^'"]+\.js[^'"]*)['"]/g),
      ...src.matchAll(/\bimport\(\s*['"](\.\/[^'"]+\.js[^'"]*)['"]\s*\)/g),
    ];
    for (const [, spec] of imports) {
      assert.match(spec, /\?v=[^&'"]+$/, `${name} import ${spec} must carry ?v=`);
    }
    if (name === 'app.js') {
      assert.ok(imports.some(([, spec]) => spec.startsWith('./settings.js?v=')), 'lazy Settings import must be versioned');
      assert.ok(imports.some(([, spec]) => spec.startsWith('./admin.js?v=')), 'lazy Admin import must be versioned');
    }
    if (name === 'views.js') {
      assert.ok(imports.some(([, spec]) => spec.startsWith('./player.js?v=')), 'lazy Player import must be versioned');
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
