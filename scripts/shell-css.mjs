import fs from 'node:fs';

// Single source of truth for the app shell stylesheet.
// `public/css/app.css` is the ONLY place styles are edited; the full
// stylesheet is inlined once into every served `index.html`:
//   - dev (PUBLIC_DIR=public): server/app.js injects it at request time
//   - build (`npm run build`): scripts/build-assets.mjs stamps it into
//     dist/public/index.html, minified.
// Inlining the whole sheet once avoids a second render-blocking stylesheet
// request and parsing the same rules twice (critical shell + deferred full CSS).
export const INLINE_CSS_PLACEHOLDER = '<!-- INLINE_APP_CSS -->';

export function inlineCssFrom(cssText) {
  const css = String(cssText ?? '').trim();
  if (!css) throw new Error('shell-css: app.css is empty.');
  if (css.includes('</style>')) {
    throw new Error('shell-css: refusing to inline CSS containing </style>.');
  }
  return css;
}

/** Stamps `css` into an HTML template at the placeholder. Fails loudly if absent. */
export function stampInlineCss(html, css) {
  if (!html.includes(INLINE_CSS_PLACEHOLDER)) {
    throw new Error(
      `shell-css: placeholder ${JSON.stringify(INLINE_CSS_PLACEHOLDER)} not found in index.html template.`,
    );
  }
  const safe = inlineCssFrom(css);
  return html.replace(INLINE_CSS_PLACEHOLDER, () => safe);
}

/** Reads the full stylesheet from app.css. */
export function readInlineCss(cssPath) {
  return inlineCssFrom(fs.readFileSync(cssPath, 'utf8'));
}
