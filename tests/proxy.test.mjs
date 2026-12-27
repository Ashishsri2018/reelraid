import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

// Config is resolved on first import, so point it at a scratch dir before loading server modules.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'reelraid-proxy-test-'));
process.env.DATA_DIR = scratch;
process.env.SECRET = 'unit-test-secret';
process.env.ADMIN_TOKEN = 'unit-test-admin';
process.env.TMDB_API_KEY = '';
process.env.TMDB_READ_TOKEN = '';
process.env.PROXY_ALLOW_HOSTS = '';

const { isBlockedAddress, assertPublicUrl, rewriteManifest, proxyHandler } = await import('../server/proxy.js');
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

async function requestProxy(token, { method = 'GET', headers = {} } = {}) {
  const query = token === undefined ? '' : `?t=${encodeURIComponent(token)}`;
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

  // A token signed with a different secret is rejected.
  const forgedBody = Buffer.from(
    JSON.stringify({ u: `https://${PUBLIC_IP}/movie.mp4`, h: {}, exp: Date.now() + 60_000 }),
  ).toString('base64url');
  assert.equal(verifyProxyToken(`${forgedBody}.${sig}`), null);

  const expired = signProxyToken(`https://${PUBLIC_IP}/movie.mp4`, {}, -1000);
  assert.equal(verifyProxyToken(expired), null);
});

/* ------------------------------------------------------------------ */
/* HLS manifest rewriting                                              */
/* ------------------------------------------------------------------ */

test('rewriteManifest signs same-site URIs and leaves private, cross-site and data URIs untouched', () => {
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
    'http://127.0.0.1/secret.ts',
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
  assert.equal(lines[12], 'http://127.0.0.1/secret.ts');
  assert.equal(lines[14], 'data:text/plain;base64,AAAA');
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
    assert.equal(ranged.headers.get('cache-control'), 'public, max-age=3600');
    assert.equal(ranged.headers.get('access-control-allow-origin'), '*');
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
    assert.equal(top.headers.get('access-control-allow-origin'), '*');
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
    assert.equal(seg.headers.get('access-control-allow-origin'), '*');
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
