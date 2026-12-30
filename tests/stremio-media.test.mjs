import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns/promises';

// Config resolves on first import, so isolate runtime state before loading server modules.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'reelraid-stremio-media-test-'));
process.env.DATA_DIR = scratch;
process.env.SECRET = 'unit-test-secret';
process.env.ADMIN_TOKEN = 'unit-test-admin';
process.env.TMDB_API_KEY = '';
process.env.TMDB_READ_TOKEN = '';
process.env.PROXY_ALLOW_HOSTS = '';

const {
  STREMIO_PROXY_MAX_ITEMS,
  STREMIO_RESOLVE_CONCURRENCY,
  classifyResolvablePage,
  classifyStremioMedia,
  clearStremioResolveCache,
  isUnsupportedStremioUrl,
  resolveStremioItem,
  resolveStremioItems,
} = await import('../server/stremio-media.js');
const { verifyProxyToken } = await import('../server/auth.js');
const { closeDb } = await import('../server/db.js');

const REAL_FETCH = globalThis.fetch.bind(globalThis);
const PUBLIC_IP = '93.184.216.34';

let realLookup;
const privateHosts = new Set();

before(() => {
  realLookup = dns.lookup;
  dns.lookup = async (hostname) => {
    const host = String(hostname).toLowerCase();
    if (privateHosts.has(host)) return [{ address: '127.0.0.1', family: 4 }];
    return [{ address: PUBLIC_IP, family: 4 }];
  };
});

after(() => {
  dns.lookup = realLookup;
  globalThis.fetch = REAL_FETCH;
  closeDb();
  fs.rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  clearStremioResolveCache();
  privateHosts.clear();
  globalThis.fetch = REAL_FETCH;
});

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function installFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const call = {
      url: String(url),
      method: init.method || 'GET',
      headers: { ...(init.headers || {}) },
      redirect: init.redirect,
      signal: init.signal,
    };
    calls.push(call);
    return handler(call, calls);
  };
  return calls;
}

function htmlResponse(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', ...headers },
  });
}

function redirectResponse(location, status = 302) {
  return new Response(null, { status, headers: { Location: location } });
}

function mediaResponse(contentType, status = 200) {
  return new Response(new Uint8Array([1, 2, 3]), {
    status,
    headers: { 'Content-Type': contentType, 'Content-Length': '3' },
  });
}

function proxyPayload(proxyUrl) {
  const m = String(proxyUrl).match(/^\/api\/proxy\?t=([^&]+)$/);
  assert.ok(m, `expected a signed /api/proxy?t=... URL, got: ${proxyUrl}`);
  const payload = verifyProxyToken(m[1]);
  assert.ok(payload, 'signed proxy token must verify');
  return payload;
}

/* ------------------------------------------------------------------ */
/* Classification                                                      */
/* ------------------------------------------------------------------ */

test('classifyStremioMedia recognizes direct media kinds and rejects non-media URLs', () => {
  assert.deepEqual(classifyStremioMedia('https://cdn.example/movie.mkv?sig=1'), {
    url: 'https://cdn.example/movie.mkv?sig=1',
    kind: 'mkv',
  });
  assert.equal(classifyStremioMedia('https://cdn.example/MASTER.M3U8#x').kind, 'hls');
  assert.equal(classifyStremioMedia('https://cdn.example/proxy/manifest?t=abc').kind, 'hls');
  assert.equal(classifyStremioMedia('https://cdn.example/movie.mp4').kind, 'mp4');
  assert.equal(classifyStremioMedia('https://cdn.example/clip.webm').kind, 'webm');
  assert.deepEqual(classifyStremioMedia('https://cdn.example/movie.mpd?sig=1'), {
    url: 'https://cdn.example/movie.mpd?sig=1',
    kind: 'dash',
  });
  assert.deepEqual(classifyStremioMedia('https://cdn.example/movie.mov'), {
    url: 'https://cdn.example/movie.mov',
    kind: 'mov',
  });
  assert.equal(classifyStremioMedia('http://127.0.0.1:8080/dev.m3u8').kind, 'hls');

  // Explicit S3 response-content-* query metadata classifies extensionless URLs.
  assert.equal(
    classifyStremioMedia(
      'https://cdn.example/v2/opaque?sig=1&response-content-disposition=attachment%3B%20filename%3D%22Film.mkv%22',
    ).kind,
    'mkv',
  );
  assert.equal(classifyStremioMedia('https://cdn.example/v2/opaque?response-content-disposition=Film.MP4').kind, 'mp4');
  assert.equal(
    classifyStremioMedia('https://cdn.example/v2/opaque?response-content-type=video%2Fwebm').kind,
    'webm',
  );
  assert.equal(
    classifyStremioMedia('https://cdn.example/v2/opaque?response-content-type=application%2Fvnd.apple.mpegurl').kind,
    'hls',
  );
  // Query metadata is explicit even when known-page resolution disables path hints.
  assert.equal(
    classifyStremioMedia('https://cdn.example/v2/opaque?response-content-disposition=Film.mkv', { pathHints: false })
      .kind,
    'mkv',
  );
  // A path extension wins over conflicting query metadata.
  assert.equal(
    classifyStremioMedia(
      'https://cdn.example/movie.mp4?response-content-disposition=attachment%3B%20filename%3D%22Film.mkv%22',
    ).kind,
    'mp4',
  );
  for (const bad of [
    'https://cdn.example/movie.avi',
    'https://cdn.example/file.avi',
    'https://cdn.example/v2/opaque?response-content-disposition=attachment%3B%20filename%3D%22Film.avi%22',
    'https://cdn.example/v2/opaque?response-content-type=text%2Fplain',
    'https://cdn.example/v2/opaque?response-content-disposition=attachment',
    'ftp://cdn.example/movie.mp4',
    'https://user:pass@cdn.example/movie.mp4',
    `https://cdn.example/${'a'.repeat(8200)}.mp4`, // over the shared 8192 cap (L38)
    '',
    null,
  ]) {
    assert.equal(classifyStremioMedia(bad), null, String(bad));
  }
});

