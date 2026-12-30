import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import http from 'node:http';

// Config is resolved on first import, so point it at a scratch dir before loading server modules.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'reelraid-proxy-test-'));
process.env.DATA_DIR = scratch;
process.env.SECRET = 'unit-test-secret';
process.env.ADMIN_TOKEN = 'unit-test-admin';
process.env.TMDB_API_KEY = '';
process.env.TMDB_READ_TOKEN = '';
process.env.PROXY_ALLOW_HOSTS = '';

const { HlsError, isBlockedAddress, assertPublicUrl, resolveProbeAddresses, rewriteManifest, rewriteDash, resolvePathProxyTarget, proxyHandler, proxyCacheStats, clearProxyCache, fetchWithDispatcher, pinnedDispatcherFor, closePinnedAgents } = await import('../server/proxy.js');
const { signProxyToken, verifyProxyToken } = await import('../server/auth.js');
const { config } = await import('../server/config.js');
const { closeDb } = await import('../server/db.js');

const realFetch = globalThis.fetch.bind(globalThis);
const PUBLIC_IP = '93.184.216.34';

let server;
let baseUrl;

before(async () => {
  const app = express();
  app.get('/api/proxy', proxyHandler);
  app.head('/api/proxy', proxyHandler);
  app.get('/api/proxy/p/:token/*splat', proxyHandler);
  app.head('/api/proxy/p/:token/*splat', proxyHandler);
  app.get('/api/proxy/p/:token', proxyHandler);
  app.head('/api/proxy/p/:token', proxyHandler);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  globalThis.fetch = realFetch;
  await new Promise((resolve) => server.close(resolve));
  closeDb();
  fs.rmSync(scratch, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function stubUpstream(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), method: init.method || 'GET', headers: init.headers || {}, redirect: init.redirect };
    calls.push(call);
    return handler(call);
  };
  return calls;
}

async function requestProxy(token, { method = 'GET', headers = {}, extraQuery = '' } = {}) {
  const query = token === undefined ? '' : `?t=${encodeURIComponent(token)}${extraQuery}`;
  const res = await realFetch(`${baseUrl}/api/proxy${query}`, { method, headers });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try {
    json = JSON.parse(buf.toString('utf8'));
  } catch {
    /* binary or text */
  }
  return { status: res.status, headers: res.headers, buf, text: buf.toString('utf8'), json };
}

