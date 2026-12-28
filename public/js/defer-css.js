// Promotes the preloaded full stylesheet (link[data-defer-css]) to a normal
// stylesheet once it has downloaded. External file (not inline) so CSP
// `script-src 'self'` needs no inline-handler allowance. Runs deferred, so
// it never blocks first paint; the inline critical CSS covers that window.
//
// SAFETY: the promoted (full) sheet repeats the inline rules, so swapping
// rel=preload -> stylesheet must never cause a flash of unstyled content.
// If the sheet fails to load, retry once — a permanently unpromoted sheet
// would leave below-fold views (watch/detail/player) unstyled forever.
(function promoteDeferredCss() {
  var link = document.querySelector('link[data-defer-css]');
  if (!link) return;
  var retried = false;
  var apply = function () {
    link.rel = 'stylesheet';
    link.removeAttribute('data-defer-css');
  };
  var maybeRetry = function () {
    if (retried || link.sheet) return;
    retried = true;
    var fresh = document.createElement('link');
    fresh.rel = 'preload';
    fresh.as = 'style';
    fresh.href = link.href;
    fresh.setAttribute('data-defer-css', '');
    fresh.addEventListener('load', function () {
      fresh.rel = 'stylesheet';
      fresh.removeAttribute('data-defer-css');
    }, { once: true });
    document.head.appendChild(fresh);
  };
  if (link.sheet) {
    apply();
  } else {
    link.addEventListener('load', apply, { once: true });
    link.addEventListener('error', maybeRetry, { once: true });
    // Slow-network safety net: if the sheet still has not landed after 5s,
    // promote whatever arrived or retry (never leave pages unstyled).
    window.setTimeout(function () {
      if (document.querySelector('link[data-defer-css]')) {
        if (link.sheet) apply();
        else maybeRetry();
      }
    }, 5000);
  }
})();