test('classifyResolvablePage recognizes known pages and tightens host matching', () => {
  assert.deepEqual(classifyResolvablePage('https://pengu.uk/play/abc123'), {
    url: 'https://pengu.uk/play/abc123',
    resolver: 'pengu',
  });
  assert.equal(classifyResolvablePage('https://cdn.pengu.uk/play/abc').resolver, 'pengu');
  assert.equal(classifyResolvablePage('https://pixeldrain.com/api/file/GG2MJSpy').resolver, 'pixeldrain');
  assert.equal(classifyResolvablePage('https://hubcloud.mov/drive/abc').resolver, 'hubcloud');
  assert.equal(classifyResolvablePage('https://hubdrive.xyz/file/xyz').resolver, 'hubdrive');
  assert.deepEqual(classifyResolvablePage('https://fsharetv.co/api/media/abc123'), {
    url: 'https://fsharetv.co/api/media/abc123',
    resolver: 'fsharetv',
  });
  assert.equal(classifyResolvablePage('https://cdn.fsharetv.co/api/media/tok').resolver, 'fsharetv');
  assert.deepEqual(classifyResolvablePage('https://cno.to/api/s/21/movie/603'), {
    url: 'https://cno.to/api/s/21/movie/603',
    resolver: 'cno',
  });
  assert.equal(classifyResolvablePage('https://www.cno.to/api/s/9/series/123').resolver, 'cno');
  assert.deepEqual(classifyResolvablePage('https://files.example.workers.dev/d/tok123'), {
    url: 'https://files.example.workers.dev/d/tok123',
    resolver: 'workers',
  });

  for (const bad of [
    'https://pengu.uk/watch/abc',
    'https://pixeldrain.dev/file/abc',
    'https://hubcloud.mov/drive/admin',
    'https://hubcloud.mov/drive/admin/settings',
    'https://hubcloud.evil.example/drive/abc',
    'https://hubdrive.evil.example/file/abc',
    'https://hubdrive.xyz/',
    'https://fsharetv.co/api/stream/abc',
    'https://fsharetv.co/api/media/',
    'https://cno.to/api/s/21/other/603',
    'https://workers.dev/d/tok123',
    'https://example.workers.dev/dl/tok123',
    'http://pengu.uk/play/abc',
    'https://user:pass@pengu.uk/play/abc',
    '',
    null,
  ]) {
    assert.equal(classifyResolvablePage(bad), null, String(bad));
  }
});

/* ------------------------------------------------------------------ */
/* Direct signing and validation                                       */
/* ------------------------------------------------------------------ */

