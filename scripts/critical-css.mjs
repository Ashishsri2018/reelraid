import fs from 'node:fs';

// Single source of truth for the above-the-fold CSS split.
// `public/css/app.css` is the ONLY place styles are edited; the inline
// critical block in every served `index.html` is generated from it:
//   - dev (PUBLIC_DIR=public): server/app.js injects it at request time
//   - build (`npm run build`): scripts/build-assets.mjs stamps it into
//     dist/public/index.html, minified.
// Everything before the pages marker is critical (base, topbar, footer,
// billboard, boot spinner). Everything after defers via the preload link —
// BUT home/browse essentials (pages/rows/cards/grids) are duplicated into
// the critical block by `shellCssFrom` so content can never paint unstyled
// while the deferred sheet is still loading (cold-load giant images).
export const CRITICAL_CSS_MARKER = '/* ---------------------------------- pages ---------------------------------- */';
export const CRITICAL_CSS_PLACEHOLDER = '<!-- INLINE_CRITICAL_CSS -->';

export function criticalCssFrom(cssText) {
  const at = cssText.indexOf(CRITICAL_CSS_MARKER);
  if (at === -1) {
    throw new Error(
      `critical-css: marker not found in app.css (expected ${JSON.stringify(CRITICAL_CSS_MARKER)}). ` +
        'Keep the pages section marker in public/css/app.css — see scripts/critical-css.mjs.',
    );
  }
  return cssText.slice(0, at);
}

/** Section after which the deferred sheet may safely take over (home essentials end). */
export const CRITICAL_CSS_EXTRA_MARKER = '/* ---------------------------- browse controls ---------------------------- */';

/**
 * Full shell CSS for the inline block: everything before the pages marker,
 * PLUS pages/rows/cards/grids (home + browse above the fold). The deferred
 * stylesheet repeats these rules later; identical rules in two sheets are
 * harmless, but a missing sheet must never leave images at natural size.
 */
export function shellCssFrom(cssText) {
  const critical = criticalCssFrom(cssText);
  const extraAt = cssText.indexOf(CRITICAL_CSS_EXTRA_MARKER);
  if (extraAt === -1) {
    throw new Error(
      `critical-css: extra marker not found in app.css (expected ${JSON.stringify(CRITICAL_CSS_EXTRA_MARKER)}).`,
    );
  }
  const pagesAt = cssText.indexOf(CRITICAL_CSS_MARKER);
  return cssText.slice(0, pagesAt) + cssText.slice(pagesAt, extraAt);
}

/** Stamps `css` into an HTML template at the placeholder. Fails loudly if absent. */
export function stampCriticalCss(html, css) {
  if (!html.includes(CRITICAL_CSS_PLACEHOLDER)) {
    throw new Error(
      `critical-css: placeholder ${JSON.stringify(CRITICAL_CSS_PLACEHOLDER)} not found in index.html template.`,
    );
  }
  if (css.includes('</style>')) {
    throw new Error('critical-css: refusing to inline CSS containing </style>.');
  }
  return html.replace(CRITICAL_CSS_PLACEHOLDER, () => css);
}

/** Reads the full shell CSS (critical + home essentials) from app.css. */
export function readCriticalCss(cssPath) {
  return shellCssFrom(fs.readFileSync(cssPath, 'utf8'));
}