function tokenUrl(line) {
  const m = String(line).match(/\/api\/proxy\?t=([^"\s]+)/);
  assert.ok(m, `expected a proxied URL in: ${line}`);
  return decodeURIComponent(m[1]);
}

function bytes(...values) {
  return Uint8Array.from(values);
}

/* ------------------------------------------------------------------ */
/* SSRF address guard                                                  */
/* ------------------------------------------------------------------ */

test('isBlockedAddress blocks loopback, private, link-local, mapped and malformed addresses', () => {
  const blocked = [
    '0.0.0.0',
    '10.0.0.1',
    '10.255.255.255',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '127.8.8.8',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.8',
    '192.0.2.10',
    '192.168.1.10',
    '198.18.0.5',
    '198.51.100.7',
    '203.0.113.9',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '2001:db8::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.5',
    '::ffff:7f00:1',
    '64:ff9b::7f00:1',
    '100::1',
    'not-an-ip',
    '',
  ];
  for (const ip of blocked) assert.equal(isBlockedAddress(ip), true, `${ip} should be blocked`);
});

test('isBlockedAddress allows public IPv4/IPv6 addresses', () => {
  const allowed = [
    '8.8.8.8',
    '1.1.1.1',
    PUBLIC_IP,
    '172.15.0.1',
    '172.32.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '192.167.255.255',
    '192.169.0.1',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    '::ffff:8.8.8.8',
    '::ffff:93.184.216.34',
  ];
  for (const ip of allowed) assert.equal(isBlockedAddress(ip), false, `${ip} should be allowed`);
});

test('assertPublicUrl rejects bad schemes, credentials, private IPs and local names', async () => {
  const rejected = [
    ['file:///etc/passwd', 400],
    ['ftp://93.184.216.34/a.mp4', 400],
    ['gopher://93.184.216.34/x', 400],
    ['not a url', 400],
    ['http://user:pass@93.184.216.34/a.mp4', 400],
    ['http://127.0.0.1/a.mp4', 403],
    ['http://[::1]/a.mp4', 403],
    ['http://169.254.169.254/latest/meta-data/', 403],
    ['http://10.0.0.1/a.mp4', 403],
    ['http://localhost/a.mp4', 403],
    ['http://api.localhost/a.mp4', 403],
    ['http://printer.local/a.mp4', 403],
    ['http://metadata.google.internal/a.mp4', 403],
  ];
  for (const [url, status] of rejected) {
    await assert.rejects(
      () => assertPublicUrl(url),
      (err) => err.status === status,
      `${url} should reject with ${status}`,
    );
  }
  const ok = await assertPublicUrl(`https://${PUBLIC_IP}/video.mp4`);
  assert.equal(ok.hostname, PUBLIC_IP);
});

test('resolveProbeAddresses blocks private hosts without the test carve-out', async () => {
  for (const host of ['127.0.0.1', 'localhost', '::1', '10.0.0.1', 'printer.local', 'metadata.google.internal', '']) {
    await assert.rejects(
      () => resolveProbeAddresses(host),
      (err) => err.status === 403,
      `${host} should be blocked`,
    );
  }
  assert.deepEqual(await resolveProbeAddresses(PUBLIC_IP), [PUBLIC_IP]);
  assert.deepEqual(await resolveProbeAddresses(`[${PUBLIC_IP}]`), [PUBLIC_IP]);
});

/* ------------------------------------------------------------------ */
/* Proxy tokens                                                        */
/* ------------------------------------------------------------------ */

test('signed proxy tokens round-trip, sanitize headers and reject tampering or expiry', () => {
  const token = signProxyToken(
    `https://${PUBLIC_IP}/movie.mp4`,
    { Referer: 'https://ref.example.com/\r\nX-Injected: 1', 'X-Not-Allowed': 'nope', 'User-Agent': 'TestAgent/1.0' },
    60_000,
  );
  const payload = verifyProxyToken(token);
  assert.ok(payload);
  assert.equal(payload.u, `https://${PUBLIC_IP}/movie.mp4`);
  assert.deepEqual(payload.h, { Referer: 'https://ref.example.com/  X-Injected: 1', 'User-Agent': 'TestAgent/1.0' });

  // Flipping any character in the payload or the signature invalidates the token.
  const [body, sig] = token.split('.');
  const flippedBody = `${body.slice(0, -1)}${body.endsWith('A') ? 'B' : 'A'}.${sig}`;
  assert.equal(verifyProxyToken(flippedBody), null);
  const flippedSig = `${body}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
  assert.equal(verifyProxyToken(flippedSig), null);
  assert.equal(verifyProxyToken('no-dot'), null);
  assert.equal(verifyProxyToken('a.b.c'), null);
  assert.equal(verifyProxyToken(''), null);
  assert.equal(verifyProxyToken('x'.repeat(9000)), null);
  // Verification work is capped at 24576 chars; tokens longer than that are rejected.
  assert.equal(verifyProxyToken('x'.repeat(24577)), null);
  const longHeaders = { Referer: `https://ref.example/${'\u0000\u0007\u001f'.repeat(100)}` };
  const longUrl = `https://${PUBLIC_IP}/${'a'.repeat(8192 - 32)}`;
  const longToken = signProxyToken(longUrl, longHeaders, 60_000);
  assert.ok(longToken.length > 9000 && longToken.length <= 24576, `long token length ${longToken.length}`);
  const longPayload = verifyProxyToken(longToken);
  assert.ok(longPayload);
  assert.equal(longPayload.h.Referer, 'https://ref.example/');
  assert.equal(verifyProxyToken(`${'a'.repeat(24570)}.sig`), null);

  // C0 control characters are stripped from every sanitized header value, not just CR/LF.
  const controls = verifyProxyToken(
    signProxyToken(`https://${PUBLIC_IP}/movie.mp4`, { Referer: 'https://ref.example/\u0000\u0001\u001f\u007fok' }),
  );
  assert.equal(controls.h.Referer, 'https://ref.example/    ok');

  // A token signed with a different secret is rejected.
  const forgedBody = Buffer.from(
    JSON.stringify({ u: `https://${PUBLIC_IP}/movie.mp4`, h: {}, exp: Date.now() + 60_000 }),
  ).toString('base64url');
  assert.equal(verifyProxyToken(`${forgedBody}.${sig}`), null);

  const expired = signProxyToken(`https://${PUBLIC_IP}/movie.mp4`, {}, -1000);
  assert.equal(verifyProxyToken(expired), null);

  // Only tokens explicitly marked crossHost may rewrite off-site nested manifest URIs.
  assert.equal(payload.x, false);
  assert.equal(payload.m, false);
  const cross = verifyProxyToken(signProxyToken(`https://${PUBLIC_IP}/master.m3u8`, {}, 60_000, { crossHost: true }));
  assert.equal(cross.x, true);
  assert.equal(cross.m, false);
  assert.equal(cross.u, `https://${PUBLIC_IP}/master.m3u8`);

  const manifestOnly = verifyProxyToken(
    signProxyToken(`https://${PUBLIC_IP}/master.m3u8`, {}, 60_000, { manifestOnly: true }),
  );
  assert.equal(manifestOnly.m, true);
  assert.equal(manifestOnly.x, false);
  assert.equal(manifestOnly.u, `https://${PUBLIC_IP}/master.m3u8`);
  const manifestCross = verifyProxyToken(
    signProxyToken(`https://${PUBLIC_IP}/master.m3u8`, {}, 60_000, { crossHost: true, manifestOnly: true }),
  );
  assert.equal(manifestCross.m, true);
  assert.equal(manifestCross.x, true);
});

/* ------------------------------------------------------------------ */
/* HLS manifest rewriting                                              */
/* ------------------------------------------------------------------ */

test('rewriteManifest signs same-site URIs, leaves cross-site/data untouched, rejects private refs', () => {
  const base = 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8';
  const manifest = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",URI="audio/en.m3u8"',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/key.bin",IV=0x1234',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:4.0,',
    'video/1080/seg-00001.ts',
    '#EXTINF:4.0,',
    'https://cdn.demo.unified-streaming.com/video/1080/seg-00002.ts',
    '#EXTINF:4.0,',
    'https://evil.example.net/seg.ts',
    '#EXTINF:4.0,',
    'data:text/plain;base64,AAAA',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const out = rewriteManifest(manifest, base, { Referer: 'https://ref.example.com/' });
  const lines = out.split('\n');
  assert.equal(lines[0], '#EXTM3U');
  assert.match(lines[2], /^#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",URI="\/api\/proxy\?t=[^"]+"$/);

  const media = verifyProxyToken(tokenUrl(lines[2]));
  assert.equal(media.u, 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/audio/en.m3u8');
  assert.equal(media.h.Referer, 'https://ref.example.com/');

  // Cross-site key URI stays raw; allowlisting the host makes it get signed.
  assert.ok(lines[3].includes('URI="https://keys.example.com/key.bin"'));
  config.proxyAllowHosts.push('keys.example.com');
  try {
    const allow = rewriteManifest(manifest, base);
    assert.ok(!allow.includes('URI="https://keys.example.com/key.bin"'));
    const allowLine = allow.split('\n')[3];
    assert.equal(verifyProxyToken(tokenUrl(allowLine)).u, 'https://keys.example.com/key.bin');
  } finally {
    config.proxyAllowHosts.pop();
  }

  const map = verifyProxyToken(tokenUrl(lines[4]));
  assert.equal(map.u, 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/init.mp4');

  assert.ok(lines[6].startsWith('/api/proxy?t='));
  assert.equal(
    verifyProxyToken(tokenUrl(lines[6])).u,
    'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/video/1080/seg-00001.ts',
  );
  assert.ok(lines[8].startsWith('/api/proxy?t='));
  assert.equal(verifyProxyToken(tokenUrl(lines[8])).u, 'https://cdn.demo.unified-streaming.com/video/1080/seg-00002.ts');
  assert.equal(lines[10], 'https://evil.example.net/seg.ts');
  assert.equal(lines[12], 'data:text/plain;base64,AAAA');
  // Literal-private refs fail closed (never left for the browser to fetch).
  assert.throws(
    () => rewriteManifest('#EXTM3U\n#EXTINF:4.0,\nhttp://127.0.0.1/secret.ts\n#EXT-X-ENDLIST', base, {}),
    (err) => err instanceof HlsError && err.code === 'hls_unsupported',
  );
  assert.equal(lines.at(-1), '#EXT-X-ENDLIST');

  // Every rewritten URL carries a valid token, and none of them targets a rejected host.
  const signedTargets = [];
  for (const line of lines) {
    const m = line.match(/\/api\/proxy\?t=([^"\s]+)/);
    if (!m) continue;
    const payload = verifyProxyToken(m[1]);
    assert.ok(payload, 'every rewritten URL carries a valid token');
    signedTargets.push(payload.u);
  }
  assert.deepEqual(signedTargets.sort(), [
    'https://cdn.demo.unified-streaming.com/video/1080/seg-00002.ts',
    'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/audio/en.m3u8',
    'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/init.mp4',
    'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/video/1080/seg-00001.ts',
  ]);
});

test('rewriteManifest does not sign across same-suffix tenants (H4)', () => {
  const manifest = ['#EXTM3U', '#EXTINF:4.0,', 'SEG', '#EXT-X-ENDLIST'].join('\n');
  const cases = [
    ['https://example.co.uk/master.m3u8', 'https://evil.co.uk/seg.ts', false],
    ['https://foo.github.io/master.m3u8', 'https://bar.github.io/seg.ts', false],
    ['https://foo.workers.dev/master.m3u8', 'https://bar.workers.dev/seg.ts', false],
    ['https://cdn.example.co.uk/master.m3u8', 'https://evil.co.uk/seg.ts', false],
    ['https://example.co.uk/master.m3u8', 'https://cdn.example.co.uk/seg.ts', true],
    ['https://foo.github.io/master.m3u8', 'https://cdn.foo.github.io/seg.ts', true],
    ['https://cdn.example.com/master.m3u8', 'https://other.example.com/seg.ts', true],
    ['https://example.com/master.m3u8', 'https://evil.net/seg.ts', false],
  ];
  for (const [base, seg, signed] of cases) {
    const out = rewriteManifest(manifest.replace('SEG', seg), base, {});
    assert.equal(out.includes('/api/proxy?t='), signed, `${base} -> ${seg}`);
  }
});

test('rewriteManifest crossHost signs public off-site URIs, propagates the flag and keeps guards', () => {
  const base = 'https://demo.unified-streaming.com/stream/master.m3u8';
  const manifest = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/key.bin"',
    '#EXTINF:4.0,',
    'https://cdn.other.example/video/seg-1.ts',
    '#EXTINF:4.0,',
    'data:text/plain;base64,AAAA',
    '#EXT-X-ENDLIST',
  ].join('\n');

  // Default tokens never rewrite off-site public URIs.
  const strict = rewriteManifest(manifest, base).split('\n');
  assert.equal(strict[1], '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/key.bin"');
  assert.equal(strict[3], 'https://cdn.other.example/video/seg-1.ts');

  const out = rewriteManifest(manifest, base, { Referer: 'https://ref.example/' }, { crossHost: true }).split('\n');
  const key = verifyProxyToken(tokenUrl(out[1]));
  assert.equal(key.u, 'https://keys.example.com/key.bin');
  assert.equal(key.x, true);
  // Cross-domain nested fetches must not leak host-scoped provider headers (L11).
  assert.equal(key.h.Referer, undefined);
  const seg = verifyProxyToken(tokenUrl(out[3]));
  assert.equal(seg.u, 'https://cdn.other.example/video/seg-1.ts');
  assert.equal(seg.x, true);

  // Data URIs remain untouched; private refs fail closed even with the capability.
  assert.equal(out[5], 'data:text/plain;base64,AAAA');
  assert.throws(
    () => rewriteManifest('#EXTM3U\n#EXTINF:4.0,\nhttp://127.0.0.1/secret.ts\n#EXT-X-ENDLIST', base, {}, { crossHost: true }),
    (err) => err instanceof HlsError && err.code === 'hls_unsupported',
  );
  assert.equal(out.at(-1), '#EXT-X-ENDLIST');
});

test('rewriteManifest manifest-only mode resolves refs to direct URLs and rejects unsafe refs', () => {
  const base = 'https://demo.unified-streaming.com/stream/master.m3u8';
  const manifest = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",URI="audio/en.m3u8?token=1"',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/key.bin"',
    '#EXT-X-MAP:URI="//cdn.example.com/init.mp4"',
    '#EXTINF:4.0,',
    'video/1080/seg-00001.ts?x=1&y=2',
    '#EXTINF:4.0,',
    'data:text/plain;base64,AAAA',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const out = rewriteManifest(manifest, base, { Referer: 'https://ref.example/' }, { manifestOnly: true });
  const lines = out.split('\n');
  assert.ok(!out.includes('/api/proxy'), 'manifest-only output never routes through the proxy');
  assert.equal(
    lines[1],
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",URI="https://demo.unified-streaming.com/stream/audio/en.m3u8?token=1"',
  );
  assert.equal(lines[2], '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/key.bin"');
  assert.equal(lines[3], '#EXT-X-MAP:URI="https://cdn.example.com/init.mp4"');
  assert.equal(lines[5], 'https://demo.unified-streaming.com/stream/video/1080/seg-00001.ts?x=1&y=2');
  assert.equal(lines[7], 'data:text/plain;base64,AAAA');
  assert.equal(lines.at(-1), '#EXT-X-ENDLIST');

  for (const bad of [
    'http://127.0.0.1/secret.ts',
    'https://u:p@cdn.example/key.bin',
    'ftp://cdn.example/seg.ts',
    'javascript:alert(1)',
  ]) {
    const badManifest = ['#EXTM3U', '#EXTINF:4.0,', bad, '#EXT-X-ENDLIST'].join('\n');
    assert.throws(
      () => rewriteManifest(badManifest, base, {}, { manifestOnly: true }),
      (err) => err instanceof HlsError && err.code === 'hls_unsupported',
      bad,
    );
  }
  // Unsafe URI attributes fail the manifest too.
  const badKey = ['#EXTM3U', '#EXT-X-KEY:METHOD=AES-128,URI="http://127.0.0.1/key.bin"', '#EXT-X-ENDLIST'].join('\n');
  assert.throws(
    () => rewriteManifest(badKey, base, {}, { manifestOnly: true }),
    (err) => err instanceof HlsError && err.code === 'hls_unsupported',
  );
});

/* ------------------------------------------------------------------ */
/* Proxy handler: token and SSRF failures                             */
/* ------------------------------------------------------------------ */

test('proxy rejects missing, forged, expired tokens before touching the network', async () => {
  const calls = stubUpstream(() => {
    throw new Error('upstream must not be called');
  });
  try {
    const none = await requestProxy(undefined);
    assert.equal(none.status, 403);
    assert.equal(none.json.error.code, 'bad_token');

    const garbage = await requestProxy('not-a-real-token');
    assert.equal(garbage.status, 403);
    assert.equal(garbage.json.error.code, 'bad_token');

    const expired = await requestProxy(signProxyToken(`http://${PUBLIC_IP}/a.mp4`, {}, -5000));
    assert.equal(expired.status, 403);

    assert.equal(calls.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('manifest-only tokens are rejected by the DASH path proxy before any fetch', async () => {
  const calls = stubUpstream(() => {
    throw new Error('upstream must not be called');
  });
  try {
    const token = signProxyToken(`http://${PUBLIC_IP}/dash/manifest.mpd`, {}, 60_000, { manifestOnly: true });
    const payload = verifyProxyToken(token);
    assert.equal(payload.m, true);
    assert.equal(resolvePathProxyTarget(payload, '/dash/seg-1.m4s'), null);
    const res = await realFetch(`${baseUrl}/api/proxy/p/${token}/dash/seg-1.m4s`);
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.error.code, 'bad_token');
    assert.equal(calls.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('proxy refuses private, loopback, metadata and non-http upstream URLs even with a valid token', async () => {
  const calls = stubUpstream(() => {
    throw new Error('upstream must not be called');
  });
  try {
    const cases = [
      [`http://127.0.0.1:${server.address().port}/api/health`, 403, 'Refusing to fetch a private or loopback address.'],
      ['http://[::1]/a.mp4', 403, 'Refusing to fetch a private or loopback address.'],
      ['http://[::ffff:127.0.0.1]/a.mp4', 403, 'Refusing to fetch a private or loopback address.'],
      ['http://169.254.169.254/latest/meta-data/', 403, 'Refusing to fetch a private or loopback address.'],
      ['http://10.1.2.3/a.mp4', 403, 'Refusing to fetch a private or loopback address.'],
      ['http://192.168.1.1/a.mp4', 403, 'Refusing to fetch a private or loopback address.'],
      ['http://localhost/a.mp4', 403, 'Host is not allowed.'],
      ['http://box.local/a.mp4', 403, 'Host is not allowed.'],
      ['file:///etc/passwd', 400, 'Only http(s) URLs can be proxied.'],
      ['http://user:pass@93.184.216.34/a.mp4', 400, 'Credentials in upstream URLs are not allowed.'],
      ['not a url', 400, 'Invalid upstream URL.'],
    ];
    for (const [url, status, message] of cases) {
      const res = await requestProxy(signProxyToken(url));
      assert.equal(res.status, status, `${url} status`);
      assert.equal(res.json.error.code, 'proxy_error');
      assert.equal(res.json.error.message, message, `${url} message`);
    }
    assert.equal(calls.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ------------------------------------------------------------------ */
/* Proxy handler: progressive video + ranges                           */
/* ------------------------------------------------------------------ */

test('proxy streams progressive video, passes Range/HEAD through, and forwards allowed provider headers', async () => {
  const body = bytes(10, 20, 30, 40, 50, 60, 70, 80, 90, 100);
  const calls = stubUpstream(({ method }) => {
    const headers = {
      'Content-Type': 'video/mp4; codecs=avc1',
      'Content-Length': '10',
      'Content-Range': 'bytes 0-9/100',
    };
    return new Response(method === 'HEAD' ? null : body, { status: 206, headers });
  });
  try {
    const token = signProxyToken(`http://${PUBLIC_IP}/video.mp4`, { Referer: 'https://ref.example.com/', Origin: 'https://site.example.com' });

    const ranged = await requestProxy(token, { headers: { Range: 'bytes=0-9' } });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get('content-type'), 'video/mp4');
    assert.equal(ranged.headers.get('content-length'), '10');
    assert.equal(ranged.headers.get('content-range'), 'bytes 0-9/100');
    assert.equal(ranged.headers.get('accept-ranges'), 'bytes');
    assert.equal(ranged.headers.get('cache-control'), 'private, max-age=3600'); // token-gated bodies must not be publicly cached
    assert.equal(ranged.headers.get('access-control-allow-origin'), null); // no cross-origin read of token-gated media (L12)
    assert.deepEqual([...ranged.buf], [...body]);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].redirect, 'manual');
    assert.equal(calls[0].headers.Range, 'bytes=0-9');
    assert.equal(calls[0].headers.Referer, 'https://ref.example.com/');
    assert.equal(calls[0].headers.Origin, 'https://site.example.com');

    const head = await requestProxy(token, { method: 'HEAD' });
    assert.equal(head.status, 206);
    assert.equal(head.buf.length, 0);
    assert.equal(head.headers.get('content-range'), 'bytes 0-9/100');
    assert.equal(calls[1].method, 'HEAD');
    assert.equal(calls[1].headers.Range, undefined);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('proxy infers video/mp4 from the path when upstream sends octet-stream and relays 200 bodies', async () => {
  const calls = stubUpstream(
    () =>
      new Response(bytes(1, 2, 3, 4), {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '4' },
      }),
  );
  try {
    const res = await requestProxy(signProxyToken(`http://${PUBLIC_IP}/movie.mp4`));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    assert.deepEqual([...res.buf], [1, 2, 3, 4]);
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('proxy aborts a stalled upstream body after the stream idle timeout', async () => {
  const originalTimeout = config.proxyStreamIdleTimeoutMs;
  config.proxyStreamIdleTimeoutMs = 150;
  let aborted = false;
  globalThis.fetch = async (_url, init = {}) => {
    init.signal?.addEventListener(
      'abort',
      () => {
        aborted = true;
      },
      { once: true },
    );
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes(1, 2, 3));
        // Never close: simulate an upstream that stalls mid-video.
      },
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'video/mp4' } });
  };
  try {
    const token = signProxyToken(`http://${PUBLIC_IP}/stalled.mp4`);
    await assert.rejects(
      Promise.race([
        requestProxy(token),
        new Promise((_, reject) => setTimeout(() => reject(new Error('idle watchdog did not fire')), 3000)),
      ]),
    );
    assert.equal(aborted, true, 'upstream fetch should be aborted on idle timeout');
  } finally {
    config.proxyStreamIdleTimeoutMs = originalTimeout;
    globalThis.fetch = realFetch;
    clearProxyCache();
  }
});

test('proxy dl=1 answers with an attachment disposition and filename, without touching the segment cache', async () => {
  const calls = stubUpstream(({ url }) => {
    if (url.endsWith('/Holiday%20Clip.mp4')) {
      return new Response(bytes(1, 2, 3, 4), {
        status: 200,
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': '4' },
      });
    }
    return new Response(bytes(5, 6, 7), {
      status: 200,
      headers: { 'Content-Type': 'video/mp4', 'Content-Length': '3' },
    });
  });
  try {
    const named = signProxyToken(`http://${PUBLIC_IP}/Holiday%20Clip.mp4`);
    const inline = await requestProxy(named);
    assert.equal(inline.status, 200);
    assert.equal(inline.headers.get('content-disposition'), null);

    const download = await requestProxy(named, { extraQuery: '&dl=1' });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'video/mp4');
    assert.equal(
      download.headers.get('content-disposition'),
      `attachment; filename="Holiday Clip.mp4"; filename*=UTF-8''Holiday%20Clip.mp4`,
    );
    assert.deepEqual([...download.buf], [1, 2, 3, 4]);
    assert.equal(calls.length, 2); // download bypasses the cached inline body

    const namedByViewer = await requestProxy(named, {
      extraQuery: `&dl=1&fn=${encodeURIComponent('Movie (2024).mp4')}`,
    });
    assert.equal(
      namedByViewer.headers.get('content-disposition'),
      `attachment; filename="Movie (2024).mp4"; filename*=UTF-8''Movie%20%282024%29.mp4`,
    );
    const wrongExt = await requestProxy(named, { extraQuery: `&dl=1&fn=${encodeURIComponent('page.html')}` });
    assert.equal(
      wrongExt.headers.get('content-disposition'),
      `attachment; filename="page.mp4"; filename*=UTF-8''page.mp4`,
      'requested names keep the relayed media extension',
    );

    const unnamed = signProxyToken(`http://${PUBLIC_IP}/download?id=42`);
    const fallback = await requestProxy(unnamed, { extraQuery: '&dl=1' });
    assert.equal(fallback.status, 200);
    assert.equal(fallback.headers.get('content-disposition'), `attachment; filename="download.mp4"; filename*=UTF-8''download.mp4`);
    assert.deepEqual([...fallback.buf], [5, 6, 7]);

    const quoted = signProxyToken(`http://${PUBLIC_IP}/evil%22%0D%0AX-Injected:%201.txt.mp4`);
    const sanitized = await requestProxy(quoted, { extraQuery: '&dl=1' });
    assert.equal(sanitized.status, 200);
    const disposition = sanitized.headers.get('content-disposition') || '';
    assert.equal(
      disposition,
      `attachment; filename="evil_X-Injected_ 1.txt.mp4"; filename*=UTF-8''evil_X-Injected_%201.txt.mp4`,
    );
    assert.ok(!/[\r\n]/.test(disposition), 'filename must not inject headers');
    assert.ok(!disposition.includes('evil"'), 'quotes and separators are replaced');

    const injectedFn = await requestProxy(named, {
      extraQuery: `&dl=1&fn=${encodeURIComponent('evil"\r\nX-Injected: yes.html')}`,
    });
    const fnDisposition = injectedFn.headers.get('content-disposition') || '';
    assert.equal(
      fnDisposition,
      `attachment; filename="evil_X-Injected_ yes.mp4"; filename*=UTF-8''evil_X-Injected_%20yes.mp4`,
    );
    assert.ok(!/[\r\n]/.test(fnDisposition));
  } finally {
    globalThis.fetch = realFetch;
    clearProxyCache();
  }
});

test('proxy types MKV streams from octet-stream paths and relays upstream matroska content types', async () => {
  const calls = stubUpstream(({ url }) => {
    if (url.endsWith('/movie.mkv')) {
      return new Response(bytes(1, 2, 3), {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '3' },
      });
    }
    return new Response(bytes(4, 5, 6), {
      status: 200,
      headers: { 'Content-Type': 'video/x-matroska; codecs="avc1"', 'Content-Length': '3' },
    });
  });
  try {
    const inferred = await requestProxy(signProxyToken(`http://${PUBLIC_IP}/movie.mkv`));
    assert.equal(inferred.status, 200);
    assert.equal(inferred.headers.get('content-type'), 'video/x-matroska');
    assert.deepEqual([...inferred.buf], [1, 2, 3]);

    const relayed = await requestProxy(signProxyToken(`http://${PUBLIC_IP}/download?id=42`));
    assert.equal(relayed.status, 200);
    assert.equal(relayed.headers.get('content-type'), 'video/x-matroska');
    assert.deepEqual([...relayed.buf], [4, 5, 6]);
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = realFetch;
    clearProxyCache();
  }
});

test('proxy maps upstream errors to 502 and follows public redirects only', async () => {
  let calls = stubUpstream(() => new Response('missing', { status: 404, headers: { 'Content-Type': 'text/plain' } }));
  try {
    const notFound = await requestProxy(signProxyToken(`http://${PUBLIC_IP}/gone.mp4`));
    assert.equal(notFound.status, 502);
    assert.equal(notFound.json.error.code, 'upstream_error');
    assert.equal(notFound.json.error.message, 'Upstream responded 404.');
  } finally {
    globalThis.fetch = realFetch;
  }

  calls = stubUpstream(({ url }) => {
    if (url === `http://${PUBLIC_IP}/redirect.mp4`) {
      return new Response(null, { status: 302, headers: { Location: 'https://93.184.216.35/final.mp4' } });
    }
    if (url === 'https://93.184.216.35/final.mp4') {
      return new Response(bytes(9, 8, 7), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
    }
    throw new Error(`unexpected upstream ${url}`);
  });
  try {
    const followed = await requestProxy(signProxyToken(`http://${PUBLIC_IP}/redirect.mp4`));
    assert.equal(followed.status, 200);
    assert.deepEqual([...followed.buf], [9, 8, 7]);
    assert.deepEqual(calls.map((c) => c.url), [`http://${PUBLIC_IP}/redirect.mp4`, 'https://93.184.216.35/final.mp4']);
  } finally {
    globalThis.fetch = realFetch;
  }

  calls = stubUpstream(() =>
    new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/internal.mp4' } }),
  );
  try {
    const toPrivate = await requestProxy(signProxyToken(`http://${PUBLIC_IP}/bounce.mp4`));
    assert.equal(toPrivate.status, 403);
    assert.equal(toPrivate.json.error.message, 'Refusing to fetch a private or loopback address.');
    assert.equal(calls.length, 1, 'the private redirect target must never be fetched');
  } finally {
    globalThis.fetch = realFetch;
  }

  calls = stubUpstream(() => new Response(null, { status: 302, headers: { Location: `http://${PUBLIC_IP}/loop.mp4` } }));
  try {
    const loop = await requestProxy(signProxyToken(`http://${PUBLIC_IP}/loop.mp4`));
    assert.equal(loop.status, 502);
    assert.equal(loop.json.error.message, 'Too many upstream redirects.');
    assert.equal(calls.length, 6, 'initial request + five redirect hops');
  } finally {
    globalThis.fetch = realFetch;
  }

  calls = stubUpstream(() => new Response(null, { status: 302 }));
  try {
    const missing = await requestProxy(signProxyToken(`http://${PUBLIC_IP}/nowhere.mp4`));
    assert.equal(missing.status, 502);
    assert.equal(missing.json.error.message, 'Upstream redirect had no Location header.');
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ------------------------------------------------------------------ */
/* Proxy handler: HLS                                                  */
/* ------------------------------------------------------------------ */

test('proxy rewrites an HLS master playlist and streams followed variant, key, init and segments', async () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-STREAM-INF:BANDWIDTH=1280000,RESOLUTION=1280x720',
    '720p/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=640000,RESOLUTION=854x480',
    '480p/index.m3u8',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const media = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-TARGETDURATION:4',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:4.0,',
    'seg-000.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const calls = stubUpstream(({ url }) => {
    const u = new URL(url);
    if (u.pathname === '/hls/master.m3u8') {
      return new Response(master, { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
    }
    if (u.pathname === '/hls/720p/index.m3u8') {
      return new Response(media, { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
    }
    if (u.pathname === '/hls/720p/seg-000.ts') {
      return new Response('SEGMENT-BYTES', { status: 200, headers: { 'Content-Type': 'video/mp2t' } });
    }
    if (u.pathname === '/hls/720p/init.mp4') {
      return new Response(bytes(1, 2, 3), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
    }
    if (u.pathname === '/hls/720p/key.bin') {
      return new Response(bytes(4, 5, 6, 7), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
    }
    return new Response('nope', { status: 404 });
  });

  try {
    const token = signProxyToken(`http://${PUBLIC_IP}/hls/master.m3u8`, { Referer: 'https://ref.example.com/' });
    const top = await requestProxy(token);
    assert.equal(top.status, 200);
    assert.match(top.headers.get('content-type'), /^application\/vnd\.apple\.mpegurl/);
    assert.equal(top.headers.get('cache-control'), 'private, max-age=10');
    assert.equal(top.headers.get('access-control-allow-origin'), null);
    const topLines = top.text.split('\n');
    assert.equal(topLines[2], '#EXT-X-STREAM-INF:BANDWIDTH=1280000,RESOLUTION=1280x720');
    assert.ok(topLines[3].startsWith('/api/proxy?t='));
    assert.ok(topLines[5].startsWith('/api/proxy?t='));
    assert.equal(
      verifyProxyToken(tokenUrl(topLines[5])).u,
      `http://${PUBLIC_IP}/hls/480p/index.m3u8`,
    );
    assert.equal(calls[0].headers.Referer, 'https://ref.example.com/');

    // Follow the first rewritten variant exactly as hls.js would (relative to the site origin).
    const variant = await realFetch(`${baseUrl}${topLines[3]}`);
    assert.equal(variant.status, 200);
    const variantText = await variant.text();
    const vLines = variantText.split('\n');
    assert.ok(vLines[3].startsWith('#EXT-X-KEY:METHOD=AES-128,URI="/api/proxy?t='));
    assert.ok(vLines[4].startsWith('#EXT-X-MAP:URI="/api/proxy?t='));
    assert.ok(vLines[6].startsWith('/api/proxy?t='));

    // Provider headers travel with every nested request.
    assert.equal(calls[1].url, `http://${PUBLIC_IP}/hls/720p/index.m3u8`);
    assert.equal(calls[1].headers.Referer, 'https://ref.example.com/');

    const seg = await realFetch(`${baseUrl}${vLines[6]}`);
    assert.equal(seg.status, 200);
    assert.equal(seg.headers.get('content-type'), 'video/mp2t');
    assert.equal(seg.headers.get('access-control-allow-origin'), null);
    assert.equal(await seg.text(), 'SEGMENT-BYTES');
    assert.equal(calls[2].url, `http://${PUBLIC_IP}/hls/720p/seg-000.ts`);
    assert.equal(calls[2].headers.Referer, 'https://ref.example.com/');

    const initUrl = vLines[4].match(/URI="([^"]+)"/)[1];
    const init = await realFetch(`${baseUrl}${initUrl}`);
    assert.equal(init.status, 200);
    assert.equal(init.headers.get('content-type'), 'video/mp4');
    assert.deepEqual([...Buffer.from(await init.arrayBuffer())], [1, 2, 3]);
    assert.equal(initUrl.startsWith('/api/proxy?t='), true);

    const keyUrl = vLines[3].match(/URI="([^"]+)"/)[1];
    const key = await realFetch(`${baseUrl}${keyUrl}`);
    assert.equal(key.status, 200);
    assert.deepEqual([...Buffer.from(await key.arrayBuffer())], [4, 5, 6, 7]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('proxy rejects invalid, oversized, non-HLS and mislabelled manifests', async () => {
  const manifestUrl = `http://${PUBLIC_IP}/bad.m3u8`;
  const token = signProxyToken(manifestUrl);

  let calls = stubUpstream(
    () => new Response('<html>not a playlist</html>', { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } }),
  );
  try {
    const notHls = await requestProxy(token);
    assert.equal(notHls.status, 502);
    assert.equal(notHls.json.error.code, 'not_hls');
  } finally {
    globalThis.fetch = realFetch;
  }

  calls = stubUpstream(
    () =>
      new Response('#EXTM3U\n#EXTINF:1,\nseg.ts', {
        status: 200,
        headers: { 'Content-Type': 'video/mp4' },
      }),
  );
  try {
    const mislabelled = await requestProxy(token);
    assert.equal(mislabelled.status, 502);
    assert.equal(mislabelled.json.error.code, 'not_hls');
    assert.equal(mislabelled.json.error.message, 'Expected an HLS manifest but got video data.');
  } finally {
    globalThis.fetch = realFetch;
  }

  calls = stubUpstream(
    () =>
      new Response('#EXTM3U\n#EXTINF:1,\nseg.ts', {
        status: 200,
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': String(9 * 1024 * 1024) },
      }),
  );
  try {
    const oversized = await requestProxy(token);
    assert.equal(oversized.status, 502);
    assert.equal(oversized.json.error.code, 'manifest_too_large');
  } finally {
    globalThis.fetch = realFetch;
  }

  // A playlist identified only by its .m3u8 path is still rewritten even with a generic content type.
  calls = stubUpstream(
    () =>
      new Response('#EXTM3U\n#EXTINF:1,\nseg.ts\n#EXT-X-ENDLIST', {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      }),
  );
  try {
    const byPath = await requestProxy(token);
    assert.equal(byPath.status, 200);
    const lines = byPath.text.split('\n');
    assert.equal(lines[1], '#EXTINF:1,');
    assert.ok(lines[2].startsWith('/api/proxy?t='));
    assert.equal(verifyProxyToken(tokenUrl(lines[2])).u, `http://${PUBLIC_IP}/seg.ts`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('manifest-only HLS proxy always GETs, rewrites direct URIs and skips caches/downloads', async () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-STREAM-INF:BANDWIDTH=1280000,RESOLUTION=1280x720',
    '720p/index.m3u8',
    '#EXTINF:4.0,',
    'seg-000.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const calls = stubUpstream(
    () => new Response(master, { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } }),
  );
  try {
    clearProxyCache();
    const token = signProxyToken(
      `http://${PUBLIC_IP}/hls/master.m3u8`,
      { Referer: 'https://ref.example.com/' },
      60_000,
      { manifestOnly: true },
    );

    const first = await requestProxy(token, { headers: { Range: 'bytes=0-10' }, extraQuery: '&dl=1' });
    assert.equal(first.status, 200);
    assert.match(first.headers.get('content-type'), /^application\/vnd\.apple\.mpegurl/);
    assert.equal(first.headers.get('cache-control'), 'private, max-age=10');
    assert.equal(first.headers.get('content-disposition'), null);
    assert.ok(!first.text.includes('/api/proxy'));
    assert.ok(first.text.includes(`http://${PUBLIC_IP}/hls/720p/index.m3u8`));
    assert.ok(first.text.includes(`http://${PUBLIC_IP}/hls/seg-000.ts`));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].headers.Range, undefined);
    assert.equal(calls[0].headers.Referer, 'https://ref.example.com/');

    // Repeat requests are refetched rather than answered from a segment cache.
    const second = await requestProxy(token);
    assert.equal(second.status, 200);
    assert.equal(calls.length, 2);

    // HEAD still fetches the manifest with GET and returns no body.
    const head = await requestProxy(token, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].method, 'GET');
    assert.equal(head.buf.length, 0);
  } finally {
    globalThis.fetch = realFetch;
    clearProxyCache();
  }
});

test('manifest body reads time out and abort a stalled upstream', async () => {
  const originalTimeout = config.proxyStreamIdleTimeoutMs;
  config.proxyStreamIdleTimeoutMs = 120;
  const signals = [];
  globalThis.fetch = async (url, init = {}) => {
    signals.push(init.signal);
    const type = String(url).endsWith('.mpd') ? 'application/dash+xml' : 'application/vnd.apple.mpegurl';
    const stalled = new ReadableStream({ start() {} });
    return new Response(stalled, { status: 200, headers: { 'Content-Type': type } });
  };
  try {
    for (const [token, expected] of [
      [signProxyToken(`http://${PUBLIC_IP}/stalled.m3u8`, {}, 60_000, { manifestOnly: true }), 'manifest-only'],
      [signProxyToken(`http://${PUBLIC_IP}/stalled.mpd`), 'full'],
    ]) {
      const started = Date.now();
      const res = await requestProxy(token);
      const elapsed = Date.now() - started;
      assert.equal(res.status, 504, expected);
      assert.equal(res.json.error.code, 'proxy_error');
      assert.match(res.json.error.message, /Upstream timed out/);
      assert.ok(elapsed >= 80 && elapsed < 3000, `${expected} elapsed=${elapsed}`);
    }
    assert.equal(signals.length, 2);
    assert.ok(signals.every((signal) => signal.aborted), 'upstream request controllers were aborted');
  } finally {
    config.proxyStreamIdleTimeoutMs = originalTimeout;
    globalThis.fetch = realFetch;
  }
});

test('manifest-only proxy reports manifest validation and upstream errors', async () => {
  const token = (path) => signProxyToken(`http://${PUBLIC_IP}${path}`, {}, 60_000, { manifestOnly: true });
  try {
    stubUpstream(
      () => new Response(bytes(1, 2, 3), { status: 200, headers: { 'Content-Type': 'video/mp4' } }),
    );
    let res = await requestProxy(token('/video.mp4'));
    assert.equal(res.status, 502);
    assert.equal(res.json.error.code, 'not_manifest');

    stubUpstream(
      () => new Response('#EXTM3U\n#EXTINF:1,\nseg.ts', { status: 200, headers: { 'Content-Type': 'video/mp4' } }),
    );
    res = await requestProxy(token('/bad.m3u8'));
    assert.equal(res.status, 502);
    assert.equal(res.json.error.code, 'not_hls');
    assert.equal(res.json.error.message, 'Expected an HLS manifest but got video data.');

    stubUpstream(
      () => new Response(DASH_MPD, { status: 200, headers: { 'Content-Type': 'video/mp4' } }),
    );
    res = await requestProxy(token('/bad.mpd'));
    assert.equal(res.status, 502);
    assert.equal(res.json.error.code, 'not_dash');
    assert.equal(res.json.error.message, 'Expected a DASH manifest but got video data.');

    stubUpstream(
      () =>
        new Response('#EXTM3U\n#EXTINF:1,\nhttp://127.0.0.1/secret.ts\n#EXT-X-ENDLIST', {
          status: 200,
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
        }),
    );
    res = await requestProxy(token('/private.m3u8'));
    assert.equal(res.status, 502);
    assert.equal(res.json.error.code, 'hls_unsupported');
    assert.match(res.json.error.message, /cannot be played directly/);

    stubUpstream(
      () =>
        new Response(DASH_MPD.replace(`http://${PUBLIC_IP}/dash/`, 'http://127.0.0.1/dash/'), {
          status: 200,
          headers: { 'Content-Type': 'application/dash+xml' },
        }),
    );
    res = await requestProxy(token('/private.mpd'));
    assert.equal(res.status, 502);
    assert.equal(res.json.error.code, 'dash_unsupported');
    assert.match(res.json.error.message, /cannot be proxied/);

    stubUpstream(
      () =>
        new Response('#EXTM3U', {
          status: 200,
          headers: {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Content-Length': String(9 * 1024 * 1024),
          },
        }),
    );
    res = await requestProxy(token('/huge.m3u8'));
    assert.equal(res.status, 502);
    assert.equal(res.json.error.code, 'manifest_too_large');

    stubUpstream(() => new Response('nope', { status: 500, headers: { 'Content-Type': 'text/plain' } }));
    res = await requestProxy(token('/down.m3u8'));
    assert.equal(res.status, 502);
    assert.equal(res.json.error.code, 'upstream_error');
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ------------------------------------------------------------------ */
/* Proxy handler: bounded byte cache + MP4 tail prefetch               */
/* ------------------------------------------------------------------ */

test('proxy caches complete 200 segment bodies and serves repeat GET/HEAD from memory', async () => {
  clearProxyCache();
  const calls = stubUpstream(({ url, headers }) => {
    if (headers.Range && url.endsWith('/seg-000.ts')) {
      return new Response(bytes(1, 2, 3), {
        status: 206,
        headers: { 'Content-Type': 'video/mp2t', 'Content-Length': '3', 'Content-Range': 'bytes 0-2/9' },
      });
    }
    return new Response('SEGMENT-1', {
      status: 200,
      headers: { 'Content-Type': 'video/mp2t', 'Content-Length': '9' },
    });
  });
  try {
    const token = signProxyToken(`http://${PUBLIC_IP}/seg-000.ts`);
    const first = await requestProxy(token);
    assert.equal(first.status, 200);
    assert.equal(first.text, 'SEGMENT-1');
    assert.equal(first.headers.get('content-type'), 'video/mp2t');
    assert.equal(calls.length, 1);
    assert.deepEqual(proxyCacheStats(), { bytes: 9, segments: 1, tails: 0 });

    const second = await requestProxy(token);
    assert.equal(second.status, 200);
    assert.equal(second.text, 'SEGMENT-1');
    assert.equal(second.headers.get('content-type'), 'video/mp2t');
    assert.equal(second.headers.get('content-length'), '9');
    assert.equal(calls.length, 1, 'cache hit must not touch upstream');

    const head = await requestProxy(token, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), '9');
    assert.equal(head.buf.length, 0);
    assert.equal(calls.length, 1, 'HEAD cache hit must not touch upstream');

    // Range requests bypass the segment cache and go upstream with the Range intact.
    const ranged = await requestProxy(token, { headers: { Range: 'bytes=0-2' } });
    assert.equal(ranged.status, 206);
    assert.deepEqual([...ranged.buf], [1, 2, 3]);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].headers.Range, 'bytes=0-2');
    assert.deepEqual(proxyCacheStats(), { bytes: 9, segments: 1, tails: 0 });
  } finally {
    globalThis.fetch = realFetch;
    clearProxyCache();
  }
});

test('proxy byte cache enforces its configured budget, skips oversized entries and disables at zero', async () => {
  clearProxyCache();
  const bodies = new Map([
    ['/a.ts', 'AAAAAA'],
    ['/b.ts', 'BBBBBB'],
    ['/large.ts', 'L'.repeat(2 * 1024 * 1024 + 1)],
  ]);
  const calls = stubUpstream(({ url }) => {
    const u = new URL(url);
    const body = bodies.get(u.pathname);
    if (!body) return new Response('missing', { status: 404 });
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'video/mp2t', 'Content-Length': String(body.length) },
    });
  });
  const tokens = Object.fromEntries([...bodies.keys()].map((p) => [p, signProxyToken(`http://${PUBLIC_IP}${p}`)]));
  const callsTo = (p) => calls.filter((c) => new URL(c.url).pathname === p).length;
  const originalBudget = config.proxyCacheBytes;
  try {
    config.proxyCacheBytes = 10;
    assert.equal((await requestProxy(tokens['/a.ts'])).text, 'AAAAAA');
    assert.deepEqual(proxyCacheStats(), { bytes: 6, segments: 1, tails: 0 });

    // A second 6-byte entry exceeds the 10-byte budget and evicts the first.
    assert.equal((await requestProxy(tokens['/b.ts'])).text, 'BBBBBB');
    assert.deepEqual(proxyCacheStats(), { bytes: 6, segments: 1, tails: 0 });

    // /a.ts was evicted, so it is fetched again and evicts /b.ts in turn.
    assert.equal((await requestProxy(tokens['/a.ts'])).text, 'AAAAAA');
    assert.deepEqual(proxyCacheStats(), { bytes: 6, segments: 1, tails: 0 });
    assert.equal((await requestProxy(tokens['/b.ts'])).text, 'BBBBBB');
    assert.equal(callsTo('/a.ts'), 2);
    assert.equal(callsTo('/b.ts'), 2);

    // An entry larger than the whole budget is relayed but never cached.
    bodies.set('/big.ts', '0123456789X');
    const bigToken = signProxyToken(`http://${PUBLIC_IP}/big.ts`);
    assert.equal((await requestProxy(bigToken)).text, '0123456789X');
    assert.equal((await requestProxy(bigToken)).text, '0123456789X');
    assert.deepEqual(proxyCacheStats(), { bytes: 6, segments: 1, tails: 0 });
    assert.equal(callsTo('/big.ts'), 2);

    // Complete 200 bodies above the 2 MiB per-entry cap are not cached even with a bigger budget.
    config.proxyCacheBytes = 8 * 1024 * 1024;
    const large = bodies.get('/large.ts');
    assert.equal((await requestProxy(tokens['/large.ts'])).text, large);
    assert.equal((await requestProxy(tokens['/large.ts'])).text, large);
    assert.deepEqual(proxyCacheStats(), { bytes: 6, segments: 1, tails: 0 });
    assert.equal(callsTo('/large.ts'), 2);

    // PROXY_CACHE_MB=0 (proxyCacheBytes=0) turns both caches off entirely.
    config.proxyCacheBytes = 0;
    clearProxyCache();
    assert.equal((await requestProxy(tokens['/a.ts'])).text, 'AAAAAA');
    assert.equal((await requestProxy(tokens['/a.ts'])).text, 'AAAAAA');
    assert.deepEqual(proxyCacheStats(), { bytes: 0, segments: 0, tails: 0 });
    assert.equal(callsTo('/a.ts'), 4);
  } finally {
    config.proxyCacheBytes = originalBudget;
    globalThis.fetch = realFetch;
    clearProxyCache();
  }
});

test('proxy prefetches the MP4 tail window and serves tail ranges from memory', async () => {
  clearProxyCache();
  const TOTAL = 1024 * 1024;
  const TAIL = 512 * 1024;
  const full = Buffer.alloc(TOTAL);
  for (let i = 0; i < TOTAL; i++) full[i] = (i * 31 + 7) & 0xff;
  const tailStart = TOTAL - TAIL;
  const tailBytes = full.subarray(tailStart);
  const calls = stubUpstream(({ headers }) => {
    if (headers.Range === `bytes=${tailStart}-`) {
      return new Response(tailBytes, {
        status: 206,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(TAIL),
          'Content-Range': `bytes ${tailStart}-${TOTAL - 1}/${TOTAL}`,
        },
      });
    }
    if (headers.Range) return new Response('unexpected range', { status: 416 });
    return new Response(full, {
      status: 200,
      headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(TOTAL) },
    });
  });
  try {
    const token = signProxyToken(`http://${PUBLIC_IP}/movie.mp4`);
    const start = await requestProxy(token);
    assert.equal(start.status, 200);
    assert.equal(start.buf.length, TOTAL);
    assert.equal(calls[0].headers.Range, undefined);

    // Tail prefetch is fire-and-forget: wait for the background fetch to land in the cache.
    const deadline = Date.now() + 3000;
    while (proxyCacheStats().tails < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(calls.length, 2);
    assert.equal(calls[1].method, 'GET');
    assert.equal(calls[1].headers.Range, `bytes=${tailStart}-`);
    assert.equal(proxyCacheStats().tails, 1);

    // A browser probe for the last few bytes (e.g. an MP4 atom at EOF) is a cache hit.
    const probe = await requestProxy(token, { headers: { Range: `bytes=${TOTAL - 6}-` } });
    assert.equal(probe.status, 206);
    assert.equal(probe.headers.get('content-range'), `bytes ${TOTAL - 6}-${TOTAL - 1}/${TOTAL}`);
    assert.equal(probe.headers.get('content-length'), '6');
    assert.deepEqual([...probe.buf], [...full.subarray(TOTAL - 6)]);
    assert.equal(calls.length, 2);

    // Any range starting inside the cached window is served from the same buffer.
    const mid = await requestProxy(token, { headers: { Range: `bytes=${tailStart}-` } });
    assert.equal(mid.status, 206);
    assert.equal(mid.buf.length, TAIL);
    assert.equal(mid.headers.get('content-range'), `bytes ${tailStart}-${TOTAL - 1}/${TOTAL}`);
    assert.deepEqual(mid.buf, tailBytes);
    assert.equal(calls.length, 2);

    // A range before the window is outside the cache and goes upstream.
    const before = await requestProxy(token, { headers: { Range: 'bytes=100-199' } });
    assert.equal(before.status, 502, 'stub returns 416 for the uncached range');
    assert.equal(calls.length, 3);
    assert.equal(calls[2].headers.Range, 'bytes=100-199');
  } finally {
    globalThis.fetch = realFetch;
    clearProxyCache();
  }
});

test('proxy backs off tail prefetch when upstream ignores Range', async () => {
  clearProxyCache();
  // Over the 2 MiB segment-cache entry cap so repeat full GETs are not answered from cache.
  const TOTAL = 2 * 1024 * 1024 + 1;
  const full = Buffer.alloc(TOTAL, 0x5a);
  const calls = stubUpstream(() =>
    new Response(full, {
      status: 200,
      headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(TOTAL) },
    }),
  );
  try {
    const token = signProxyToken(`http://${PUBLIC_IP}/range-ignored.mp4`);
    assert.equal((await requestProxy(token)).status, 200);
    const deadline = Date.now() + 3000;
    while (calls.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(calls.length, 2, 'tail prefetch attempted once');
    assert.match(calls[1].headers.Range, /^bytes=\d+-$/);

    // Let the rejected prefetch settle (it gets a 200 instead of 206), then fetch the file
    // again: the failure backoff must suppress a second prefetch attempt.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await requestProxy(token)).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(calls.length, 3, 'backoff suppresses a second prefetch attempt');
    assert.equal(proxyCacheStats().tails, 0);

    // A client tail range is not in the tail cache, so it goes upstream normally.
    const ranged = await requestProxy(token, { headers: { Range: `bytes=${TOTAL - 4}-` } });
    assert.equal(ranged.status, 200, 'upstream ignored Range, so the proxy relays its 200');
    assert.equal(calls.length, 4);
    assert.equal(calls[3].headers.Range, `bytes=${TOTAL - 4}-`);
  } finally {
    globalThis.fetch = realFetch;
    clearProxyCache();
  }
});

/* ------------------------------------------------------------------ */
/* DASH manifest rewriting + path proxy                                */
/* ------------------------------------------------------------------ */

const DASH_MPD = [
  "<?xml version='1.0' encoding='UTF-8'?>",
  "<MPD type='static' mediaPresentationDuration='PT60S'>",
  `  <BaseURL>http://${PUBLIC_IP}/dash/</BaseURL>`,
  '  <Period>',
  "    <AdaptationSet mimeType='video/mp4' codecs='avc1.640028'>",
  "      <SegmentTemplate timescale='1' media='seg-$Number$.m4s' initialization='init-$RepresentationID$.m4s'/>",
  "      <Representation id='v1' bandwidth='1000000'/>",
  '    </AdaptationSet>',
  "    <AdaptationSet mimeType='audio/mp4' codecs='mp4a.40.2'>",
  "      <SegmentTemplate timescale='1' media='audio-$Number$.m4s' initialization='audio-init.m4s'/>",
  "      <Representation id='a1' bandwidth='128000'/>",
  '    </AdaptationSet>',
  '  </Period>',
  '</MPD>',
].join('\n');

test('rewriteDash signs template refs as path-proxy URLs and rewrites same-host BaseURL', () => {
  const out = rewriteDash(DASH_MPD, `http://${PUBLIC_IP}/dash/manifest.mpd`, {}, {});
  // Templates keep $...$ tokens for dash.js; the signed token carries sentinels.
  assert.match(out, /media=['"]\/api\/proxy\/p\/[^'"]*seg-\$Number\$\.m4s['"]/);
  assert.match(out, /initialization=['"]\/api\/proxy\/p\/[^'"]*init-\$RepresentationID\$\.m4s['"]/);
  // Same-host BaseURL becomes a path-wrapper around the signed base URL.
  assert.match(out, /<BaseURL>\/api\/proxy\/p\/[^<]+\/dash\/<\/BaseURL>/);

  const m = out.match(/media=['"](\/api\/proxy\/p\/[^'"]+)['"]/);
  assert.ok(m);
  const rest = m[1].slice('/api/proxy/p/'.length);
  const slash = rest.indexOf('/');
  const token = rest.slice(0, slash);
  const payload = verifyProxyToken(token);
  assert.ok(payload);
  assert.match(payload.u, /\/dash\/seg-__rrp0__\.m4s$/);
  assert.equal(resolvePathProxyTarget(payload, '/dash/seg-42.m4s'), `http://${PUBLIC_IP}/dash/seg-42.m4s`);
  assert.equal(resolvePathProxyTarget(payload, '/dash/seg-../x.m4s'), null);
  assert.equal(resolvePathProxyTarget(payload, '/other.m4s'), null);
});

test('rewriteDash XML-escapes rewritten refs with query strings', () => {
  const mpd = [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<MPD type='static' mediaPresentationDuration='PT60S'>",
    `<BaseURL>http://${PUBLIC_IP}/dash/?token=a&amp;b=2</BaseURL>`,
    '<Period>',
    "<AdaptationSet mimeType='video/mp4'>",
    "<SegmentTemplate timescale='1' media='seg-$Number$.m4s?token=$Time$&amp;x=1' initialization='init.mp4?a=1&amp;b=2'/>",
    "<Representation id='v1' bandwidth='1000000'/>",
    '</AdaptationSet>',
    '</Period>',
    '</MPD>',
  ].join('\n');
  const out = rewriteDash(mpd, `http://${PUBLIC_IP}/dash/manifest.mpd`, {}, {});
  // No raw ampersand may survive in rewritten attributes or BaseURL text.
  assert.doesNotMatch(out, /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-f]+;)/i);
  assert.match(out, /<BaseURL>[^<]*\?token=a&amp;b=2<\/BaseURL>/);
  // Plain (non-template) refs become exact ?t= tokens; only BaseURL/template
  // refs use the directory path wrapper.
  assert.match(out, /initialization=['"]\/api\/proxy\?t=[^'"]+['"]/);
  assert.equal(verifyProxyToken(out.match(/initialization=['"]\/api\/proxy\?t=([^'"]+)['"]/)[1]).u, `http://${PUBLIC_IP}/dash/init.mp4?a=1&b=2`);
  assert.match(out, /media=['"]\/api\/proxy\/p\/[^'"]*\?token=\$Time\$&amp;x=1['"]/);
});

test('rewriteDash round-trips template query strings and query-bearing BaseURL children', () => {
  const mpd = [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<MPD type='static' mediaPresentationDuration='PT60S'>",
    `<BaseURL>http://${PUBLIC_IP}/dash/?token=base</BaseURL>`,
    '<Period>',
    "<AdaptationSet mimeType='video/mp4'>",
    "<SegmentTemplate timescale='1' media='seg-$Number$.m4s?token=$Time$&amp;x=1' initialization='init-$RepresentationID$.m4s'/>",
    "<Representation id='v1' bandwidth='1000000'/>",
    '</AdaptationSet>',
    "<AdaptationSet mimeType='audio/mp4'>",
    "<SegmentTemplate timescale='1' media='audio.m4s?seq=$Time$'/>",
    "<Representation id='a1' bandwidth='128000'/>",
    '</AdaptationSet>',
    '</Period>',
    '</MPD>',
  ].join('\n');
  const out = rewriteDash(mpd, `http://${PUBLIC_IP}/dash/manifest.mpd`, {}, {});
  const payloadFor = (url) => {
    const rest = url.slice('/api/proxy/p/'.length);
    const slash = rest.indexOf('/');
    const token = slash === -1 ? rest : rest.slice(0, slash);
    const payload = verifyProxyToken(token);
    assert.ok(payload, `expected a path-proxy token in ${url}`);
    return payload;
  };

  // Mixed path+query template: both sentinels are matched and substituted in order.
  const mediaUrl = out.match(/media='([^']*seg-\$Number\$[^']*)'/)?.[1];
  assert.ok(mediaUrl, out);
  assert.match(mediaUrl, /\?token=\$Time\$&amp;x=1$/);
  const mediaPayload = payloadFor(mediaUrl);
  assert.equal(
    resolvePathProxyTarget(mediaPayload, '/dash/seg-7.m4s?token=42&x=1'),
    `http://${PUBLIC_IP}/dash/seg-7.m4s?token=42&x=1`,
  );
  assert.equal(resolvePathProxyTarget(mediaPayload, '/dash/seg-7.m4s?token=42&x=wrong'), null);
  assert.equal(resolvePathProxyTarget(mediaPayload, '/dash/seg-7.m4s'), null);

  // Query-only template: no sentinel in the pathname, one in the query string.
  const audioUrl = out.match(/media='([^']*audio\.m4s[^']*)'/)?.[1];
  assert.ok(audioUrl, out);
  assert.match(audioUrl, /\?seq=\$Time\$$/);
  const audioPayload = payloadFor(audioUrl);
  assert.equal(
    resolvePathProxyTarget(audioPayload, '/dash/audio.m4s?seq=99'),
    `http://${PUBLIC_IP}/dash/audio.m4s?seq=99`,
  );
  assert.equal(resolvePathProxyTarget(audioPayload, '/dash/audio.m4s'), null);

  // Child refs under a query-bearing BaseURL inherit its signed query.
  const initUrl = out.match(/initialization='([^']+)'/)?.[1];
  assert.ok(initUrl, out);
  assert.match(initUrl, /\?token=base$/);
  const initPayload = payloadFor(initUrl);
  assert.equal(
    resolvePathProxyTarget(initPayload, '/dash/init-v1.m4s?token=base'),
    `http://${PUBLIC_IP}/dash/init-v1.m4s?token=base`,
  );

  // Plain BaseURL wrapper child resolution carries the signed BaseURL query.
  const baseUrl = out.match(/<BaseURL>([^<]+)<\/BaseURL>/)?.[1];
  assert.ok(baseUrl, out);
  assert.match(baseUrl, /\?token=base$/);
  const basePayload = payloadFor(baseUrl);
  assert.equal(basePayload.u, `http://${PUBLIC_IP}/dash/?token=base`);
  assert.equal(
    resolvePathProxyTarget(basePayload, '/dash/seg-7.m4s'),
    `http://${PUBLIC_IP}/dash/seg-7.m4s?token=base`,
  );
  assert.equal(
    resolvePathProxyTarget(basePayload, '/dash/seg-7.m4s?x=1'),
    `http://${PUBLIC_IP}/dash/seg-7.m4s?token=base&x=1`,
  );
});

test('DASH template path proxy rejects encoded traversal values', async () => {
  const mpd = [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<MPD type='static' mediaPresentationDuration='PT60S'>",
    `<BaseURL>http://${PUBLIC_IP}/video/</BaseURL>`,
    '<Period>',
    "<AdaptationSet mimeType='video/mp4'>",
    "<SegmentTemplate timescale='1' media='$Number$/seg.m4s'/>",
    "<Representation id='v1' bandwidth='1000000'/>",
    '</AdaptationSet>',
    '</Period>',
    '</MPD>',
  ].join('\n');
  const out = rewriteDash(mpd, `http://${PUBLIC_IP}/video/manifest.mpd`, {}, {});
  const mediaUrl = out.match(/media='([^']+)'/)?.[1];
  assert.ok(mediaUrl, out);
  const rest = mediaUrl.slice('/api/proxy/p/'.length);
  const slash = rest.indexOf('/');
  const payload = verifyProxyToken(rest.slice(0, slash));
  assert.ok(payload);
  assert.equal(payload.u, `http://${PUBLIC_IP}/video/__rrp0__/seg.m4s`);
  assert.equal(
    resolvePathProxyTarget(payload, '/video/42/seg.m4s'),
    `http://${PUBLIC_IP}/video/42/seg.m4s`,
  );
  assert.equal(
    resolvePathProxyTarget(payload, '/video/a_b-c.d~e+f/seg.m4s'),
    `http://${PUBLIC_IP}/video/a_b-c.d~e+f/seg.m4s`,
  );
  for (const bad of [
    '/video/../seg.m4s',
    '/video/./seg.m4s',
    '/video/%2e%2e/seg.m4s',
    '/video/%2E%2E/seg.m4s',
    '/video/%252e%252e/seg.m4s',
    '/video/..%2fseg.m4s',
    '/video/%2f/seg.m4s',
    '/video/a%20b/seg.m4s',
    '/video/..%5c/seg.m4s',
  ]) {
    assert.equal(resolvePathProxyTarget(payload, bad), null, bad);
  }

  // Double-encoded traversal must be rejected with 403 before any fetch.
  const traversalUrl = mediaUrl.replace('$Number$', '%252e%252e');
  const res = await realFetch(`${baseUrl}${traversalUrl}`);
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.code, 'bad_token');
});

test('DASH path proxy pins the signed origin and rejects encoded host escapes', async () => {
  const token = signProxyToken(`http://${PUBLIC_IP}/dash/`, {}, undefined, { baseDir: true });
  const payload = verifyProxyToken(token);
  assert.ok(payload);
  assert.equal(payload.b, true);
  assert.equal(resolvePathProxyTarget(payload, '/dash/seg.m4s'), `http://${PUBLIC_IP}/dash/seg.m4s`);
  // Exact file tokens (no b flag) cannot be transplanted to sibling paths.
  const exactPayload = verifyProxyToken(signProxyToken(`http://${PUBLIC_IP}/dash/init.mp4`));
  assert.equal(exactPayload.b, false);
  assert.equal(resolvePathProxyTarget(exactPayload, '/dash/secret.m4s'), null);
  assert.equal(resolvePathProxyTarget(exactPayload, '/'), `http://${PUBLIC_IP}/dash/init.mp4`);
  for (const bad of [
    '/%255Cevil.example/dash/seg.m4s',
    '/dash/%255Cevil.example/seg.m4s',
    '/dash/%5Cevil.example/seg.m4s',
    '/dash/%00seg.m4s',
    '/dash/%0aseg.m4s',
    '/dash/%252e%252e/seg.m4s',
    '/%2F%2Fevil.example/seg.m4s',
    '/dash/%ZZseg.m4s',
  ]) {
    assert.equal(resolvePathProxyTarget(payload, bad), null, bad);
  }

  // Raw request route path: encoded/double-encoded backslashes never become a
  // separator or a Host escape, and rejected suffixes trigger no upstream fetch.
  const calls = stubUpstream(
    () => new Response('ok', { status: 200, headers: { 'Content-Type': 'video/mp4' } }),
  );
  try {
    for (const suffix of [
      '/%255Cevil.example/dash/seg.m4s',
      '/dash/%255Cevil.example/seg.m4s',
      '/dash/%5Cevil.example/seg.m4s',
      '/dash/%00seg.m4s',
    ]) {
      const res = await realFetch(`${baseUrl}/api/proxy/p/${token}${suffix}`);
      assert.equal(res.status, 403, suffix);
      assert.equal((await res.json()).error.code, 'bad_token');
    }
    assert.equal(calls.length, 0);
  } finally {
    globalThis.fetch = realFetch;
    clearProxyCache();
  }
});

test('DASH template path proxy matches percent-encoded fixed path segments', async () => {
  const mpd = [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<MPD type='static' mediaPresentationDuration='PT60S'>",
    `<BaseURL>http://${PUBLIC_IP}/my%20dir/</BaseURL>`,
    '<Period>',
    "<AdaptationSet mimeType='video/mp4'>",
    "<SegmentTemplate timescale='1' media='seg-$Number$.m4s'/>",
    "<Representation id='v1' bandwidth='1000000'/>",
    '</AdaptationSet>',
    '</Period>',
    '</MPD>',
  ].join('\n');
  const out = rewriteDash(mpd, `http://${PUBLIC_IP}/my%20dir/manifest.mpd`, {}, {});
  const mediaUrl = out.match(/media='([^']+)'/)?.[1];
  assert.ok(mediaUrl, out);
  assert.match(mediaUrl, /\/api\/proxy\/p\/[^/]+\/my%20dir\/seg-\$Number\$\.m4s$/);
  const rest = mediaUrl.slice('/api/proxy/p/'.length);
  const payload = verifyProxyToken(rest.slice(0, rest.indexOf('/')));
  assert.ok(payload);
  assert.equal(payload.u, `http://${PUBLIC_IP}/my%20dir/seg-__rrp0__.m4s`);
  assert.equal(
    resolvePathProxyTarget(payload, '/my%20dir/seg-7.m4s'),
    `http://${PUBLIC_IP}/my%20dir/seg-7.m4s`,
  );

  const calls = stubUpstream(({ url }) => {
    if (url === `http://${PUBLIC_IP}/my%20dir/seg-7.m4s`) {
      return new Response(bytes(7, 2), { status: 200, headers: { 'Content-Type': 'video/iso.segment' } });
    }
    return new Response('missing', { status: 404 });
  });
  try {
    const seg = await realFetch(`${baseUrl}${mediaUrl.replace('$Number$', '7')}`);
    assert.equal(seg.status, 200);
    assert.deepEqual([...Buffer.from(await seg.arrayBuffer())], [7, 2]);
    assert.deepEqual(calls.map((c) => c.url), [`http://${PUBLIC_IP}/my%20dir/seg-7.m4s`]);
  } finally {
    globalThis.fetch = realFetch;
    clearProxyCache();
  }
});

test('proxy preserves query strings in DASH template path requests', async () => {
  const mpd = [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<MPD type='static' mediaPresentationDuration='PT60S'>",
    `<BaseURL>http://${PUBLIC_IP}/dash/</BaseURL>`,
    '<Period>',
    "<AdaptationSet mimeType='video/mp4'>",
    "<SegmentTemplate timescale='1' media='seg-$Number$.m4s?token=$Time$&amp;x=1'/>",
    "<Representation id='v1' bandwidth='1000000'/>",
    '</AdaptationSet>',
    '</Period>',
    '</MPD>',
  ].join('\n');
  const calls = stubUpstream(({ url }) => {
    if (url === `http://${PUBLIC_IP}/dash/manifest.mpd`) {
      return new Response(mpd, { status: 200, headers: { 'Content-Type': 'application/dash+xml' } });
    }
    if (url === `http://${PUBLIC_IP}/dash/seg-7.m4s?token=42&x=1`) {
      return new Response(bytes(4, 2), { status: 200, headers: { 'Content-Type': 'video/iso.segment' } });
    }
    return new Response('missing', { status: 404 });
  });
  try {
    clearProxyCache();
    const token = signProxyToken(`http://${PUBLIC_IP}/dash/manifest.mpd`);
    const manifest = await requestProxy(token);
    assert.equal(manifest.status, 200);
    const mediaUrl = manifest.text
      .match(/media='([^']+)'/)?.[1]
      .replace(/&amp;/g, '&')
      .replace('$Number$', '7')
      .replace('$Time$', '42');
    assert.ok(mediaUrl, manifest.text);
    const seg = await realFetch(`${baseUrl}${mediaUrl}`);
    assert.equal(seg.status, 200);
    assert.deepEqual([...Buffer.from(await seg.arrayBuffer())], [4, 2]);
    assert.ok(calls.some((c) => c.url === `http://${PUBLIC_IP}/dash/seg-7.m4s?token=42&x=1`), JSON.stringify(calls.map((c) => c.url)));
  } finally {
    globalThis.fetch = realFetch;
    clearProxyCache();
  }
});

test('rewriteDash rewrites same-host absolute and protocol-relative templates', () => {
  const mpd = [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<MPD type='static' mediaPresentationDuration='PT60S'>",
    '<Period>',
    "<AdaptationSet mimeType='video/mp4'>",
    `<SegmentTemplate timescale='1' media='http://${PUBLIC_IP}/video/seg-$Number$.m4s' initialization='//${PUBLIC_IP}/video/init-$RepresentationID$.m4s'/>`,
    "<Representation id='v1' bandwidth='1000000'/>",
    '</AdaptationSet>',
    '</Period>',
    '</MPD>',
  ].join('\n');
  const out = rewriteDash(mpd, `http://${PUBLIC_IP}/manifest.mpd`, {}, {});
  const mediaUrl = out.match(/media=['"]([^'"]+)['"]/)?.[1];
  const initUrl = out.match(/initialization=['"]([^'"]+)['"]/)?.[1];
  assert.ok(mediaUrl && initUrl, out);
  assert.match(mediaUrl, /^\/api\/proxy\/p\/[^/]+\/video\/seg-\$Number\$\.m4s$/);
  assert.match(initUrl, /^\/api\/proxy\/p\/[^/]+\/video\/init-\$RepresentationID\$\.m4s$/);

  const tokenFor = (url) => verifyProxyToken(url.slice('/api/proxy/p/'.length).split('/')[0]);
  const mediaPayload = tokenFor(mediaUrl);
  assert.equal(mediaPayload.u, `http://${PUBLIC_IP}/video/seg-__rrp0__.m4s`);
  assert.equal(
    resolvePathProxyTarget(mediaPayload, '/video/seg-7.m4s'),
    `http://${PUBLIC_IP}/video/seg-7.m4s`,
  );
  const initPayload = tokenFor(initUrl);
  assert.equal(initPayload.u, `http://${PUBLIC_IP}/video/init-__rrp0__.m4s`);
  assert.equal(
    resolvePathProxyTarget(initPayload, '/video/init-v1.m4s'),
    `http://${PUBLIC_IP}/video/init-v1.m4s`,
  );

  // Cross-host absolute templates follow the same host policy: rejected by
  // default (no live upstream URL left in the manifest), proxied with crossHost.
  const foreign = mpd
    .replaceAll(`http://${PUBLIC_IP}/video/`, 'https://cdn.example/video/')
    .replaceAll(`//${PUBLIC_IP}/video/`, '//cdn.example/video/');
  assert.throws(
    () => rewriteDash(foreign, `http://${PUBLIC_IP}/manifest.mpd`, {}, {}),
    (err) => err.code === 'dash_unsupported' && /cannot be proxied/.test(err.message),
  );
  const allowed = rewriteDash(foreign, `http://${PUBLIC_IP}/manifest.mpd`, {}, { crossHost: true });
  assert.match(allowed, /media='\/api\/proxy\/p\/[^']*\/video\/seg-\$Number\$\.m4s'/);
  assert.match(allowed, /initialization='\/api\/proxy\/p\/[^']*\/video\/init-\$RepresentationID\$\.m4s'/);
});

test('rewriteDash resolves sibling BaseURLs against the parent base, not each other', () => {
  const mpd = [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<MPD type='static' mediaPresentationDuration='PT60S'>",
    '<Period>',
    "<AdaptationSet mimeType='video/mp4'>",
    `<BaseURL>http://${PUBLIC_IP}/cdn1/</BaseURL>`,
    `<BaseURL>cdn2/</BaseURL>`,
    "<SegmentTemplate timescale='1' media='seg-$Number$.m4s' initialization='init.mp4'/>",
    "<Representation id='v1' bandwidth='1000000'/>",
    '</AdaptationSet>',
    '</Period>',
    '</MPD>',
  ].join('\n');
  const out = rewriteDash(mpd, `http://${PUBLIC_IP}/dash/manifest.mpd`, {}, {});
  // Second sibling resolves against the manifest directory, NOT under cdn1/.
  assert.doesNotMatch(out, /cdn1\/cdn2/);
  const baseUrls = [...out.matchAll(/<BaseURL>([^<]+)<\/BaseURL>/g)].map((m) => m[1]);
  assert.equal(baseUrls.length, 2);
  const payloads = baseUrls.map((u) => {
    const rest = u.slice('/api/proxy/p/'.length);
    const slash = rest.indexOf('/');
    return verifyProxyToken(slash === -1 ? rest : rest.slice(0, slash));
  });
  assert.equal(payloads[0].u, `http://${PUBLIC_IP}/cdn1/`);
  assert.equal(payloads[1].u, `http://${PUBLIC_IP}/dash/cdn2/`);
  // Child refs inherit the last sibling's effective base.
  const mediaUrl = out.match(/media='([^']+)'/)?.[1];
  assert.ok(mediaUrl);
  const rest = mediaUrl.slice('/api/proxy/p/'.length);
  const slash = rest.indexOf('/');
  const mediaPayload = verifyProxyToken(rest.slice(0, slash));
  assert.match(mediaPayload.u, /\/dash\/cdn2\/seg-__rrp0__\.m4s$/);

  // A templated BaseURL fails closed rather than being signed or left live.
  const templated = mpd.replace('<BaseURL>cdn2/</BaseURL>', '<BaseURL>cdn-$Number$/</BaseURL>');
  assert.throws(
    () => rewriteDash(templated, `http://${PUBLIC_IP}/dash/manifest.mpd`, {}, {}),
    (err) => err.code === 'dash_unsupported',
  );
});

test('rewriteDash chains nested relative BaseURLs through ancestors', () => {
  const mpd = [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<MPD type='static' mediaPresentationDuration='PT60S'>",
    '<Period>',
    "<AdaptationSet mimeType='video/mp4'>",
    `<BaseURL>http://${PUBLIC_IP}/cdn2/</BaseURL>`,
    "<Representation id='v1' bandwidth='1000000'>",
    '<BaseURL>cdn3/</BaseURL>',
    "<SegmentTemplate timescale='1' media='seg-$Number$.m4s'/>",
    '</Representation>',
    '</AdaptationSet>',
    '</Period>',
    '</MPD>',
  ].join('\n');
  const out = rewriteDash(mpd, `http://${PUBLIC_IP}/dash/manifest.mpd`, {}, {});
  const baseUrls = [...out.matchAll(/<BaseURL>([^<]+)<\/BaseURL>/g)].map((m) => m[1]);
  const payloads = baseUrls.map((u) => {
    const rest = u.slice('/api/proxy/p/'.length);
    const slash = rest.indexOf('/');
    return verifyProxyToken(slash === -1 ? rest : rest.slice(0, slash));
  });
  assert.equal(payloads[0].u, `http://${PUBLIC_IP}/cdn2/`);
  // Representation-relative cdn3/ chains under the AdaptationSet base, not /dash/.
  assert.equal(payloads[1].u, `http://${PUBLIC_IP}/cdn2/cdn3/`);
  const mediaUrl = out.match(/media='([^']+)'/)?.[1];
  const rest = mediaUrl.slice('/api/proxy/p/'.length);
  const slash = rest.indexOf('/');
  assert.match(verifyProxyToken(rest.slice(0, slash)).u, /\/cdn2\/cdn3\/seg-__rrp0__\.m4s$/);
});

test('rewriteDash signs SubNumber, %04X formats and $$ escapes', () => {
  const mpd = [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<MPD type='static' mediaPresentationDuration='PT60S'>",
    `<BaseURL>http://${PUBLIC_IP}/dash/</BaseURL>`,
    '<Period>',
    "<AdaptationSet mimeType='video/mp4'>",
    "<SegmentTemplate timescale='1' media='seg-$SubNumber$-$$-$Number%04X$.m4s'/>",
    "<Representation id='v1' bandwidth='1000000'/>",
    '</AdaptationSet>',
    '</Period>',
    '</MPD>',
  ].join('\n');
  const out = rewriteDash(mpd, `http://${PUBLIC_IP}/dash/manifest.mpd`, {}, {});
  const mediaUrl = out.match(/media='([^']+)'/)?.[1];
  assert.ok(mediaUrl, out);
  const rest = mediaUrl.slice('/api/proxy/p/'.length);
  const slash = rest.indexOf('/');
  const payload = verifyProxyToken(rest.slice(0, slash));
  assert.equal(payload.u, `http://${PUBLIC_IP}/dash/seg-__rrp0__-$-__rrp1__.m4s`);
  // dash.js substitutes $$ -> $ and formats %04X before requesting.
  assert.equal(
    resolvePathProxyTarget(payload, '/dash/seg-3-$-00AB.m4s'),
    `http://${PUBLIC_IP}/dash/seg-3-$-00AB.m4s`,
  );
});

test('rewriteDash rejects mixed or cross-host refs and BaseURLs without crossHost', () => {
  // Cross-host BaseURL is rejected instead of left live for dash.js to fetch.
  const foreignBase = DASH_MPD.replace(`http://${PUBLIC_IP}/dash/`, 'https://cdn.example/dash/');
  assert.throws(
    () => rewriteDash(foreignBase, `http://${PUBLIC_IP}/manifest.mpd`, {}, {}),
    (err) => err.code === 'dash_unsupported' && /cannot be proxied/.test(err.message),
  );

  // A mixed manifest with same-host plus cross-host refs fails as a whole
  // rather than leaving the rejected ref live.
  const mixed = [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<MPD type='static' mediaPresentationDuration='PT60S'>",
    `<BaseURL>http://${PUBLIC_IP}/dash/</BaseURL>`,
    '<Period>',
    "<AdaptationSet mimeType='video/mp4'>",
    "<SegmentTemplate timescale='1' media='seg-$Number$.m4s'/>",
    "<Representation id='v1' bandwidth='1000000'/>",
    '</AdaptationSet>',
    "<AdaptationSet mimeType='audio/mp4'>",
    "<SegmentTemplate timescale='1' media='https://cdn.example/audio-$Number$.m4s'/>",
    "<Representation id='a1' bandwidth='128000'/>",
    '</AdaptationSet>',
    '</Period>',
    '</MPD>',
  ].join('\n');
  assert.throws(
    () => rewriteDash(mixed, `http://${PUBLIC_IP}/dash/manifest.mpd`, {}, {}),
    (err) => err.code === 'dash_unsupported',
  );
  assert.match(
    rewriteDash(mixed, `http://${PUBLIC_IP}/dash/manifest.mpd`, {}, { crossHost: true }),
    /media='\/api\/proxy\/p\/[^']*audio-\$Number\$\.m4s'/,
  );
});

test('rewriteDash manifest-only mode resolves templates to direct URLs and rejects unsafe refs', () => {
  const base = `http://${PUBLIC_IP}/dash/manifest.mpd`;
  const out = rewriteDash(DASH_MPD, base, {}, { manifestOnly: true });
  assert.ok(!out.includes('/api/proxy'), 'manifest-only output never routes through the proxy');
  assert.ok(out.includes(`<BaseURL>http://${PUBLIC_IP}/dash/</BaseURL>`));
  assert.ok(out.includes(`media='http://${PUBLIC_IP}/dash/seg-$Number$.m4s'`));
  assert.ok(out.includes(`initialization='http://${PUBLIC_IP}/dash/init-$RepresentationID$.m4s'`));
  assert.ok(out.includes(`media='http://${PUBLIC_IP}/dash/audio-$Number$.m4s'`));
  assert.ok(out.includes(`initialization='http://${PUBLIC_IP}/dash/audio-init.m4s'`));

  // Public cross-host refs are allowed in manifest-only mode without crossHost.
  const cross = DASH_MPD.replace(`http://${PUBLIC_IP}/dash/`, 'https://cdn.example/dash/');
  const crossOut = rewriteDash(cross, base, {}, { manifestOnly: true });
  assert.ok(crossOut.includes("<BaseURL>https://cdn.example/dash/</BaseURL>"));
  assert.ok(crossOut.includes("media='https://cdn.example/dash/seg-$Number$.m4s'"));
  assert.ok(crossOut.includes("initialization='https://cdn.example/dash/init-$RepresentationID$.m4s'"));

  // Query-bearing BaseURLs stay on the BaseURL and carry into relative init refs;
  // template queries are preserved and XML-escaped.
  const queryMpd = [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<MPD type='static' mediaPresentationDuration='PT60S'>",
    `  <BaseURL>http://${PUBLIC_IP}/dash/?token=base&amp;x=1</BaseURL>`,
    '  <Period>',
    "    <AdaptationSet mimeType='video/mp4'>",
    "      <SegmentTemplate timescale='1' media='seg-$Number$.m4s?token=$Time$&amp;tag=1' initialization='init-$RepresentationID$.m4s'/>",
    "      <Representation id='v1' bandwidth='1000000'/>",
    '    </AdaptationSet>',
    '  </Period>',
    '</MPD>',
  ].join('\n');
  const queryOut = rewriteDash(queryMpd, base, {}, { manifestOnly: true });
  assert.ok(queryOut.includes(`<BaseURL>http://${PUBLIC_IP}/dash/?token=base&amp;x=1</BaseURL>`));
  assert.ok(queryOut.includes(`media='http://${PUBLIC_IP}/dash/seg-$Number$.m4s?token=$Time$&amp;tag=1'`));
  assert.ok(
    queryOut.includes(
      `initialization='http://${PUBLIC_IP}/dash/init-$RepresentationID$.m4s?token=base&amp;x=1'`,
    ),
  );

  for (const bad of [
    DASH_MPD.replace(`http://${PUBLIC_IP}/dash/`, 'http://127.0.0.1/dash/'),
    DASH_MPD.replace(`http://${PUBLIC_IP}/dash/`, 'https://u:p@cdn.example/dash/'),
    DASH_MPD.replace(`http://${PUBLIC_IP}/dash/`, 'ftp://cdn.example/dash/'),
  ]) {
    assert.throws(
      () => rewriteDash(bad, base, {}, { manifestOnly: true }),
      (err) => err.code === 'dash_unsupported' && /cannot be proxied/.test(err.message),
    );
  }
});

test('rewriteDash rejects live, multi-period, DRM and DOCTYPE manifests', () => {
  const base = `http://${PUBLIC_IP}/m.mpd`;
  assert.throws(() => rewriteDash(DASH_MPD.replace("type='static'", "type='dynamic'"), base, {}, {}), /Live\/dynamic/);
  assert.throws(
    () => rewriteDash(DASH_MPD.replace('</Period>', '</Period><Period/>'), base, {}, {}),
    /single-Period/,
  );
  assert.throws(
    () => rewriteDash(DASH_MPD.replace('</AdaptationSet>', '</AdaptationSet><ContentProtection/>'), base, {}, {}),
    /Encrypted/,
  );
  assert.throws(
    () => rewriteDash('<!DOCTYPE MPD [<!ENTITY x "y">]>' + DASH_MPD, base, {}, {}),
    /DOCTYPE/,
  );
  assert.throws(() => rewriteDash('<html>nope</html>', base, {}, {}), /Not a DASH manifest/);
});

test('proxy serves rewritten DASH manifests and resolves segment path requests', async () => {
  const mpdUrl = `http://${PUBLIC_IP}/dash/manifest.mpd`;
  const calls = stubUpstream(({ url }) => {
    if (url.endsWith('/manifest.mpd')) {
      return new Response(DASH_MPD, {
        status: 200,
        headers: { 'Content-Type': 'application/dash+xml' },
      });
    }
    if (url.endsWith('/dash/seg-7.m4s')) {
      return new Response(bytes(9, 8, 7), {
        status: 200,
        headers: { 'Content-Type': 'video/iso.segment', 'Content-Length': '3' },
      });
    }
    return new Response('missing', { status: 404 });
  });
  try {
    clearProxyCache();
    const token = signProxyToken(mpdUrl);
    const res = await requestProxy(token);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /dash\+xml/);
    const mediaUrl = res.text.match(/media=['"](\/api\/proxy\/p\/[^'"]+)['"]/)?.[1];
    assert.ok(mediaUrl, res.text);
    // dash.js substitutes $Number$ before requesting; simulate its request.
    const segUrl = mediaUrl.replace('$Number$', '7');
    const seg = await realFetch(`${baseUrl}${segUrl}`);
    assert.equal(seg.status, 200);
    assert.deepEqual([...Buffer.from(await seg.arrayBuffer())], [9, 8, 7]);
    assert.ok(calls.some((c) => c.url.endsWith('/dash/seg-7.m4s')), JSON.stringify(calls.map((c) => c.url)));
  } finally {
    globalThis.fetch = realFetch;
    clearProxyCache();
  }
});

test('proxy fails DASH manifests whose refs cannot be proxied without crossHost', async () => {
  const foreign = DASH_MPD.replace(`http://${PUBLIC_IP}/dash/`, 'https://cdn.example/dash/');
  const calls = stubUpstream(
    () => new Response(foreign, { status: 200, headers: { 'Content-Type': 'application/dash+xml' } }),
  );
  try {
    const token = signProxyToken(`http://${PUBLIC_IP}/dash/manifest.mpd`);
    const res = await requestProxy(token);
    assert.equal(res.status, 502);
    assert.equal(res.json.error.code, 'dash_unsupported');
    assert.match(res.json.error.message, /cannot be proxied/);
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('manifest-only DASH proxy rewrites refs to direct URLs without download disposition', async () => {
  const calls = stubUpstream(
    ({ method }) =>
      new Response(DASH_MPD, {
        status: 200,
        headers: { 'Content-Type': 'application/dash+xml' },
      }),
  );
  try {
    clearProxyCache();
    const token = signProxyToken(
      `http://${PUBLIC_IP}/dash/manifest.mpd`,
      { Referer: 'https://ref.example.com/' },
      60_000,
      { manifestOnly: true },
    );
    const res = await requestProxy(token, { headers: { Range: 'bytes=0-10' }, extraQuery: '&dl=1' });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^application\/dash\+xml/);
    assert.equal(res.headers.get('cache-control'), 'private, max-age=10');
    assert.equal(res.headers.get('content-disposition'), null);
    assert.ok(!res.text.includes('/api/proxy'));
    assert.ok(res.text.includes(`<BaseURL>http://${PUBLIC_IP}/dash/</BaseURL>`));
    assert.ok(res.text.includes(`media='http://${PUBLIC_IP}/dash/seg-$Number$.m4s'`));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].headers.Range, undefined);
    assert.equal(calls[0].headers.Referer, 'https://ref.example.com/');
  } finally {
    globalThis.fetch = realFetch;
    clearProxyCache();
  }
});

test('proxy rejects mislabelled DASH bodies and oversized manifests', async () => {
  const mpdUrl = `http://${PUBLIC_IP}/dash/bad.mpd`;
  const token = signProxyToken(mpdUrl);

  let calls = stubUpstream(
    () => new Response(bytes(1, 2, 3), { status: 200, headers: { 'Content-Type': 'video/mp4' } }),
  );
  try {
    const res = await requestProxy(token);
    assert.equal(res.status, 502);
    assert.equal(res.json.error.code, 'not_dash');
    assert.equal(res.json.error.message, 'Expected a DASH manifest but got video data.');
  } finally {
    globalThis.fetch = realFetch;
  }

  calls = stubUpstream(
    () =>
      new Response(DASH_MPD, {
        status: 200,
        headers: { 'Content-Type': 'application/dash+xml', 'Content-Length': String(9 * 1024 * 1024) },
      }),
  );
  try {
    const res = await requestProxy(token);
    assert.equal(res.status, 502);
    assert.equal(res.json.error.code, 'manifest_too_large');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('subtitle-only tokens serve sanitized WebVTT, convert SRT, and reject media/path use', async () => {
  const { srtToVtt, sanitizeVtt } = await import('../server/proxy.js');
  assert.match(srtToVtt('1\n00:00:01,000 --> 00:00:02,500\n<b>Hello</b> & bye\n'), /WEBVTT\n\n00:00:01\.000 --> 00:00:02\.500\nHello & bye/);
  assert.equal(srtToVtt('no cues here'), null);
  assert.match(sanitizeVtt('<script>x</script>\n00:00:01.000 --> 00:00:02.000\nHi'), /^WEBVTT/);
  assert.doesNotMatch(sanitizeVtt('<script>x</script>'), /<script>/);

  const subToken = signProxyToken('https://93.184.216.34/en.vtt', {}, config.proxyTokenTtlMs, { crossHost: true, subtitleOnly: true });
  const payload = verifyProxyToken(subToken);
  assert.equal(payload.s, true);
  assert.equal(payload.m, false);

  // The path-proxy route rejects subtitle-only tokens outright.
  const pathRes = await realFetch(`${baseUrl}/api/proxy/p/${subToken}/en.vtt`);
  await pathRes.text();
  assert.equal(pathRes.status, 403);

  stubUpstream(async () => new Response('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<script>alert(1)</'+'script>Hi\n', {
    status: 200,
    headers: { 'Content-Type': 'text/vtt' },
  }));
  const ok = await realFetch(`${baseUrl}/api/proxy?t=${subToken}`);
  const body = await ok.text();
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('content-type') || '', /text\/vtt/);
  assert.doesNotMatch(body, /<script>/);
  assert.match(body, /Hi/);

  // An SRT upstream behind a subtitle-only token is converted to WebVTT.
  const srtToken = signProxyToken('https://93.184.216.34/fr.srt', {}, config.proxyTokenTtlMs, { crossHost: true, subtitleOnly: true });
  stubUpstream(async () => new Response('1\n00:00:03,000 --> 00:00:04,000\nBonjour\n', {
    status: 200,
    headers: { 'Content-Type': 'application/x-subrip' },
  }));
  const srtRes = await realFetch(`${baseUrl}/api/proxy?t=${srtToken}`);
  const srtBody = await srtRes.text();
  assert.equal(srtRes.status, 200);
  assert.match(srtBody, /WEBVTT[\s\S]*Bonjour/);
});

test('fetchWithDispatcher pairs a pinned undici dispatcher with the matching runtime fetch and keeps test stubs', async () => {
  const local = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('pinned-ok');
  });
  await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${local.address().port}/ping`;
  try {
    globalThis.fetch = realFetch;
    const dispatcher = await pinnedDispatcherFor(['127.0.0.1']);
    assert.ok(dispatcher, 'undici Agent should load');
    const res = await fetchWithDispatcher(url, { dispatcher });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'pinned-ok');

    // A suite-provided fetch stub (non-native function) must still win over undici's fetch.
    let stubCalls = 0;
    globalThis.fetch = async (target, init) => {
      stubCalls += 1;
      assert.equal(target, url);
      assert.equal(init.dispatcher, dispatcher);
      return new Response('stub-ok', { status: 200 });
    };
    const stubRes = await fetchWithDispatcher(url, { dispatcher });
    assert.equal(await stubRes.text(), 'stub-ok');
    assert.equal(stubCalls, 1);
  } finally {
    globalThis.fetch = realFetch;
    closePinnedAgents();
    await new Promise((resolve) => local.close(resolve));
  }
});