test('resolveStremioItem signs direct media with cross-host capability and sanitized headers', async () => {
  const calls = installFetch(() => {
    throw new Error('direct links must not fetch upstream');
  });

  const res = await resolveStremioItem({
    url: 'https://93.184.216.34/movie.mkv?sig=1',
    headers: {
      referer: 'https://ref.example/\r\nX-Evil: 1',
      Cookie: 'nope',
      Range: 'bytes=0-1',
      'Cache-Control': 'no-store',
      'User-Agent': 'Agent/1.0',
      origin: 'https://site.example',
      accept: '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-Fetch-Site': 'cross-site',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
      'Sec-Fetch-User': '?1',
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'mkv');
  const payload = proxyPayload(res.url);
  assert.equal(payload.u, 'https://93.184.216.34/movie.mkv?sig=1');
  assert.equal(payload.x, true);
  assert.deepEqual(payload.h, {
    Referer: 'https://ref.example/  X-Evil: 1',
    'User-Agent': 'Agent/1.0',
    Origin: 'https://site.example',
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Sec-Fetch-Site': 'cross-site',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-User': '?1',
  });
  assert.equal(Object.hasOwn(res, 'directUrl'), false);

  const hls = await resolveStremioItem({ url: 'https://93.184.216.34/master.m3u8', resolve: false });
  assert.equal(hls.ok, true);
  assert.equal(hls.kind, 'hls');
  const hlsFull = proxyPayload(hls.url);
  assert.equal(hlsFull.m, false);
  assert.equal(hlsFull.x, true);
  assert.deepEqual(hlsFull.h, {});
  assert.equal(hls.directUrl, 'https://93.184.216.34/master.m3u8');
  const hlsManifest = proxyPayload(hls.manifestProxyUrl);
  assert.equal(hlsManifest.u, 'https://93.184.216.34/master.m3u8');
  assert.equal(hlsManifest.m, true);
  assert.equal(hlsManifest.x, true);
  assert.deepEqual(hlsManifest.h, {});

  // Disallowed headers are dropped by sanitization, so the stream needs no proxy headers.
  const droppedHeaders = await resolveStremioItem({
    url: 'https://93.184.216.34/open.mp4',
    headers: { Cookie: 'drop-me', Referer: '\r\n' },
  });
  assert.equal(droppedHeaders.ok, true);
  assert.equal(droppedHeaders.directUrl, 'https://93.184.216.34/open.mp4');
  assert.deepEqual(proxyPayload(droppedHeaders.url).h, {});
  assert.equal(Object.hasOwn(droppedHeaders, 'manifestProxyUrl'), false);
  assert.equal(Object.hasOwn(res, 'manifestProxyUrl'), false);
  assert.equal(calls.length, 0);

  assert.deepEqual(await resolveStremioItem(null), { ok: false, error: 'Invalid stream link.' });
  assert.deepEqual(await resolveStremioItem({ url: 'javascript:alert(1)' }), {
    ok: false,
    error: 'Invalid stream link.',
  });
  assert.deepEqual(await resolveStremioItem({ url: 'https://u:p@93.184.216.34/movie.mp4' }), {
    ok: false,
    error: 'Invalid stream link.',
  });
  assert.deepEqual(await resolveStremioItem({ url: 'https://93.184.216.34/stream.avi' }), {
    ok: false,
    error: 'Unsupported stream link.',
  });
  assert.deepEqual(await resolveStremioItem({ url: 'https://pengu.uk/play/abc', resolve: false }), {
    ok: false,
    error: 'Unsupported stream link.',
  });
  assert.equal(calls.length, 0);
});

test('resolveStremioItem signs extensionless S3 query-metadata media directly without fetching', async () => {
  const calls = installFetch(() => {
    throw new Error('direct links must not fetch upstream');
  });

  const url =
    'https://93.184.216.34/v2/opaque?sig=1&response-content-disposition=attachment%3B%20filename%3D%22Film.mkv%22';
  const res = await resolveStremioItem({ url });
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'mkv');
  assert.equal(res.directUrl, url);
  assert.equal(proxyPayload(res.url).u, url);
  assert.equal(Object.hasOwn(res, 'manifestProxyUrl'), false);
  assert.equal(calls.length, 0);
});

test('resolveStremioItem rejects known bad file types but probes unknown and extensionless links', async () => {
  for (const bad of [
    'https://93.184.216.34/movie.flv',
    'https://93.184.216.34/release.zip',
    'https://93.184.216.34/movie.avi',
    'https://93.184.216.34/opaque?response-content-disposition=Film.zip',
    'https://93.184.216.34/opaque?response-content-type=application%2Fzip',
  ]) {
    assert.equal(isUnsupportedStremioUrl(bad), true, bad);
    assert.deepEqual(await resolveStremioItem({ url: bad }), { ok: false, error: 'Unsupported stream link.' });
  }
  assert.equal(isUnsupportedStremioUrl('https://93.184.216.34/video.xyz'), false);
  assert.equal(isUnsupportedStremioUrl('https://93.184.216.34/download/abc123'), false);

  const calls = installFetch((call) => {
    if (call.url === 'https://93.184.216.34/video.xyz') return mediaResponse('video/mp4');
    if (call.url === 'https://93.184.216.34/download/abc123') return redirectResponse('https://93.184.216.34/final.mkv', 302);
    if (call.url === 'https://93.184.216.34/final.mkv') return mediaResponse('application/octet-stream');
    if (call.url === 'https://93.184.216.34/login-page') return htmlResponse('<html><body>login required</body></html>');
    return mediaResponse('video/webm');
  });

  const unknown = await resolveStremioItem({ url: 'https://93.184.216.34/video.xyz' });
  assert.equal(unknown.ok, true);
  assert.equal(unknown.kind, 'mp4');
  assert.equal(proxyPayload(unknown.url).u, 'https://93.184.216.34/video.xyz');
  assert.equal(unknown.directUrl, 'https://93.184.216.34/video.xyz');

  const extensionless = await resolveStremioItem({ url: 'https://93.184.216.34/download/abc123' });
  assert.equal(extensionless.ok, true);
  assert.equal(extensionless.kind, 'mkv');
  assert.equal(proxyPayload(extensionless.url).u, 'https://93.184.216.34/final.mkv');

  assert.deepEqual(await resolveStremioItem({ url: 'https://93.184.216.34/login-page' }), {
    ok: false,
    error: 'No playable media found at that link.',
  });
  assert.deepEqual(await resolveStremioItem({ url: 'https://93.184.216.34/opaque', resolve: false }), {
    ok: false,
    error: 'Unsupported stream link.',
  });
  assert.deepEqual(
    calls.map((c) => c.url),
    [
      'https://93.184.216.34/video.xyz',
      'https://93.184.216.34/download/abc123',
      'https://93.184.216.34/final.mkv',
      'https://93.184.216.34/login-page',
    ],
  );
});

test('resolveStremioItem resolves FshareTV, Cno and workers.dev download gates', async () => {
  const pages = [
    ['https://fsharetv.co/api/media/fs-token', 'https://cdn.example/fs/film.mp4', 'mp4'],
    ['https://cno.to/api/s/21/movie/603', 'https://cdn.example/cno/film.mkv', 'mkv'],
    ['https://files.example.workers.dev/d/wk-token', 'https://cdn.example/wk/film.webm', 'webm'],
  ];
  const calls = installFetch((call) => {
    for (const [page, target] of pages) {
      if (call.url === page) return redirectResponse(target, 302);
      if (call.url === target) return mediaResponse('application/octet-stream');
    }
    throw new Error(`unexpected fetch: ${call.url}`);
  });

  for (const [page, target, kind] of pages) {
    const res = await resolveStremioItem({ url: page });
    assert.equal(res.ok, true, page);
    assert.equal(res.kind, kind, page);
    assert.equal(proxyPayload(res.url).u, target, page);
    assert.equal(res.directUrl, target, page);
  }
  assert.equal(calls.length, pages.length * 2);
});

test('resolveStremioItem prefers known-page resolution over manifest-like path hints', async () => {
  const pageUrl = 'https://pengu.uk/play/tok-manifest/manifest';
  const target = 'https://cdn.example/film.mp4';
  const calls = installFetch((call) => {
    if (call.url === pageUrl) return redirectResponse(target, 302);
    if (call.url === target) return mediaResponse('video/mp4');
    throw new Error(`unexpected fetch: ${call.url}`);
  });

  assert.equal(classifyStremioMedia('https://cdn.example/manifest', { pathHints: false }), null);
  assert.equal(classifyStremioMedia('https://cdn.example/manifest').kind, 'hls');
  assert.equal(classifyStremioMedia(pageUrl).kind, 'hls');

  const res = await resolveStremioItem({ url: pageUrl });
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'mp4');
  assert.equal(proxyPayload(res.url).u, target);
  assert.deepEqual(calls.map((c) => c.url), [pageUrl, target]);

  // Explicit media extensions on known-page hosts still resolve as direct media.
  const explicit = await resolveStremioItem({ url: 'https://hubcloud.mov/drive/master.m3u8', resolve: false });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.kind, 'hls');
});

