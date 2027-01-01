import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Point config at a throwaway database before importing any server module.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reelraid-waf-'));
process.env.DATA_DIR = dataDir;
process.env.TMDB_API_KEY = '';
process.env.TMDB_READ_TOKEN = '';
process.env.ADMIN_TOKEN = 'test-admin-token';
process.env.SECRET = 'test-secret';
process.env.REELRAID_ALLOW_PRIVATE_FETCH = '1'; // probe tests target a local mock server
process.env.EMBED_PROBE_TIMEOUT_MS = '700';

const waf = await import('../server/waf.js');
const { checkStream } = await import('../server/streamcheck.js');
const { run } = await import('../server/db.js');

const hits = new Map();
const seenHeaders = [];
let slowActive = 0;
let slowMaxActive = 0;
let server;
let base;

const page = (title, body = '') => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

test.before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    hits.set(url.pathname, (hits.get(url.pathname) || 0) + 1);
    seenHeaders.push({ path: url.pathname, headers: req.headers });
    const send = (status, headers, body) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
      res.end(body);
    };
    switch (url.pathname) {
      case '/ok':
        return send(200, {}, page('Player', '<video></video>'));
      case '/cf-challenge':
        return send(
          403,
          { 'cf-mitigated': 'challenge', server: 'cloudflare' },
          page('Just a moment...', '<script src="/cdn-cgi/challenge-platform/x"></script><p>Verify you are human</p>'),
        );
      case '/cf-challenge-blocked':
        return send(
          403,
          { 'cf-mitigated': 'challenge', server: 'cloudflare', 'X-Frame-Options': 'SAMEORIGIN' },
          page('Just a moment...', '<p>Verify you are human</p>'),
        );
      case '/cf-block':
        return send(403, { server: 'cloudflare' }, page('Attention Required! | Cloudflare', '<p>Sorry, you have been blocked Error 1020</p>'));
      case '/xfo-deny':
        return send(200, { 'X-Frame-Options': 'DENY' }, page('Player'));
      case '/xfo-sameorigin':
        return send(200, { 'X-Frame-Options': 'SameOrigin' }, page('Player'));
      case '/csp-none':
        return send(200, { 'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'" }, page('Player'));
      case '/csp-self':
        return send(200, { 'Content-Security-Policy': "frame-ancestors 'self' https://partner.example" }, page('Player'));
      case '/csp-wild':
        return send(200, { 'Content-Security-Policy': 'frame-ancestors *' }, page('Player'));
      case '/csp-https':
        return send(200, { 'Content-Security-Policy': 'frame-ancestors https:' }, page('Player'));
      case '/turnstile':
        return send(200, {}, page('Player', '<div class="cf-turnstile" data-sitekey="abc"></div>'));
      case '/recaptcha':
        return send(200, {}, page('Player', '<div class="g-recaptcha" data-sitekey="abc"></div>'));
      case '/hcaptcha':
        return send(200, {}, page('Player', '<script>hcaptcha.render("x")</script>'));
      case '/ddos':
        return send(403, { server: 'DDoS-Guard' }, page('DDoS-Guard', '<p>Checking your browser</p>'));
      case '/sucuri':
        return send(403, {}, page('Sucuri WebSite Firewall - Access Denied'));
      case '/incapsula':
        return send(403, {}, page('Request unsuccessful', 'Request unsuccessful. Incapsula incident ID: 1234'));
      case '/datadome':
        return send(403, {}, page('Blocked', '<iframe src="https://geo.captcha-delivery.com/captcha/"></iframe>'));
      case '/px':
        return send(200, {}, page('Checking', '<div id="px-captcha"></div>'));
      case '/awswaf':
        return send(403, {}, page('Human verification', '<script>window.awsWafCookieDomainList = [];</script>'));
      case '/akamai':
        return send(403, {}, page('Access Denied', 'Access Denied Reference #18.abcd1234'));
      case '/manifest-waf.m3u8':
        return send(200, { server: 'cloudflare' }, page('Just a moment...', '<p>Verify you are human</p>'));
      case '/notfound':
        return send(404, {}, page('Not Found'));
      case '/redirect':
        res.writeHead(302, { Location: '/ok' });
        return res.end();
      case '/slow':
        setTimeout(() => send(200, {}, page('Slow Player')), 1400);
        return undefined;
      case '/slow-ok':
        slowActive += 1;
        slowMaxActive = Math.max(slowMaxActive, slowActive);
        setTimeout(() => {
          slowActive -= 1;
          send(200, {}, page('Player', '<video></video>'));
        }, 80);
        return undefined;
      default:
        return send(404, {}, page('Missing'));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* Pure classification helpers                                         */
/* ------------------------------------------------------------------ */

test('CSP frame-ancestors and X-Frame-Options classification', () => {
  assert.equal(waf.cspFrameAncestorBlock("default-src 'self'; frame-ancestors 'none'"), "CSP frame-ancestors 'none'");
  assert.match(waf.cspFrameAncestorBlock("frame-ancestors 'self'"), /frame-ancestors/);
  assert.equal(waf.cspFrameAncestorBlock('frame-ancestors *'), '');
  assert.equal(waf.cspFrameAncestorBlock('frame-ancestors https:'), '');
  assert.equal(waf.cspFrameAncestorBlock("default-src 'self'"), '');

  const h = (entries) => new Headers(entries);
  assert.equal(waf.analyzeFrameHeaders(h({ 'X-Frame-Options': 'DENY' })), 'X-Frame-Options: DENY');
  assert.equal(waf.analyzeFrameHeaders(h({ 'X-Frame-Options': 'SameOrigin' })), 'X-Frame-Options: SAMEORIGIN');
  assert.equal(waf.analyzeFrameHeaders(h({ 'X-Frame-Options': 'ALLOWALL' })), '');
  assert.match(
    waf.analyzeFrameHeaders(h({ 'Content-Security-Policy': "frame-ancestors 'none'" })),
    /CSP frame-ancestors/,
  );
});

/* ------------------------------------------------------------------ */
/* Live local probe (real fetch, deterministic mock pages)             */
/* ------------------------------------------------------------------ */

test('probeEmbed classifies Cloudflare challenge, framing blocks, captchas and ordinary pages', async () => {
  const ok = await waf.probeEmbed(`${base}/ok`, {}, { useCache: false });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.httpStatus, 200);
  assert.equal(ok.frameBlocked, false);
  assert.equal(ok.waf, null);

  const cf = await waf.probeEmbed(`${base}/cf-challenge`, {}, { useCache: false });
  assert.equal(cf.status, 'challenge');
  assert.equal(cf.waf.vendor, 'cloudflare');
  assert.equal(cf.waf.captcha, true);
  assert.equal(cf.frameBlocked, false);

  const cfBlocked = await waf.probeEmbed(`${base}/cf-challenge-blocked`, {}, { useCache: false });
  // Framing headers on a challenge page are not a hard framing block: the real
  // browser may clear the check and frame the player, so this stays 'challenge'
  // (frameBlocked still records what the probe response carried).
  assert.equal(cfBlocked.status, 'challenge');
  assert.equal(cfBlocked.frameBlocked, true);
  assert.equal(cfBlocked.frameReason, 'X-Frame-Options: SAMEORIGIN');
  assert.equal(cfBlocked.waf.captcha, true);

  const cfBlock = await waf.probeEmbed(`${base}/cf-block`, {}, { useCache: false });
  assert.equal(cfBlock.status, 'blocked');
  assert.equal(cfBlock.waf.vendor, 'cloudflare');
  assert.equal(cfBlock.waf.captcha, false);

  const xfoDeny = await waf.probeEmbed(`${base}/xfo-deny`, {}, { useCache: false });
  assert.equal(xfoDeny.status, 'frame_blocked');
  assert.equal(xfoDeny.frameReason, 'X-Frame-Options: DENY');

  const xfoSame = await waf.probeEmbed(`${base}/xfo-sameorigin`, {}, { useCache: false });
  assert.equal(xfoSame.status, 'frame_blocked');
  assert.equal(xfoSame.frameReason, 'X-Frame-Options: SAMEORIGIN');

  const cspNone = await waf.probeEmbed(`${base}/csp-none`, {}, { useCache: false });
  assert.equal(cspNone.status, 'frame_blocked');
  assert.match(cspNone.frameReason, /CSP frame-ancestors 'none'/);

  const cspSelf = await waf.probeEmbed(`${base}/csp-self`, {}, { useCache: false });
  assert.equal(cspSelf.status, 'frame_blocked');
  assert.match(cspSelf.frameReason, /CSP frame-ancestors 'self'/);

  const cspWild = await waf.probeEmbed(`${base}/csp-wild`, {}, { useCache: false });
  assert.equal(cspWild.status, 'ok');
  assert.equal(cspWild.frameBlocked, false);

  const cspHttps = await waf.probeEmbed(`${base}/csp-https`, {}, { useCache: false });
  assert.equal(cspHttps.status, 'ok');

  const turnstile = await waf.probeEmbed(`${base}/turnstile`, {}, { useCache: false });
  assert.equal(turnstile.status, 'challenge');
  assert.equal(turnstile.waf.label, 'Cloudflare Turnstile');
  assert.equal(turnstile.waf.captcha, true);

  const recaptcha = await waf.probeEmbed(`${base}/recaptcha`, {}, { useCache: false });
  assert.equal(recaptcha.status, 'challenge');
  assert.equal(recaptcha.waf.label, 'reCAPTCHA');

  const hcaptcha = await waf.probeEmbed(`${base}/hcaptcha`, {}, { useCache: false });
  assert.equal(hcaptcha.status, 'challenge');
  assert.equal(hcaptcha.waf.label, 'hCaptcha');

  const ddos = await waf.probeEmbed(`${base}/ddos`, {}, { useCache: false });
  assert.equal(ddos.status, 'challenge');
  assert.equal(ddos.waf.vendor, 'ddos-guard');
  assert.equal(ddos.waf.captcha, true);

  const sucuri = await waf.probeEmbed(`${base}/sucuri`, {}, { useCache: false });
  assert.equal(sucuri.status, 'blocked');
  assert.equal(sucuri.waf.vendor, 'sucuri');
  assert.equal(sucuri.waf.captcha, false);

  const incapsula = await waf.probeEmbed(`${base}/incapsula`, {}, { useCache: false });
  assert.equal(incapsula.status, 'blocked');
  assert.equal(incapsula.waf.vendor, 'imperva');

  const datadome = await waf.probeEmbed(`${base}/datadome`, {}, { useCache: false });
  assert.equal(datadome.status, 'challenge');
  assert.equal(datadome.waf.vendor, 'datadome');

  const px = await waf.probeEmbed(`${base}/px`, {}, { useCache: false });
  assert.equal(px.status, 'challenge');
  assert.equal(px.waf.vendor, 'perimeterx');

  const aws = await waf.probeEmbed(`${base}/awswaf`, {}, { useCache: false });
  assert.equal(aws.status, 'challenge');
  assert.equal(aws.waf.vendor, 'aws-waf');

  const akamai = await waf.probeEmbed(`${base}/akamai`, {}, { useCache: false });
  assert.equal(akamai.status, 'blocked');
  assert.equal(akamai.waf.vendor, 'akamai');

  const notFound = await waf.probeEmbed(`${base}/notfound`, {}, { useCache: false });
  assert.equal(notFound.status, 'http_error');
  assert.equal(notFound.httpStatus, 404);

  const redirect = await waf.probeEmbed(`${base}/redirect`, {}, { useCache: false });
  assert.equal(redirect.status, 'ok');
  assert.equal(redirect.finalUrl.endsWith('/ok'), true);

  const bad = await waf.probeEmbed('ftp://example.com/x', {}, { useCache: false });
  assert.equal(bad.status, 'unreachable');
  assert.equal(bad.detail, 'Only http(s) URLs are supported');

  const slow = await waf.probeEmbed(`${base}/slow`, {}, { useCache: false });
  assert.equal(slow.status, 'unreachable');
  assert.equal(slow.detail, 'Probe timed out');
});

test('probeEmbed sends browser headers, forwards provider headers, caches results and expires stale rows', async () => {
  seenHeaders.length = 0;
  const before = hits.get('/ok') || 0;
  const first = await waf.probeEmbed(`${base}/ok?cache=1`, { 'User-Agent': 'ReelraidCustomUA/1.0', Referer: 'https://provider.example/' });
  assert.equal(first.status, 'ok');
  assert.equal(first.cached, undefined);
  assert.equal(hits.get('/ok'), before + 1);
  const sent = seenHeaders.find((x) => x.path === '/ok');
  assert.equal(sent.headers['user-agent'], 'ReelraidCustomUA/1.0');
  assert.equal(sent.headers.referer, 'https://provider.example/');

  const second = await waf.probeEmbed(`${base}/ok?cache=1`, { 'User-Agent': 'ReelraidCustomUA/1.0', Referer: 'https://provider.example/' });
  assert.equal(second.status, 'ok');
  assert.equal(second.cached, true);
  assert.equal(hits.get('/ok'), before + 1, 'second probe must be served from embed_checks cache');

  // A different header set hashes to a different cache row.
  const third = await waf.probeEmbed(`${base}/ok?cache=1`, { 'User-Agent': 'OtherUA/2.0' });
  assert.equal(third.cached, undefined);
  assert.equal(hits.get('/ok'), before + 2);

  // Expire every cached row -> probe goes back to the network.
  run('UPDATE embed_checks SET checked_at = 0');
  const expired = await waf.probeEmbed(`${base}/ok?cache=1`, { 'User-Agent': 'ReelraidCustomUA/1.0', Referer: 'https://provider.example/' });
  assert.equal(expired.cached, undefined);
  assert.equal(hits.get('/ok'), before + 3);
});

test('annotateEmbedSources attaches probes to embeds only and leaves direct sources alone', async () => {
  const sources = [
    { id: 'direct:0', mode: 'direct', url: '/api/proxy?t=abc' },
    { id: 'mock:embed', mode: 'embed', url: `${base}/cf-challenge-blocked` },
    { id: 'ok:embed', mode: 'embed', url: `${base}/ok` },
  ];
  await waf.annotateEmbedSources(sources, { useCache: false });
  assert.equal('embedProbe' in sources[0], false);
  assert.equal(sources[1].embedProbe.status, 'challenge');
  assert.equal(sources[1].embedProbe.waf.vendor, 'cloudflare');
  assert.equal(sources[2].embedProbe.status, 'ok');

  const lines = {
    ok: waf.describeEmbedProbe(sources[2].embedProbe),
    frame: waf.describeEmbedProbe(sources[1].embedProbe),
    challenge: waf.describeEmbedProbe({ status: 'challenge', httpStatus: 403, frameBlocked: false, waf: { label: 'Cloudflare check', captcha: true } }),
    unreachable: waf.describeEmbedProbe({ status: 'unreachable', detail: 'Probe timed out' }),
  };
  assert.match(lines.ok, /responded 200/);
  assert.match(lines.frame, /Blocks embedding \(X-Frame-Options: SAMEORIGIN\)/);
  assert.match(lines.frame, /Cloudflare check/);
  assert.match(lines.challenge, /Cloudflare check \(HTTP 403\)/);
  assert.match(lines.unreachable, /Probe timed out/);
});

test('annotateEmbedSources bounds concurrent embed probes', async () => {
  slowActive = 0;
  slowMaxActive = 0;
  const sources = Array.from({ length: 9 }, (_, i) => ({
    id: `slow-${i}`,
    mode: 'embed',
    url: `${base}/slow-ok?i=${i}`,
  }));
  await waf.annotateEmbedSources(sources, { useCache: false });
  assert.equal(sources.every((s) => s.embedProbe?.status === 'ok'), true);
  assert.ok(slowMaxActive <= 4, `expected at most 4 concurrent probes, saw ${slowMaxActive}`);
  assert.ok(slowMaxActive >= 2, `expected probes to overlap, saw ${slowMaxActive}`);
});

test('direct stream check reports WAF blocks and captcha pages instead of hiding them as generic web pages', async () => {
  const blocked = await checkStream(`${base}/cf-challenge`);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.detail, 'Upstream blocked by Cloudflare check (HTTP 403)');

  const captchaPage = await checkStream(`${base}/turnstile`);
  assert.equal(captchaPage.ok, false);
  assert.equal(captchaPage.detail, 'Upstream returned a Cloudflare Turnstile page, not a video stream');

  const plainPage = await checkStream(`${base}/ok`);
  assert.equal(plainPage.ok, false);
  assert.equal(plainPage.detail, 'URL returned a web page, not a video stream');

  const manifestWaf = await checkStream(`${base}/manifest-waf.m3u8`);
  assert.equal(manifestWaf.ok, false);
  assert.equal(manifestWaf.kind, 'hls');
  assert.equal(manifestWaf.detail, 'Manifest returned a Cloudflare check page, not an HLS manifest');
});
