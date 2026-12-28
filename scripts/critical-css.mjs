import fs from 'node:fs';

// Single source of truth for the above-the-fold CSS split.
// `public/css/app.css` is the ONLY place styles are edited; the inline
// critical block in every served `index.html` is generated from it:
//   - dev (PUBLIC_DIR=public): server/app.js injects it at request time
//   - build (`npm run build`): scripts/build-assets.mjs stamps it into
//     dist/public/index.html, minified.
// Everything before the pages marker is critical (base, topbar, footer,
// billboard, boot spinner); everything after defers via the preload link.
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

/** Reads the critical CSS straight from the readable source stylesheet. */
export function readCriticalCss(cssPath) {
  return criticalCssFrom(fs.readFileSync(cssPath, 'utf8'));
}