test('resolveStremioItem treats a hub page ending /manifest as an intermediate page', async () => {
  const root = 'https://pengu.uk/play/root';
  const hub = 'https://hubcloud.mov/drive/abc/manifest';
  const direct = 'https://cdn.example/file.mp4';
  const calls = installFetch((call) => {
    if (call.url === root) return htmlResponse(`<a href="${hub}">hub</a>`);
    if (call.url === hub) return htmlResponse(`<a href="${direct}">file</a>`);
    if (call.url === direct) return mediaResponse('video/mp4');
    throw new Error(`unexpected fetch: ${call.url}`);
  });

  const res = await resolveStremioItem({ url: root });
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'mp4');
  assert.equal(proxyPayload(res.url).u, direct);
  assert.deepEqual(calls.map((c) => c.url), [root, hub, direct]);
});

test('resolveStremioItem adds manifest-only proxy URLs only for HLS/DASH and keeps headers/tokens scoped', async () => {
  const calls = installFetch(() => {
    throw new Error('direct links must not fetch upstream');
  });

  for (const [path, kind] of [
    ['movie.mp4', 'mp4'],
    ['movie.mkv', 'mkv'],
    ['movie.webm', 'webm'],
    ['movie.mov', 'mov'],
    ['master.m3u8', 'hls'],
    ['manifest.mpd', 'dash'],
  ]) {
    const res = await resolveStremioItem({ url: `https://93.184.216.34/${path}`, resolve: false });
    assert.equal(res.ok, true, path);
    assert.equal(res.kind, kind, path);
    const full = proxyPayload(res.url);
    assert.equal(full.m, false, `${path} full token must not be manifest-only`);
    assert.equal(full.u, `https://93.184.216.34/${path}`);
    assert.equal(res.directUrl, `https://93.184.216.34/${path}`);
    if (kind === 'hls' || kind === 'dash') {
      const manifest = proxyPayload(res.manifestProxyUrl);
      assert.equal(manifest.u, `https://93.184.216.34/${path}`, path);
      assert.equal(manifest.x, true, path);
      assert.equal(manifest.m, true, path);
      assert.deepEqual(manifest.h, {}, path);
    } else {
      assert.equal(Object.hasOwn(res, 'manifestProxyUrl'), false, path);
    }
  }

  for (const [path, kind] of [
    ['headers.m3u8', 'hls'],
    ['headers.mpd', 'dash'],
  ]) {
    const res = await resolveStremioItem({
      url: `https://93.184.216.34/${path}`,
      resolve: false,
      headers: { Referer: 'https://ref.example/', Cookie: 'drop-me' },
    });
    assert.equal(res.ok, true, path);
    assert.equal(res.kind, kind, path);
    const full = proxyPayload(res.url);
    assert.equal(full.m, false, path);
    assert.equal(full.x, true, path);
    assert.deepEqual(full.h, { Referer: 'https://ref.example/' }, path);
    const manifest = proxyPayload(res.manifestProxyUrl);
    assert.equal(manifest.u, `https://93.184.216.34/${path}`, path);
    assert.equal(manifest.x, true, path);
    assert.equal(manifest.m, true, path);
    assert.deepEqual(manifest.h, { Referer: 'https://ref.example/' }, path);
    assert.equal(Object.hasOwn(res, 'directUrl'), false, path);
  }
  assert.equal(calls.length, 0);
});

