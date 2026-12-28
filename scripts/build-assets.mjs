/**
 * Build-time asset minification (deployment only — sources stay readable).
 *
 * Reads `public/` and writes `dist/public/`:
 *   - JS/CSS minified with esbuild (file-for-file; no bundling, import
 *     graphs and module URLs are untouched, so nothing can break at runtime).
 *   - `index.html`: the full css/app.css stylesheet minified and stamped into
 *     the `<!-- INLINE_APP_CSS -->` placeholder, so the browser parses one
 *     inline stylesheet with no extra render-blocking CSS request.
 *   - everything else (favicon.svg, …) copied verbatim.
 *
 * The server serves `dist/public/` when it exists (see server/app.js
 * resolvePublicDir); `npm run dev` / `npm start` without a build keep
 * serving readable `public/` with the full CSS generated on the fly.
 * Output is gitignored — never commit it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { inlineCssFrom, stampInlineCss } from './shell-css.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'public');
const OUT = path.join(ROOT, 'dist', 'public');

const MINIFY_EXTS = new Set(['.js', '.mjs', '.css']);

function walk(dir, base = dir, out = []) {
  for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, name.name);
    if (name.isDirectory()) walk(full, base, out);
    else if (name.isFile()) out.push(path.relative(base, full));
  }
  return out;
}

async function minifyFile(inPath, outPath) {
  const loader = path.extname(inPath) === '.css' ? 'css' : 'js';
  const result = await esbuild.build({
    entryPoints: [inPath],
    outfile: outPath,
    minify: true,
    loader: { [path.extname(inPath) || '.js']: loader },
    logLevel: 'silent',
    write: true,
  });
  for (const w of result.warnings || []) console.warn(`[build] ${w.text}`);
}

async function main() {
  if (!fs.existsSync(SRC)) throw new Error(`build-assets: missing source dir ${SRC}`);
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  const cssText = fs.readFileSync(path.join(SRC, 'css', 'app.css'), 'utf8');
  const fullCss = inlineCssFrom(cssText);
  const fullCssMin = (
    await esbuild.build({
      stdin: { contents: fullCss, loader: 'css' },
      write: false,
      minify: true,
      logLevel: 'silent',
    })
  ).outputFiles?.[0]?.text;
  if (!fullCssMin) throw new Error('build-assets: full CSS minification produced no output');

  const files = walk(SRC);
  let minified = 0;
  for (const rel of files) {
    const inPath = path.join(SRC, rel);
    const outPath = path.join(OUT, rel);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const ext = path.extname(rel).toLowerCase();
    if (rel === 'index.html') {
      const html = fs.readFileSync(inPath, 'utf8');
      const stamped = stampInlineCss(html, fullCssMin.trimEnd());
      fs.writeFileSync(outPath, stamped);
      console.log(`[build] index.html (full CSS inlined, ${fullCssMin.length} B minified)`);
    } else if (MINIFY_EXTS.has(ext)) {
      await minifyFile(inPath, outPath);
      minified += 1;
    } else {
      fs.copyFileSync(inPath, outPath);
    }
  }
  console.log(`[build] wrote ${files.length} files (${minified} minified) -> dist/public/`);
}

main().catch((err) => {
  console.error(`[build] failed: ${err?.stack || err}`);
  process.exitCode = 1;
});
