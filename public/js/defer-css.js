// Promotes the preloaded full stylesheet (link[data-defer-css]) to a normal
// stylesheet once it has downloaded. External file (not inline) so CSP
// `script-src 'self'` needs no inline-handler allowance. Runs deferred, so
// it never blocks first paint; the inline critical CSS covers that window.
(function promoteDeferredCss() {
  var link = document.querySelector('link[data-defer-css]');
  if (!link) return;
  var apply = function () {
    link.rel = 'stylesheet';
    link.removeAttribute('data-defer-css');
  };
  if (link.sheet) {
    apply();
  } else {
    link.addEventListener('load', apply, { once: true });
  }
})();