/* ------------------------------------------------------------------ */
/* Known pages: redirects, file APIs and HTML chains                   */
/* ------------------------------------------------------------------ */

test('resolveStremioItem follows a Pengu redirect to direct media and caches by headers', async () => {
  const target = 'https://pub.r2.cloudflarestorage.com/bucket/film.mkv?sig=1';
  const calls = installFetch((call) => {
    if (call.url === 'https://pengu.uk/play/tok1') {
      return redirectResponse(target, 302);
    }
    if (call.url === target) {
      return mediaResponse('application/octet-stream');
    }
    throw new Error(`unexpected fetch: ${call.url}`);
  });

  const item = { url: 'https://pengu.uk/play/tok1', headers: { Referer: 'https://pengu.uk/' } };
  const res = await resolveStremioItem(item);
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'mkv');
  const payload = proxyPayload(res.url);
  assert.equal(payload.u, target);
  assert.equal(payload.x, true);
  assert.equal(payload.h.Referer, 'https://pengu.uk/');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].redirect, 'manual');
  assert.equal(calls[0].headers.Referer, 'https://pengu.uk/');
  // Hop-scoping (L11): the redirect crosses registrable domains
  // (pengu.uk -> r2.cloudflarestorage.com), so Referer is dropped on hop 2.
  assert.equal(calls[1].headers.Referer, undefined);
  assert.equal(calls[1].headers['User-Agent'] !== undefined || calls[1].headers['user-agent'] !== undefined, true);

  // Same URL + headers hits the 60s resolution cache (tokens are re-signed per call).
  const cached = await resolveStremioItem(item);
  assert.equal(cached.ok, true);
  assert.equal(proxyPayload(cached.url).u, target);
  assert.equal(calls.length, 2);

  // Different provider headers are a distinct resolution key.
  const withOtherReferer = await resolveStremioItem({
    url: item.url,
    headers: { Referer: 'https://other.example/' },
  });
  assert.equal(withOtherReferer.ok, true);
  assert.equal(calls.length, 4);
  assert.equal(proxyPayload(withOtherReferer.url).h.Referer, 'https://other.example/');
});

test('resolveStremioItem resolves PixelDrain file API responses by content type', async () => {
  const calls = installFetch((call) => {
    if (call.url === 'https://pixeldrain.dev/api/file/GG2MJSpy') return mediaResponse('video/matroska');
    throw new Error(`unexpected fetch: ${call.url}`);
  });
  const res = await resolveStremioItem({ url: 'https://pixeldrain.dev/api/file/GG2MJSpy' });
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'mkv');
  assert.equal(proxyPayload(res.url).u, 'https://pixeldrain.dev/api/file/GG2MJSpy');
  assert.equal(calls.length, 1);
});

test('resolveStremioItem resolves a HubCloud HTML chain through hubcloud.php to a workers.dev file', async () => {
  const root = 'https://hubcloud.mov/drive/page-abc';
  const hub = 'https://gamerxyt.com/hubcloud.php?id=abc';
  const direct = 'https://files.jiomovies.workers.dev/dl/xyz?token=1';
  const calls = installFetch((call) => {
    if (call.url === root) {
      return htmlResponse(`<html><body><a href="${hub}">Download HubCloud</a></body></html>`);
    }
    if (call.url === hub) {
      return htmlResponse(
        `<html><script>var u = "${direct.replaceAll('&', '&amp;')}";</script><a href="${direct}">Direct</a></html>`,
      );
    }
    if (call.url === direct) return mediaResponse('video/x-matroska');
    throw new Error(`unexpected fetch: ${call.url}`);
  });

  const res = await resolveStremioItem({
    url: root,
    headers: { Referer: 'https://hubcloud.mov/', 'User-Agent': 'Agent/1.0' },
  });
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'mkv');
  const payload = proxyPayload(res.url);
  assert.equal(payload.u, direct);
  assert.equal(payload.h.Referer, 'https://hubcloud.mov/');
  assert.equal(payload.h['User-Agent'], 'Agent/1.0');
  assert.equal(Object.hasOwn(res, 'directUrl'), false);
  assert.deepEqual(
    calls.map((c) => c.url),
    [root, hub, direct],
  );
  // Probe header scoping: Referer rides only same-registrable hops; it must
  // not leak to the cross-domain hub/candidate hosts scraped from page HTML.
  assert.equal(calls[0].headers.Referer, 'https://hubcloud.mov/');
  for (const call of calls) {
    assert.equal(call.headers['User-Agent'], 'Agent/1.0');
  }
  assert.equal(calls[1].headers.Referer, undefined);
  assert.equal(calls[2].headers.Referer, undefined);
});

test('resolveStremioItem prefers direct media links on a HubCloud page over intermediates', async () => {
  const root = 'https://hubcloud.mov/drive/direct-first';
  const direct = 'https://cdn.example/files/movie.mkv';
  const calls = installFetch((call) => {
    if (call.url === root) {
      return htmlResponse(
        `<a href="https://hubcloud.mov/hubcloud.php?id=never">hub</a><a href="${direct}">direct</a>`,
      );
    }
    if (call.url === direct) return mediaResponse('video/x-matroska');
    throw new Error(`unexpected fetch: ${call.url}`);
  });
  const res = await resolveStremioItem({ url: root });
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'mkv');
  assert.equal(proxyPayload(res.url).u, direct);
  assert.equal(res.directUrl, direct);
  assert.deepEqual(
    calls.map((c) => c.url),
    [root, direct],
  );
});

test('resolveStremioItem handles HubDrive dead ends and failing direct candidates', async () => {
  const calls = installFetch((call) => {
    if (call.url === 'https://hubdrive.xyz/file/login') {
      return htmlResponse('<html><body>Please sign in</body></html>');
    }
    if (call.url === 'https://hubdrive.xyz/file/dead') {
      return htmlResponse('<a href="https://cdn.example/gone.mkv">gone</a>');
    }
    if (call.url === 'https://cdn.example/gone.mkv') {
      return new Response('missing', { status: 404, headers: { 'Content-Type': 'text/plain' } });
    }
    throw new Error(`unexpected fetch: ${call.url}`);
  });

  assert.deepEqual(await resolveStremioItem({ url: 'https://hubdrive.xyz/file/login' }), {
    ok: false,
    error: 'No playable media found at that link.',
  });
  assert.deepEqual(await resolveStremioItem({ url: 'https://hubdrive.xyz/file/dead' }), {
    ok: false,
    error: 'No playable media found at that link.',
  });
  assert.deepEqual(
    calls.map((c) => c.url),
    ['https://hubdrive.xyz/file/login', 'https://hubdrive.xyz/file/dead', 'https://cdn.example/gone.mkv'],
  );
});

/* ------------------------------------------------------------------ */
/* Bounds, SSRF guard and cancellation                                 */
/* ------------------------------------------------------------------ */

test('resolveStremioItem bounds direct candidates to four per page', async () => {
  const root = 'https://hubcloud.mov/drive/many-candidates';
  const calls = installFetch((call) => {
    if (call.url === root) {
      const links = Array.from({ length: 5 }, (_, i) => `<a href="https://cdn.example/c${i}.mp4">c${i}</a>`).join('');
      return htmlResponse(`<html>${links}</html>`);
    }
    if (call.url === 'https://cdn.example/c4.mp4') return mediaResponse('video/mp4');
    return new Response('forbidden', { status: 403, headers: { 'Content-Type': 'text/plain' } });
  });
  assert.deepEqual(await resolveStremioItem({ url: root }), {
    ok: false,
    error: 'No playable media found at that link.',
  });
  assert.equal(calls.length, 5);
  assert.ok(!calls.some((c) => c.url === 'https://cdn.example/c4.mp4'));
});

test('resolveStremioItem bounds intermediate hub hops to two per page', async () => {
  const root = 'https://hubcloud.mov/drive/many-hops';
  const calls = installFetch((call) => {
    if (call.url === root) {
      return htmlResponse(
        [
          '<a href="/hubcloud.php?id=1">1</a>',
          '<a href="/hubcloud.php?id=2">2</a>',
          '<a href="/hubcloud.php?id=3">3</a>',
        ].join(''),
      );
    }
    if (call.url === 'https://hubcloud.mov/hubcloud.php?id=3') {
      return htmlResponse('<a href="https://cdn.example/third.mp4">third</a>');
    }
    return htmlResponse('<html>nothing here</html>');
  });
  assert.deepEqual(await resolveStremioItem({ url: root }), {
    ok: false,
    error: 'No playable media found at that link.',
  });
  assert.equal(calls.length, 3);
  assert.ok(!calls.some((c) => c.url.includes('id=3')));
});

test('resolveStremioItem refuses private redirect targets without fetching them', async () => {
  privateHosts.add('private-hop-1.example');
  const calls = installFetch((call) => {
    if (call.url === 'https://pengu.uk/play/private-dns') {
      return redirectResponse('https://private-hop-1.example/secret.mp4', 302);
    }
    throw new Error(`unexpected fetch: ${call.url}`);
  });
  const viaDns = await resolveStremioItem({ url: 'https://pengu.uk/play/private-dns' });
  assert.equal(viaDns.ok, false);
  assert.match(viaDns.error, /private or loopback/i);
  assert.deepEqual(
    calls.map((c) => c.url),
    ['https://pengu.uk/play/private-dns'],
  );

  const literalCalls = installFetch((call) => {
    if (call.url === 'https://pengu.uk/play/private-literal') {
      return redirectResponse('http://127.0.0.1/secret.mp4', 302);
    }
    throw new Error(`unexpected fetch: ${call.url}`);
  });
  const viaLiteral = await resolveStremioItem({ url: 'https://pengu.uk/play/private-literal' });
  assert.equal(viaLiteral.ok, false);
  assert.match(viaLiteral.error, /private or loopback/i);
  assert.deepEqual(
    literalCalls.map((c) => c.url),
    ['https://pengu.uk/play/private-literal'],
  );
});

test('resolveStremioItem stops after bounded redirect hops', async () => {
  const calls = installFetch((call) => {
    if (call.url === 'https://pengu.uk/play/loop') return redirectResponse('https://pengu.uk/play/loop-2', 302);
    if (call.url === 'https://pengu.uk/play/loop-2') return redirectResponse('https://pengu.uk/play/loop', 302);
    throw new Error(`unexpected fetch: ${call.url}`);
  });
  const res = await resolveStremioItem({ url: 'https://pengu.uk/play/loop' });
  assert.equal(res.ok, false);
  assert.match(res.error, /Too many upstream redirects/i);
  assert.equal(calls.length, 6);
});

test('resolveStremioItem reports cancellation for pre-aborted and in-flight requests', async () => {
  const pre = installFetch((call) => {
    throw new Error(`unexpected fetch: ${call.url}`);
  });
  const preController = new AbortController();
  preController.abort();
  assert.deepEqual(await resolveStremioItem({ url: 'https://pengu.uk/play/cancel-pre' }, { signal: preController.signal }), {
    ok: false,
    error: 'Cancelled.',
  });
  assert.equal(pre.length, 0);

  const liveController = new AbortController();
  const liveCalls = [];
  globalThis.fetch = (url, init = {}) => {
    liveCalls.push({ url: String(url) });
    return new Promise((_resolve, reject) => {
      const onAbort = () => reject(init.signal?.reason || new Error('client aborted'));
      if (init.signal?.aborted) onAbort();
      else init.signal?.addEventListener('abort', onAbort, { once: true });
      queueMicrotask(() => liveController.abort());
    });
  };
  const started = Date.now();
  const res = await resolveStremioItem(
    { url: 'https://pengu.uk/play/cancel-live' },
    { signal: liveController.signal },
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'Cancelled.');
  assert.equal(liveCalls.length, 1);
  assert.ok(Date.now() - started < 500, 'abort rejects promptly');
});

/* ------------------------------------------------------------------ */
/* Batch resolution                                                    */
/* ------------------------------------------------------------------ */

test('resolveStremioItems keeps item order and isolates per-item failures', async () => {
  const redirectTarget = 'https://batch-cdn.example/film.mkv';
  const calls = installFetch((call) => {
    if (call.url === 'https://pengu.uk/play/batch-ok') return redirectResponse(redirectTarget, 302);
    if (call.url === redirectTarget) return mediaResponse('application/x-matroska');
    if (call.url === 'https://hubdrive.xyz/file/batch-empty') {
      return htmlResponse('<html><body>login required</body></html>');
    }
    throw new Error(`unexpected fetch: ${call.url}`);
  });

  const results = await resolveStremioItems([
    { url: 'https://93.184.216.34/direct.mkv' },
    { url: 'https://93.184.216.34/direct.m3u8' },
    null,
    { url: 'https://pengu.uk/play/batch-ok' },
    { url: 'https://hubdrive.xyz/file/batch-empty' },
    { url: 'https://93.184.216.34/stream.avi' },
  ]);
  assert.equal(results.length, 6);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].kind, 'mkv');
  assert.equal(proxyPayload(results[0].url).u, 'https://93.184.216.34/direct.mkv');
  assert.equal(results[0].directUrl, 'https://93.184.216.34/direct.mkv');
  assert.equal(results[1].ok, true);
  assert.equal(results[1].kind, 'hls');
  assert.equal(results[1].directUrl, 'https://93.184.216.34/direct.m3u8');
  assert.deepEqual(results[2], { ok: false, error: 'Invalid stream link.' });
  assert.equal(results[3].ok, true);
  assert.equal(results[3].kind, 'mkv');
  assert.equal(proxyPayload(results[3].url).u, redirectTarget);
  assert.equal(results[3].directUrl, redirectTarget);
  assert.deepEqual(results[4], { ok: false, error: 'No playable media found at that link.' });
  assert.deepEqual(results[5], { ok: false, error: 'Unsupported stream link.' });

  assert.deepEqual(
    calls.map((c) => c.url).sort(),
    ['https://hubdrive.xyz/file/batch-empty', 'https://pengu.uk/play/batch-ok', redirectTarget].sort(),
  );
  assert.deepEqual(await resolveStremioItems('not-an-array'), []);
  assert.equal(STREMIO_PROXY_MAX_ITEMS, 20);
});

test('resolveStremioItems caps concurrent resolutions', async () => {
  let active = 0;
  let maxActive = 0;
  installFetch(async (call) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 15));
    active -= 1;
    if (call.url.startsWith('https://pengu.uk/play/conc-')) return mediaResponse('video/mp4');
    throw new Error(`unexpected fetch: ${call.url}`);
  });

  const items = Array.from({ length: 7 }, (_, i) => ({ url: `https://pengu.uk/play/conc-${i}` }));
  const results = await resolveStremioItems(items);
  assert.equal(results.length, 7);
  for (const result of results) {
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'mp4');
  }
  assert.equal(maxActive, STREMIO_RESOLVE_CONCURRENCY);
  assert.equal(STREMIO_RESOLVE_CONCURRENCY, 4);
});

test('resolveStremioItem signs sanitized subtitles as subtitle-only tokens and drops junk', async () => {
  installFetch(() => {
    throw new Error('direct links must not fetch upstream');
  });
  const res = await resolveStremioItem({
    url: 'https://93.184.216.34/movie.mp4',
    subtitles: [
      { url: 'https://subs.example/en.vtt', lang: 'en', label: 'English' },
      { url: 'https://subs.example/fr.srt', lang: 'fr' },
      { url: 'https://subs.example/list.m3u8', lang: 'es' },
      { url: 'javascript:alert(1)', lang: 'de' },
      { url: 'https://subs.example/en.vtt', lang: 'en' },
      { url: 'https://subs.example/movie.mp4', lang: 'it' },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.subtitles.length, 3);
  const en = proxyPayload(res.subtitles[0].url);
  assert.equal(en.s, true);
  assert.equal(en.m, false);
  assert.equal(en.x, true);
  assert.equal(en.u, 'https://subs.example/en.vtt');
  assert.equal(res.subtitles[0].lang, 'en');
  assert.equal(res.subtitles[0].label, 'English');
  assert.equal(res.subtitles[0].format, 'vtt');
  assert.equal(res.subtitles[1].format, 'srt');
  assert.equal(res.subtitles[2].format, 'hls');
});
