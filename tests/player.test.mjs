import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DIRECT_CONSENT_KEY,
  PROGRESS_SAVE_MS,
  classifyDashError,
  directPlaybackUrl,
  downloadFileName,
  downloadFileTarget,
  fallbackTransportAfter,
  isCodecFailureReason,
  isSafeMediaUrl,
  loadDashLibrary,
  loadHlsLibrary,
  externalSubtitleTracks,
  manifestPlaybackUrl,
  mediaErrorMessage,
  needsDirectConsent,
  sourceCodecsSupported,
  resolvePendingConsent,
  safeDirectUrl,
  saverCapLevel,
  saverProfile,
  shouldFallbackToProxy,
  sourcePlaybackUrl,
  sourceTransport,
} from '../public/js/player.js';

const directSource = {
  id: 'p:0',
  mode: 'direct',
  kind: 'mp4',
  url: '/api/proxy?t=signed-token',
  directUrl: 'https://cdn.example/movie.mp4',
};

const manifestSource = {
  id: 'p:hls',
  mode: 'direct',
  kind: 'hls',
  url: '/api/proxy?t=fulltoken.sig1',
  directUrl: 'https://cdn.example/master.m3u8',
  manifestProxyUrl: '/api/proxy?t=manifesttoken.sig2',
};

const headerManifestSource = {
  id: 'p:dash',
  mode: 'direct',
  kind: 'dash',
  url: '/api/proxy?t=fulltoken.sig3',
  manifestProxyUrl: '/api/proxy?t=manifesttoken.sig4',
};

/* ------------------------------------------------------------------ */
/* Direct playback consent and fallback helpers                        */
/* ------------------------------------------------------------------ */

test('directPlaybackUrl accepts only safe, separate direct URLs on direct sources', () => {
  assert.equal(directPlaybackUrl(directSource), 'https://cdn.example/movie.mp4');
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: 'https://cdn.example/stream.webm' }), 'https://cdn.example/stream.webm');
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: 'javascript:alert(1)' }), '');
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: 'data:video/mp4;base64,AAAA' }), '');
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: '/same-origin.mp4' }), ''); // relative rejected (strict policy)
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: directSource.url }), '');
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: '//cdn.example/movie.mp4' }), ''); // protocol-relative rejected
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: 'http://cdn.example/movie.mp4' }), ''); // public http rejected
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: 'https://127.0.0.1/movie.mp4' }), ''); // private literal rejected
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: 'https://user:pass@cdn.example/movie.mp4' }), ''); // credentials rejected
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: 'blob:xyz' }), ''); // blob rejected for direct
  assert.equal(safeDirectUrl('https://cdn.example/movie.mp4'), 'https://cdn.example/movie.mp4');
  assert.equal(safeDirectUrl('http://localhost:9000/movie.mp4'), 'http://localhost:9000/movie.mp4'); // loopback http dev only
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: '' }), '');
  assert.equal(directPlaybackUrl({ mode: 'direct', url: '/api/proxy?t=x' }), '');
  assert.equal(directPlaybackUrl({ ...directSource, mode: 'embed' }), '');
  assert.equal(directPlaybackUrl(null), '');
  assert.equal(isSafeMediaUrl('https://cdn.example/a.mp4'), true);
  assert.equal(isSafeMediaUrl('vbscript:msgbox(1)'), false);
  // Control/space-prefixed or tab-split schemes must not slip past as relative (L28).
  assert.equal(isSafeMediaUrl(' javascript:alert(1)'), false);
  assert.equal(isSafeMediaUrl('\tjavascript:alert(1)'), false);
  assert.equal(isSafeMediaUrl('java\tscript:alert(1)'), false);
  assert.equal(isSafeMediaUrl(' data:text/html,x'), false);
  assert.equal(isSafeMediaUrl('blob:https://example.com/1'), true);
});

test('safeDirectUrl blocks private/loopback IPv4/IPv6 and NAT64/mapped ranges without false-positive hostnames', () => {
  // Public hostnames that merely start with fc/fd/fe8 must stay allowed.
  for (const url of [
    'https://fcdn.example.com/movie.mp4',
    'https://fdn.example.com/movie.mp4',
    'https://fe8.example.com/movie.mp4',
    'https://8.8.8.8/movie.mp4',
    'https://[2606:4700:4700::1111]/movie.mp4',
    'https://[2002:808:808::1]/movie.mp4',
  ]) {
    assert.notEqual(safeDirectUrl(url), '', url);
  }
  for (const url of [
    'https://127.0.0.1/movie.mp4',
    'https://0.0.0.0/movie.mp4',
    'https://10.1.2.3/movie.mp4',
    'https://172.16.0.1/movie.mp4',
    'https://192.168.1.5/movie.mp4',
    'https://169.254.169.254/movie.mp4',
    'https://100.64.0.1/movie.mp4',
    'https://224.0.0.1/movie.mp4',
    'https://[::]/movie.mp4',
    'https://[::1]/movie.mp4',
    'https://[fc00::1]/movie.mp4',
    'https://[fd12:3456::1]/movie.mp4',
    'https://[fe80::1]/movie.mp4',
    'https://[fec0::1]/movie.mp4',
    'https://[ff02::1]/movie.mp4',
    'https://[::ffff:127.0.0.1]/movie.mp4',
    'https://[::ffff:10.0.0.1]/movie.mp4',
    'https://[::ffff:8.8.8.8]/movie.mp4',
    'https://[64:ff9b::808:808]/movie.mp4',
    'https://[64:ff9b:1::1]/movie.mp4',
    'https://[2002:7f00:0001::1]/movie.mp4',
  ]) {
    assert.equal(safeDirectUrl(url), '', url);
  }
  // Loopback http remains a literal-loopback dev-only exception.
  assert.equal(safeDirectUrl('http://[::1]:9000/movie.mp4'), 'http://[::1]:9000/movie.mp4');
  assert.equal(safeDirectUrl('http://localhost.:9000/movie.mp4'), 'http://localhost.:9000/movie.mp4');
  assert.equal(safeDirectUrl('http://[::ffff:127.0.0.1]/movie.mp4'), '');
  assert.equal(safeDirectUrl('http://192.168.1.5/movie.mp4'), '');
});

test('mediaErrorMessage and isCodecFailureReason distinguish codec failures from transport failures', () => {
  assert.equal(mediaErrorMessage(3), 'format not supported');
  assert.equal(mediaErrorMessage(4), 'source unreachable');
  assert.equal(mediaErrorMessage(2), 'source unreachable');
  assert.equal(mediaErrorMessage(undefined), 'source unreachable');
  for (const reason of [
    'codec not supported by this browser',
    'format not supported',
    'DASH format not supported',
    'HLS is not supported in this browser',
    'DASH is not supported in this browser',
  ]) {
    assert.equal(isCodecFailureReason(reason), true, reason);
  }
  for (const reason of ['source unreachable', 'stream stalled', 'HLS network errors', '', null]) {
    assert.equal(isCodecFailureReason(reason), false, String(reason));
  }
});

test('downloadFileTarget exposes only single-file direct sources and adds dl=1 to proxy URLs', () => {
  assert.deepEqual(downloadFileTarget(directSource), { href: '/api/proxy?t=signed-token&dl=1', ext: 'mp4' });
  assert.deepEqual(downloadFileTarget({ ...directSource, kind: 'webm' }), {
    href: '/api/proxy?t=signed-token&dl=1',
    ext: 'webm',
  });
  assert.deepEqual(downloadFileTarget({ ...directSource, kind: 'mkv' }), {
    href: '/api/proxy?t=signed-token&dl=1',
    ext: 'mkv',
  });
  assert.deepEqual(downloadFileTarget({ ...directSource, kind: 'mov' }), {
    href: '/api/proxy?t=signed-token&dl=1',
    ext: 'mov',
  });
  assert.equal(downloadFileTarget({ ...directSource, kind: 'dash' }), null);
  assert.equal(downloadFileTarget({ ...directSource, kind: 'hls' }), null);
  assert.equal(downloadFileTarget({ ...directSource, mode: 'embed', kind: 'embed' }), null);
  assert.equal(downloadFileTarget({ ...directSource, kind: '' }), null);
  assert.equal(downloadFileTarget({ ...directSource, url: 'javascript:alert(1)' }), null);
  assert.equal(downloadFileTarget({ ...directSource, url: '' }), null);
  assert.equal(downloadFileTarget(null), null);
  // Non-proxy URLs pass through unchanged (the watch view only adds dl/fn to signed proxy URLs).
  assert.deepEqual(downloadFileTarget({ ...directSource, url: 'https://cdn.example/movie.mp4' }), {
    href: 'https://cdn.example/movie.mp4',
    ext: 'mp4',
  });
});

test('downloadFileName builds safe movie and episode filenames', () => {
  assert.equal(
    downloadFileName({ title: 'Show: Part 1/2?', season: 1, episode: 5, ext: 'mp4' }),
    'Show Part 1 2 S01E05.mp4',
  );
  assert.equal(downloadFileName({ title: 'My Film', year: 2024, ext: 'mkv' }), 'My Film (2024).mkv');
  assert.equal(downloadFileName({ title: '   ', ext: 'webm' }), 'download.webm');
  assert.equal(downloadFileName({ title: 'Trailing...', ext: 'mp4' }), 'Trailing.mp4');
  assert.equal(downloadFileName({ title: 'Padding', season: 12, episode: 3, ext: 'mp4' }), 'Padding S12E03.mp4');
});

test('sourcePlaybackUrl uses directUrl only after approval and never after fallback', () => {
  assert.equal(DIRECT_CONSENT_KEY, 'rr_direct_consent_v1');
  assert.equal(sourcePlaybackUrl(directSource), directSource.url);
  assert.equal(sourcePlaybackUrl(directSource, { consent: '' }), directSource.url);
  assert.equal(sourcePlaybackUrl(directSource, { consent: 'deny' }), directSource.url);
  assert.equal(sourcePlaybackUrl(directSource, { consent: 'allow' }), directSource.directUrl);
  assert.equal(
    sourcePlaybackUrl(directSource, { consent: 'allow', proxyFallback: true }),
    directSource.url,
  );
  // Invalid directUrl and embed sources always stay on url.
  assert.equal(
    sourcePlaybackUrl({ ...directSource, directUrl: 'javascript:alert(1)' }, { consent: 'allow' }),
    directSource.url,
  );
  assert.equal(
    sourcePlaybackUrl({ ...directSource, mode: 'embed' }, { consent: 'allow' }),
    directSource.url,
  );
  // Missing/invalid url falls back to empty rather than throwing.
  assert.equal(sourcePlaybackUrl({ mode: 'direct', directUrl: directSource.directUrl }, { consent: 'deny' }), '');
  assert.equal(sourcePlaybackUrl(null, { consent: 'allow' }), '');
});

test('manifestPlaybackUrl accepts only distinct signed proxy URLs on HLS/DASH sources', () => {
  assert.equal(manifestPlaybackUrl(manifestSource), manifestSource.manifestProxyUrl);
  assert.equal(manifestPlaybackUrl(headerManifestSource), headerManifestSource.manifestProxyUrl);
  assert.equal(manifestPlaybackUrl({ ...manifestSource, kind: 'mp4' }), '');
  assert.equal(manifestPlaybackUrl({ ...manifestSource, kind: 'mkv' }), '');
  assert.equal(manifestPlaybackUrl({ ...manifestSource, mode: 'embed' }), '');
  assert.equal(manifestPlaybackUrl({ ...manifestSource, manifestProxyUrl: manifestSource.url }), '');
  // Long signed tokens (large upstream URLs/headers) up to the raised proxy URL cap are accepted.
  const longTokenUrl = `/api/proxy?t=${'a'.repeat(9000)}.sig`;
  assert.equal(
    manifestPlaybackUrl({ ...manifestSource, manifestProxyUrl: longTokenUrl }),
    longTokenUrl,
  );
  for (const bad of [
    'https://evil.example/api/proxy?t=abc.sig',
    '/api/other?t=abc.sig',
    '/api/proxy?t=abc',
    '/api/proxy?t=abc.sig&x=1',
    '/api/proxy?t=a.b.c',
    '/api/proxy?t=bad token.sig',
    ' /api/proxy?t=abc.sig',
    `/api/proxy?t=${'a'.repeat(32768)}.sig`,
    123,
    null,
    '',
  ]) {
    assert.equal(
      manifestPlaybackUrl({ ...manifestSource, manifestProxyUrl: bad }),
      '',
      String(bad).slice(0, 40),
    );
  }
  assert.equal(manifestPlaybackUrl(null), '');
});

test('sourceTransport follows the direct -> manifest-only -> full proxy chain', () => {
  // Pending direct consent keeps a direct-capable source on the full proxy until allowed.
  assert.equal(sourceTransport(manifestSource), 'proxy');
  assert.equal(sourceTransport(manifestSource, { consent: '' }), 'proxy');
  assert.equal(sourceTransport(manifestSource, { consent: 'deny' }), 'proxy');
  assert.equal(sourceTransport(manifestSource, { consent: 'allow' }), 'direct');
  assert.equal(sourceTransport(manifestSource, { consent: 'allow', manifestFallback: true }), 'manifest');
  assert.equal(
    sourceTransport(manifestSource, { consent: 'allow', manifestFallback: true, proxyFallback: true }),
    'proxy',
  );
  assert.equal(sourceTransport(manifestSource, { consent: 'allow', proxyFallback: true }), 'proxy');
  assert.equal(sourceTransport(manifestSource, { consent: 'deny', manifestFallback: true }), 'proxy');

  // Header-bearing HLS/DASH (no directUrl) starts with manifest-only unless consent is denied.
  assert.equal(sourceTransport(headerManifestSource), 'manifest');
  assert.equal(sourceTransport(headerManifestSource, { consent: 'allow' }), 'manifest');
  assert.equal(sourceTransport(headerManifestSource, { consent: 'deny' }), 'proxy');
  assert.equal(sourceTransport(headerManifestSource, { manifestFallback: true }), 'manifest');
  assert.equal(sourceTransport(headerManifestSource, { proxyFallback: true }), 'proxy');
  assert.equal(sourceTransport(headerManifestSource, { consent: 'deny', proxyFallback: true }), 'proxy');

  // Invalid manifest URL falls back to the full proxy for header-bearing sources.
  assert.equal(sourceTransport({ ...headerManifestSource, manifestProxyUrl: 'https://evil.example/x' }), 'proxy');

  // Non-manifest kinds ignore manifestProxyUrl.
  assert.equal(sourceTransport({ ...manifestSource, kind: 'mp4' }, { consent: 'allow' }), 'direct');
  assert.equal(sourceTransport({ ...manifestSource, kind: 'mp4' }, { consent: '' }), 'proxy');
  assert.equal(
    sourceTransport({ ...manifestSource, kind: 'mp4' }, { consent: 'allow', manifestFallback: true }),
    'proxy',
  );

  // Embeds and malformed sources have no managed transport.
  assert.equal(sourceTransport({ ...manifestSource, mode: 'embed' }), '');
  assert.equal(sourceTransport(null), '');
  assert.equal(
    sourceTransport({ mode: 'direct', kind: 'hls', directUrl: manifestSource.directUrl }, { consent: 'deny' }),
    '',
  );
});

test('fallbackTransportAfter advances one transport at a time', () => {
  assert.equal(fallbackTransportAfter(manifestSource, 'direct', { consent: 'allow' }), 'manifest');
  assert.equal(
    fallbackTransportAfter(manifestSource, 'direct', { consent: 'allow', manifestFallback: true }),
    'proxy',
  );
  assert.equal(
    fallbackTransportAfter(manifestSource, 'manifest', { consent: 'allow', manifestFallback: true }),
    'proxy',
  );
  assert.equal(
    fallbackTransportAfter(manifestSource, 'manifest', {
      consent: 'allow',
      manifestFallback: true,
      proxyFallback: true,
    }),
    '',
  );
  assert.equal(fallbackTransportAfter(manifestSource, 'proxy', { consent: 'allow' }), '');
  assert.equal(fallbackTransportAfter(manifestSource, 'direct', { consent: 'allow', proxyFallback: true }), '');
  assert.equal(fallbackTransportAfter(manifestSource, 'direct', { consent: 'deny' }), '');
  assert.equal(fallbackTransportAfter(manifestSource, 'direct', { consent: '' }), '');
  assert.equal(fallbackTransportAfter({ ...manifestSource, kind: 'mp4' }, 'direct', { consent: 'allow' }), 'proxy');
  assert.equal(fallbackTransportAfter(headerManifestSource, 'manifest', {}), 'proxy');
  assert.equal(fallbackTransportAfter(headerManifestSource, 'manifest', { consent: 'deny' }), '');
  assert.equal(fallbackTransportAfter(headerManifestSource, 'direct', { consent: 'allow' }), '');
  assert.equal(fallbackTransportAfter({ ...manifestSource, url: '' }, 'direct', { consent: 'allow' }), '');
  assert.equal(fallbackTransportAfter({ ...manifestSource, kind: 'mp4' }, 'manifest', { consent: 'allow' }), '');
  assert.equal(fallbackTransportAfter(null, 'direct', { consent: 'allow' }), '');
  assert.equal(fallbackTransportAfter({ ...manifestSource, mode: 'embed' }, 'direct', { consent: 'allow' }), '');
});

test('sourcePlaybackUrl resolves each manifest-only transport step', () => {
  assert.equal(sourcePlaybackUrl(manifestSource, { consent: 'allow' }), manifestSource.directUrl);
  assert.equal(
    sourcePlaybackUrl(manifestSource, { consent: 'allow', manifestFallback: true }),
    manifestSource.manifestProxyUrl,
  );
  assert.equal(
    sourcePlaybackUrl(manifestSource, { consent: 'allow', manifestFallback: true, proxyFallback: true }),
    manifestSource.url,
  );
  assert.equal(sourcePlaybackUrl(headerManifestSource), headerManifestSource.manifestProxyUrl);
  assert.equal(sourcePlaybackUrl(headerManifestSource, { consent: 'deny' }), headerManifestSource.url);
  assert.equal(
    sourcePlaybackUrl(headerManifestSource, { proxyFallback: true }),
    headerManifestSource.url,
  );
  // Invalid manifestProxyUrl is ignored.
  assert.equal(
    sourcePlaybackUrl({ ...headerManifestSource, manifestProxyUrl: 'https://evil.example/m.m3u8' }),
    headerManifestSource.url,
  );
});

test('needsDirectConsent requires an explicit choice for sources with a directUrl', () => {
  assert.equal(needsDirectConsent(directSource), true);
  assert.equal(needsDirectConsent(directSource, ''), true);
  assert.equal(needsDirectConsent(directSource, 'allow'), false);
  assert.equal(needsDirectConsent(directSource, 'deny'), false);
  assert.equal(needsDirectConsent({ ...directSource, directUrl: '' }), false);
  assert.equal(needsDirectConsent({ ...directSource, directUrl: 'javascript:alert(1)' }), false);
  assert.equal(needsDirectConsent({ ...directSource, mode: 'embed' }), false);
  assert.equal(needsDirectConsent({ mode: 'direct', url: directSource.url }), false);
  assert.equal(needsDirectConsent(null), false);
});

test('shouldFallbackToProxy covers one approved direct attempt per source', () => {
  assert.equal(shouldFallbackToProxy(directSource), false);
  assert.equal(shouldFallbackToProxy(directSource, { consent: 'deny' }), false);
  assert.equal(shouldFallbackToProxy(directSource, { consent: 'allow' }), true);
  assert.equal(shouldFallbackToProxy(directSource, { consent: 'allow', proxyFallback: true }), false);
  assert.equal(
    shouldFallbackToProxy({ ...directSource, directUrl: 'javascript:alert(1)' }, { consent: 'allow' }),
    false,
  );
  assert.equal(
    shouldFallbackToProxy({ ...directSource, mode: 'embed' }, { consent: 'allow' }),
    false,
  );
  assert.equal(shouldFallbackToProxy({ ...directSource, url: '' }, { consent: 'allow' }), false);
  assert.equal(shouldFallbackToProxy({ mode: 'direct', url: directSource.url }, { consent: 'allow' }), false);
  assert.equal(shouldFallbackToProxy(null, { consent: 'allow' }), false);
});

test('resolvePendingConsent resolves by identity despite index shifts and drops removed sources', () => {
  const a = { id: 'a' };
  const b = { id: 'b' };
  const c = { id: 'c' };
  // Pending for c at old index 2; after removing a, c is now at index 1.
  const resolved = resolvePendingConsent({ source: c, index: 2, auto: true, manual: false }, [b, c]);
  assert.equal(resolved.index, 1);
  assert.equal(resolved.source, c);
  assert.equal(resolved.auto, true);
  // Removed source resolves to null (never load a shifted neighbor).
  assert.equal(resolvePendingConsent({ source: a, index: 0 }, [b, c]), null);
  assert.equal(resolvePendingConsent(null, [a]), null);
  assert.equal(resolvePendingConsent({ index: 5 }, [a]), null);
  // Legacy index-only pending still resolves when in range.
  assert.equal(resolvePendingConsent({ index: 1, auto: false }, [a, b]).source, b);
});

test('transport vs non-transport failure wording stays retryable (fallback provenance is activeTransport)', () => {
  // shouldFallbackToProxy itself is provenance-agnostic; the player tracks the
  // current load's transport in activeTransport and advances one step at a time
  // through fallbackTransportAfter. Guard both pieces of that contract:
  assert.equal(shouldFallbackToProxy(directSource, { consent: 'allow' }), true);
  assert.equal(shouldFallbackToProxy(directSource, { consent: 'allow', proxyFallback: true }), false);
  // A source already on its proxy attempt (proxyFallback set) never re-fires.
  assert.equal(sourcePlaybackUrl(directSource, { consent: 'allow', proxyFallback: true }), directSource.url);
});

/* ------------------------------------------------------------------ */
/* Battery / data saver + lazy hls.js                                  */
/* ------------------------------------------------------------------ */

test('progress saves are throttled to 30s (radio can idle between saves)', () => {
  assert.equal(PROGRESS_SAVE_MS, 30000);
});

test('saverProfile caps quality and skips autoplay on saver signals only', () => {
  assert.deepEqual(saverProfile(undefined), { capHeight: 0, skipAutoplay: false, reason: '' });
  assert.deepEqual(saverProfile({}), { capHeight: 0, skipAutoplay: false, reason: '' });
  assert.deepEqual(saverProfile({ connection: {} }), { capHeight: 0, skipAutoplay: false, reason: '' });
  assert.deepEqual(saverProfile({ connection: { effectiveType: '4g' } }), {
    capHeight: 0,
    skipAutoplay: false,
    reason: '',
  });
  assert.deepEqual(saverProfile({ connection: { saveData: true, effectiveType: '4g' } }), {
    capHeight: 480,
    skipAutoplay: true,
    reason: 'save-data',
  });
  assert.deepEqual(saverProfile({ connection: { effectiveType: '2g' } }), {
    capHeight: 360,
    skipAutoplay: true,
    reason: '2g',
  });
  assert.deepEqual(saverProfile({ connection: { effectiveType: '3G' } }), {
    capHeight: 720,
    skipAutoplay: false,
    reason: '3g',
  });
});

test('saverCapLevel picks highest level <= cap or lowest available level above cap', () => {
  assert.equal(saverCapLevel([], 720), -1);
  assert.equal(saverCapLevel(null, 720), -1);
  assert.equal(saverCapLevel([{ height: 1080 }, { height: 720 }, { height: 480 }], 720), 1);
  assert.equal(saverCapLevel([{ height: 480 }, { height: 1080 }, { height: 720 }], 720), 2);
  assert.equal(saverCapLevel([{ height: 1080 }, { height: 720 }], 480), 1);
  assert.equal(saverCapLevel([{ height: 1080 }, { height: 720 }], 0), -1);
  assert.equal(
    saverCapLevel([{ height: 0, bitrate: 5000 }, { height: 0, bitrate: 2000 }], 480),
    1,
  );
  assert.equal(saverCapLevel([{}], 480), 0);
  // Unordered renditions: highest eligible is chosen by height, not index.
  assert.equal(
    saverCapLevel([{ height: 360 }, { height: 1080 }, { height: 720 }, { height: 480 }], 720),
    2,
  );
});

function fakeWindowWithScript(behavior) {
  const scripts = [];
  const win = {
    Hls: undefined,
    document: {
      createElement: (tag) => {
        const listeners = new Map();
        const script = {
          tag,
          src: '',
          defer: false,
          removed: false,
          parentNode: null,
          addEventListener: (type, fn) => {
            listeners.set(type, fn);
          },
          removeEventListener: (type, fn) => {
            if (listeners.get(type) === fn) listeners.delete(type);
          },
          fire: (type) => listeners.get(type)?.(),
          listenerCount: () => listeners.size,
          remove: () => {
            script.removed = true;
            script.parentNode = null;
          },
        };
        scripts.push(script);
        return script;
      },
      head: {
        appendChild: (script) => {
          script.parentNode = {
            removeChild: () => {
              script.removed = true;
              script.parentNode = null;
            },
          };
          behavior(script);
        },
      },
      documentElement: { appendChild: () => {} },
    },
  };
  return { win, scripts };
}

test('loadHlsLibrary: cached ctor, shared in-flight load, null on error', async () => {
  // Already loaded: resolves immediately without injecting a script tag.
  const readyCtor = function ReadyHls() {};
  const ready = fakeWindowWithScript(() => {});
  ready.win.Hls = readyCtor;
  assert.equal(await loadHlsLibrary(ready.win), readyCtor);
  assert.equal(ready.scripts.length, 0);

  // Fresh window: one script tag, shared promise, resolves ctor on load.
  const fresh = fakeWindowWithScript(() => {});
  const p1 = loadHlsLibrary(fresh.win);
  const p2 = loadHlsLibrary(fresh.win);
  assert.equal(p1, p2, 'concurrent callers share the in-flight promise');
  assert.equal(fresh.scripts.length, 1);
  assert.equal(fresh.scripts[0].src, '/vendor/hls.min.js');
  const ctor = function FakeHls() {};
  fresh.win.Hls = ctor;
  fresh.scripts[0].fire('load');
  assert.equal(await p1, ctor);

  // No DOM: resolves null instead of throwing.
  assert.equal(await loadHlsLibrary({}), null);
  assert.equal(await loadHlsLibrary(undefined), null);
});

test('loadHlsLibrary resolves null without a DOM', async () => {
  assert.equal(await loadHlsLibrary({}), null);
  assert.equal(await loadHlsLibrary(undefined), null);
});

test('loadHlsLibrary clears failed loads, removes scripts/listeners and retries', async () => {
  // Load event without a global resolves null, removes script/listeners and clears cache.
  const missing = fakeWindowWithScript(() => {});
  const pMissing = loadHlsLibrary(missing.win);
  missing.scripts[0].fire('load');
  assert.equal(await pMissing, null);
  assert.equal(missing.scripts[0].removed, true);
  assert.equal(missing.scripts[0].listenerCount(), 0);
  const retry = loadHlsLibrary(missing.win);
  assert.notEqual(retry, pMissing);
  assert.equal(missing.scripts.length, 2);
  const ctor = function RetryHls() {};
  missing.win.Hls = ctor;
  missing.scripts[1].fire('load');
  assert.equal(await retry, ctor);
  assert.equal(missing.scripts[1].removed, false);

  // Script error cleans up and allows a later retry.
  const failing = fakeWindowWithScript(() => {});
  const pErr = loadHlsLibrary(failing.win);
  failing.scripts[0].fire('error');
  assert.equal(await pErr, null);
  assert.equal(failing.scripts[0].removed, true);
  assert.equal(failing.scripts[0].listenerCount(), 0);
  const again = loadHlsLibrary(failing.win);
  assert.equal(failing.scripts.length, 2);
  failing.scripts[1].fire('error');
  assert.equal(await again, null);

  // Loader caches are per window.
  const a = fakeWindowWithScript(() => {});
  const b = fakeWindowWithScript(() => {});
  const pa = loadHlsLibrary(a.win);
  const pb = loadHlsLibrary(b.win);
  assert.notEqual(pa, pb);
  assert.equal(a.scripts.length, 1);
  assert.equal(b.scripts.length, 1);
  const ctorA = function HlsA() {};
  const ctorB = function HlsB() {};
  a.win.Hls = ctorA;
  b.win.Hls = ctorB;
  a.scripts[0].fire('load');
  b.scripts[0].fire('load');
  assert.equal(await pa, ctorA);
  assert.equal(await pb, ctorB);
});

test('loadHlsLibrary times out after 15s and cleans up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stalled = fakeWindowWithScript(() => {});
  const pending = loadHlsLibrary(stalled.win);
  t.mock.timers.tick(15000);
  assert.equal(await pending, null);
  assert.equal(stalled.scripts[0].removed, true);
  assert.equal(stalled.scripts[0].listenerCount(), 0);
  // Cache was cleared so a subsequent source switch can retry.
  const retry = loadHlsLibrary(stalled.win);
  assert.equal(stalled.scripts.length, 2);
  const ctor = function LateHls() {};
  stalled.win.Hls = ctor;
  stalled.scripts[1].fire('load');
  assert.equal(await retry, ctor);
});

/* ------------------------------------------------------------------ */
/* Codec capability gate + lazy dash.js                                 */
/* ------------------------------------------------------------------ */

function fakeEnv({ canPlay = () => '', isTypeSupported = () => false } = {}) {
  return {
    canPlayType: canPlay,
    video: { canPlayType: canPlay },
    mediaSource: { isTypeSupported },
  };
}

test('sourceCodecsSupported passes sources without metadata (previous behaviour)', () => {
  assert.equal(sourceCodecsSupported({ kind: 'mp4' }), true);
  assert.equal(sourceCodecsSupported({ kind: 'mp4', codecs: null }), true);
  assert.equal(sourceCodecsSupported(null), true);
  assert.equal(sourceCodecsSupported({ codecs: { video: [], audio: [] } }), true);
});

test('sourceCodecsSupported accepts when any video (and audio, if present) is decodable', () => {
  const env = fakeEnv({
    canPlay: (mime) => (mime.includes('avc1') || mime.includes('mp4a') ? 'probably' : ''),
    isTypeSupported: (mime) => mime.includes('avc1') || mime.includes('mp4a'),
  });
  const h264 = {
    kind: 'mp4',
    codecs: { video: [{ name: 'h264', tag: 'avc1.640028' }], audio: [{ name: 'aac', tag: 'mp4a.40.2' }] },
  };
  assert.equal(sourceCodecsSupported(h264, env), true);

  // Multi-track: HEVC alone unsupported, but the H.264 track saves the source.
  const multi = {
    kind: 'mp4',
    codecs: {
      video: [
        { name: 'hevc', tag: 'hev1.1.6.L120.B0' },
        { name: 'h264', tag: 'avc1.640028' },
      ],
      audio: [{ name: 'eac3', tag: 'ec-3' }],
    },
  };
  const envMulti = fakeEnv({
    canPlay: (mime) => (mime.includes('avc1') ? 'probably' : ''),
    isTypeSupported: (mime) => mime.includes('avc1') || mime.includes('ec-3'),
  });
  assert.equal(sourceCodecsSupported(multi, envMulti), true);
});

test('sourceCodecsSupported rejects HEVC/AC-3-only sources when the browser lacks them', () => {
  const hevcOnly = {
    kind: 'mp4',
    codecs: { video: [{ name: 'hevc', tag: 'hev1.1.6.L120.B0' }], audio: [{ name: 'aac', tag: 'mp4a.40.2' }] },
  };
  const noHevc = fakeEnv({
    canPlay: (mime) => (!mime.includes('hev1') && mime.includes('mp4a') ? 'probably' : ''),
    isTypeSupported: (mime) => mime.includes('mp4a'),
  });
  assert.equal(sourceCodecsSupported(hevcOnly, noHevc), false);

  const ac3Audio = {
    kind: 'mp4',
    codecs: { video: [{ name: 'h264', tag: 'avc1.640028' }], audio: [{ name: 'ac3', tag: 'ac-3' }] },
  };
  const noAc3 = fakeEnv({
    canPlay: (mime) => (mime.includes('avc1') ? 'probably' : ''),
    isTypeSupported: (mime) => mime.includes('avc1'),
  });
  assert.equal(sourceCodecsSupported(ac3Audio, noAc3), false);
});

test('sourceCodecsSupported expands bare ffprobe FourCC tags to playable codec strings', () => {
  // Chrome-like probe: rejects bare mp4a/avc1/av01/flac and only accepts full
  // RFC 6381 codec strings (mirrors real Chrome canPlayType / MSE results).
  const fullOnly = (mime) => {
    if (/codecs="(mp4a|avc1|av01)"/.test(mime)) return '';
    if (/codecs="(mp4a\.40\.[25]|avc1\.[0-9a-f]+|av01\.[0-9a-f.]+M\.[0-9a-f]+|flac)"/.test(mime)) {
      return 'probably';
    }
    if (mime === 'audio/wav' || mime === 'audio/wav; codecs="1"' || mime === 'audio/mpeg') return 'probably';
    return '';
  };
  const env = fakeEnv({ canPlay: fullOnly, isTypeSupported: (mime) => fullOnly(mime) !== '' });

  // Real ffprobe reports container FourCCs, not profile strings.
  const realTags = {
    kind: 'mp4',
    codecs: { video: [{ name: 'h264', tag: 'avc1' }], audio: [{ name: 'aac', tag: 'mp4a' }] },
  };
  assert.equal(sourceCodecsSupported(realTags, env), true);
  assert.equal(
    sourceCodecsSupported({ codecs: { video: [{ name: 'av1', tag: 'av01' }] } }, env),
    true,
  );
  assert.equal(
    sourceCodecsSupported({ codecs: { audio: [{ name: 'flac', tag: 'flac' }] } }, env),
    true,
  );
  assert.equal(
    sourceCodecsSupported({ codecs: { audio: [{ name: 'pcm_s24le', tag: 'sowt' }] } }, env),
    true,
  );
  // Non-bare dotted tags are kept verbatim.
  assert.equal(
    sourceCodecsSupported(
      { codecs: { video: [{ name: 'h264', tag: 'avc1.640028' }], audio: [{ name: 'aac', tag: 'mp4a.40.5' }] } },
      env,
    ),
    true,
  );
});

test('sourceCodecsSupported expands bare hvc1/hev1 FourCC tags to full HEVC codec strings', () => {
  const fullOnly = (mime) => (/codecs="(hvc1|hev1)\.\d/.test(mime) ? 'probably' : '');
  const seen = [];
  const env = {
    canPlayType: (mime) => {
      seen.push(mime);
      return fullOnly(mime);
    },
    mediaSource: { isTypeSupported: (mime) => fullOnly(mime) !== '' },
  };
  for (const tag of ['hvc1', 'hev1']) {
    seen.length = 0;
    const source = { codecs: { video: [{ name: 'hevc', tag }] } };
    assert.equal(sourceCodecsSupported(source, env), true, tag);
    assert.ok(seen.length > 0, tag);
    assert.ok(
      seen.every((mime) => /^video\/mp4; codecs="(hvc1|hev1)\.\d/.test(mime)),
      `bare ${tag} expanded: ${seen.join(' | ')}`,
    );
  }
  // Dotted tags are preserved (lowercased like all ffprobe codec tags).
  seen.length = 0;
  assert.equal(
    sourceCodecsSupported({ codecs: { video: [{ name: 'hevc', tag: 'hev1.1.6.l120.b0' }] } }, env),
    true,
  );
  assert.deepEqual(seen, ['video/mp4; codecs="hev1.1.6.l120.b0"']);
});

test('sourceCodecsSupported does not accept H.264 via a VP8/Vorbis fallback', () => {
  const onlyVp8 = fakeEnv({
    canPlay: (mime) => (mime.includes('vp8') || mime.includes('vorbis') ? 'probably' : ''),
    isTypeSupported: (mime) => mime.includes('vp8') || mime.includes('vorbis'),
  });
  const h264 = { kind: 'mp4', codecs: { video: [{ name: 'h264', tag: 'avc1' }] } };
  assert.equal(sourceCodecsSupported(h264, onlyVp8), false);
});

test('classifyDashError maps dash.js 5.x DashJSError codes to fail-fast reasons', () => {
  // Manifest load/parse/no-streams/mux/xlink/data-update errors.
  for (const code of [10, 11, 12, 22, 25, 29, 31, 32, 34]) {
    const info = classifyDashError({ error: { code, message: `manifest failure ${code}` } });
    assert.equal(info.fail, true, `code ${code} should fail fast`);
    assert.equal(info.reason, 'DASH manifest not supported', `code ${code}`);
  }
  // Capability/MSE/DRM errors.
  for (const code of [23, 24, 35, 36]) {
    const info = classifyDashError({ error: { code, message: 'mediasource is not supported' } });
    assert.equal(info.fail, true, `code ${code} should fail fast`);
    assert.equal(info.reason, 'DASH format not supported', `code ${code}`);
  }
  // Fragment load/init/sidx/append/url-resolution errors carry their detail.
  for (const code of [15, 16, 17, 18, 19, 20, 21, 26, 27, 28]) {
    const info = classifyDashError({ error: { code, message: 'request failed' } });
    assert.equal(info.fail, true, `code ${code} should fail fast`);
    assert.equal(info.reason, 'DASH request failed', `code ${code}`);
  }
  assert.deepEqual(classifyDashError({ error: { code: 10, message: 'parsing failed for https://cdn/x.mpd' } }), {
    fail: true,
    reason: 'DASH manifest not supported',
  });
  assert.deepEqual(classifyDashError({ error: { code: 17, message: 'DASH time out' } }), {
    fail: true,
    reason: 'DASH time out',
  });
  // Legacy string payloads and unknown codes.
  assert.deepEqual(classifyDashError({ error: 'manifestError' }), {
    fail: true,
    reason: 'DASH manifest not supported',
  });
  assert.deepEqual(classifyDashError({ error: 'download', event: { message: 'segment 404' } }), {
    fail: true,
    reason: 'DASH segment 404',
  });
  assert.deepEqual(classifyDashError({ error: { code: 99, message: 'transient glitch' } }), {
    fail: false,
    reason: 'transient glitch',
  });
  assert.deepEqual(classifyDashError({ error: { code: 99 } }), { fail: false, reason: 'DASH error' });
  assert.deepEqual(classifyDashError(null), { fail: false, reason: 'DASH error' });
});

test('classifyDashError keeps structured media codes ahead of URL keyword false positives', () => {
  // Media error code 15 with a fragment URL containing key/manifest/parse stays media.
  const url = 'https://cdn.example/key/manifest/parse.m4s?key=1';
  const media = classifyDashError({ error: { code: 15, message: `Failed to load ${url}` } });
  assert.equal(media.fail, true);
  assert.equal(media.reason, `DASH Failed to load ${url}`);
  assert.notEqual(media.reason, 'DASH manifest not supported');
  // Capability code wins even when the message mentions manifest.
  assert.deepEqual(classifyDashError({ error: { code: 23, message: 'manifest key unsupported' } }), {
    fail: true,
    reason: 'DASH format not supported',
  });
  // Legacy download payloads keep their message.
  assert.deepEqual(
    classifyDashError({ error: 'download', event: { message: 'GET https://cdn/key/seg.m4s failed' } }),
    { fail: true, reason: 'DASH GET https://cdn/key/seg.m4s failed' },
  );
  // Unknown code: URLs are stripped before keyword heuristics.
  const transient = classifyDashError({
    error: { code: 99, message: `request failed for ${url}` },
  });
  assert.equal(transient.fail, false);
  assert.equal(transient.reason, `request failed for ${url}`);
  // Plain keyword messages still classify without a known code.
  assert.deepEqual(classifyDashError({ error: { code: 99, message: 'manifest fetch failed' } }), {
    fail: true,
    reason: 'DASH manifest not supported',
  });
  assert.deepEqual(classifyDashError({ error: { code: 99, message: 'DRM key system missing' } }), {
    fail: true,
    reason: 'DASH format not supported',
  });
});

test('DASH scheduling follows native play/pause without a manual gate', () => {
  const src = fs.readFileSync(new URL('../public/js/player.js', import.meta.url), 'utf8');
  // dash.js stops scheduling while the video is paused when this setting is
  // false and restarts it on PLAYBACK_STARTED (video.play()). A manual
  // scheduleWhilePaused toggle (start/stopDashLoad) could re-enable buffering
  // for a manually paused player when the tab becomes visible again.
  assert.match(src, /scheduling:\s*\{\s*scheduleWhilePaused:\s*false\s*\}/);
  assert.doesNotMatch(src, /scheduleWhilePaused:\s*true/);
  for (const removed of ['startDashLoad', 'stopDashLoad', 'setDashScheduling', 'dashStarted']) {
    assert.equal(src.includes(removed), false, `${removed} should stay removed`);
  }
  // Fatal DASH errors while hidden are remembered and applied on return.
  assert.match(src, /if \(isPageHidden\(\)\) \{[\s\S]{0,220}pendingDashError = info\.reason/);
  assert.match(src, /if \(pendingDashError\) \{[\s\S]{0,220}failCurrent\(reason\)/);
});

test('player HLS lifecycle loads only on play, stops on pause/ended/hidden and refills retry budgets', () => {
  const src = fs.readFileSync(new URL('../public/js/player.js', import.meta.url), 'utf8');
  assert.match(src, /capLevelToPlayerSize: !saver\.capHeight/);
  assert.match(src, /if \(instance\.capLevelToPlayerSize\) instance\.capLevelToPlayerSize = false/);
  assert.match(
    src,
    /video\.addEventListener\(\s*'play',\s*\(\) => \{\s*if \(hls\) startHlsLoad\(\);/,
  );
  const starts = src.match(/if \(hls\) startHlsLoad\(\);/g) || [];
  assert.equal(starts.length, 1, 'HLS loading starts only from the play event');
  assert.match(
    src,
    /video\.addEventListener\(\s*'pause',\s*\(\) => \{\s*if \(hls\) stopHlsLoad\(\);/,
  );
  assert.match(
    src,
    /video\.addEventListener\(\s*'ended',\s*\(\) => \{\s*if \(mode !== 'video'\) return;\s*if \(hls\) stopHlsLoad\(\);/,
  );
  assert.match(
    src,
    /video\.addEventListener\(\s*'playing',\s*\(\) => \{\s*noteStallProgress\(\);\s*userPaused = false;\s*if \(hls && refillRecoveryBudgets\(\)\) hlsMediaRetries = 0;/,
  );
  assert.match(
    src,
    /instance\.on\(Hls\.Events\.FRAG_LOADED, \(\) => \{\s*if \(hls !== instance \|\| destroyed\) return;\s*if \(refillRecoveryBudgets\(\)\) \{\s*hlsNetworkErrors = 0;\s*hlsNetworkRetries = 0;/,
  );
  assert.match(
    src,
    /if \(isPageHidden\(\)\) \{\s*resetStallClock\(\);\s*if \(data\.fatal && !pendingHlsError\) \{\s*pendingHlsError = \{ type: errorType, details: data\.details \|\| 'HLS error' \};/,
  );
  assert.match(
    src,
    /if \(pendingHlsError\) \{[\s\S]{0,500}recoverHlsError\(pending\.type\)[\s\S]{0,120}failCurrent\(pending\.details \|\| 'HLS error'\)/,
  );
  assert.ok((src.match(/pendingHlsError = null;/g) || []).length >= 3, 'pending HLS error clears on teardown and destroy');
});

test('player visibility, error, replay, countdown and consent guards stay in place', () => {
  const src = fs.readFileSync(new URL('../public/js/player.js', import.meta.url), 'utf8');
  assert.match(src, /failCurrent\(mediaErrorMessage\(code\)\)/);

  const visStart = src.indexOf('function handleVisibilityChange()');
  const visEnd = src.indexOf("document.addEventListener('visibilitychange'", visStart);
  assert.ok(visStart >= 0 && visEnd > visStart);
  const visBlock = src.slice(visStart, visEnd);
  assert.match(visBlock, /wasPlayingWhenHidden =[\s\S]{0,260}state === 'playing'/);
  assert.match(
    visBlock,
    /const shouldResume =[\s\S]{0,360}!root\.classList\.contains\('is-ended'\)/,
  );
  assert.match(visBlock, /if \(pendingHlsError\)/);
  assert.doesNotMatch(visBlock, /startHlsLoad\(\)/);
  assert.doesNotMatch(visBlock, /if \(hls\) startHlsLoad/);

  const replayStart = src.indexOf('function replay()');
  const replayEnd = src.indexOf('function goNext()', replayStart);
  assert.ok(replayStart >= 0 && replayEnd > replayStart);
  const replayBlock = src.slice(replayStart, replayEnd);
  assert.match(replayBlock, /if \(destroyed\) return;/);
  assert.match(replayBlock, /attemptPlayback\(\);/);
  assert.doesNotMatch(replayBlock, /video\.play\(\)/);
  assert.doesNotMatch(replayBlock, /startHlsLoad/);

  const setStart = src.indexOf('setAdjacentEpisodes(episodes = {})');
  const setEnd = src.indexOf('addSources(extra', setStart);
  assert.ok(setStart >= 0 && setEnd > setStart);
  const setBlock = src.slice(setStart, setEnd);
  assert.match(
    setBlock,
    /if \(!next\) \{\s*stopCountdown\(\);\s*nextOverlay\.classList\.add\('hidden'\);\s*if \(root\.classList\.contains\('is-ended'\) && !navigated\) \{\s*replayOverlay\.classList\.remove\('hidden'\);/,
  );

  const tickerStart = src.indexOf('function startCountdownTicker()');
  const tickerEnd = src.indexOf('function beginEndCountdown()', tickerStart);
  assert.ok(tickerStart >= 0 && tickerEnd > tickerStart);
  const tickerBlock = src.slice(tickerStart, tickerEnd);
  assert.match(tickerBlock, /if \(!next\) \{\s*nextOverlay\.classList\.add\('hidden'\);/);

  const hideStart = src.indexOf('function hideDirectConsent(');
  const hideEnd = src.indexOf('function showDirectConsent(', hideStart);
  assert.ok(hideStart >= 0 && hideEnd > hideStart);
  const hideBlock = src.slice(hideStart, hideEnd);
  assert.match(hideBlock, /const wasOpen =/);
  assert.match(hideBlock, /target\.isConnected !== false/);
  assert.match(hideBlock, /root\.classList\.remove\('is-idle'\)/);
  assert.match(hideBlock, /if \(root\.dataset\.state === 'consent'\) root\.dataset\.state = 'idle';/);
  assert.match(hideBlock, /video\.classList\.remove\('hidden'\)/);
  assert.match(src, /consentReturnFocus =[\s\S]{0,200}!inOverlay/);

  const toggleStart = src.indexOf('function togglePlay()');
  const toggleEnd = src.indexOf('function seekTo(', toggleStart);
  assert.ok(toggleStart >= 0 && toggleEnd > toggleStart);
  const toggleBlock = src.slice(toggleStart, toggleEnd);
  assert.match(toggleBlock, /state === 'idle' \|\| state === 'consent'/);
  assert.match(toggleBlock, /!hls && !dash && !video\.getAttribute\('src'\)/);
});

test('selecting a source starts playback from the viewer gesture', () => {
  const src = fs.readFileSync(new URL('../public/js/player.js', import.meta.url), 'utf8');
  assert.match(src, /let gestureAutoplay = false;/);
  const start = src.indexOf('function startGestureAutoplay()');
  assert.ok(start >= 0, 'startGestureAutoplay exists');
  const block = src.slice(start, src.indexOf('/* --------------------------- subtitles', start));
  assert.match(block, /if \(!gestureAutoplay \|\| destroyed\) return;/);
  assert.match(block, /if \(!video\.getAttribute\('src'\)\) return;/);
  assert.match(block, /gestureAutoplay = false;\s*autoplayTried = true;\s*attemptPlayback\(\);/);

  // tryAutoplay consumes the gesture and bypasses the data-saver big-play gate.
  const tryStart = src.indexOf('function tryAutoplay()');
  const tryEnd = src.indexOf('// Selecting/retrying a source is a viewer gesture', tryStart);
  assert.ok(tryStart >= 0 && tryEnd > tryStart);
  const tryBlock = src.slice(tryStart, tryEnd);
  assert.match(tryBlock, /const gesture = gestureAutoplay;\s*gestureAutoplay = false;/);
  assert.match(tryBlock, /if \(!gesture && baseSaver\(\)\.skipAutoplay\)/);
  assert.match(tryBlock, /attemptPlayback\(\);/);

  // loadSource resets per-load gesture state; teardown clears it.
  const teardownStart = src.indexOf('function teardownMedia(');
  const teardownEnd = src.indexOf('function fallbackKeyFor(', teardownStart);
  assert.ok(teardownStart >= 0 && teardownEnd > teardownStart);
  assert.match(src.slice(teardownStart, teardownEnd), /gestureAutoplay = false;/);
  assert.match(src, /gestureAutoplay = Boolean\(gesture\);/);
  assert.match(src, /function selectSource\(index, \{ gesture = false \} = \{\}\)/);
  assert.match(src, /loadSource\(index, \{ manual: true, gesture \}\)/);

  // Source picker clicks (main + per-addon menus) pass the gesture flag.
  const views = fs.readFileSync(new URL('../public/js/views.js', import.meta.url), 'utf8');
  assert.match(views, /if \(player\) player\.selectSource\(idx, \{ gesture: true \}\);/);

  // Manual in-player source changes and retry buttons also carry the gesture.
  assert.match(src, /if \(index >= 0 && index !== currentIndex\) selectSource\(index, \{ gesture: true \}\);/);
  assert.match(src, /selectSource\(pick, \{ gesture: true \}\);/);
  assert.match(src, /loadSource\(nextIndex, \{ auto: false, gesture: true \}\);/);
  assert.match(src, /onclick: \(\) => tryNextFailed\(\{ gesture: true \}\) \}/);
  assert.match(src, /onclick: \(\) => retryAll\(\{ gesture: true \}\) \}/);
  assert.match(src, /function tryNextFailed\(\{ gesture = false \} = \{\}\)/);
  assert.match(src, /function retryAll\(\{ gesture = false \} = \{\}\)/);

  // Every immediate media path kicks playback once its src exists (DASH waits for STREAM_ACTIVATED).
  const kickCount = (src.match(/startGestureAutoplay\(\);/g) || []).length;
  assert.ok(kickCount >= 5, `expected gesture kicks across media paths, got ${kickCount}`);
  assert.match(src, /video\.src = playbackUrl;\s*startGestureAutoplay\(\);/);
  assert.match(src, /instance\.attachMedia\(video\);[\s\S]{0,420}if \(window\.Hls && startHls\(window\.Hls\)\) \{[\s\S]{0,200}startGestureAutoplay\(\);/);
  assert.match(src, /if \(!startDash\(DashJs\)\) failCurrent\('DASH is not supported in this browser'\);\s*else startGestureAutoplay\(\);/);
});

test('full proxy fallback asks the viewer instead of retrying automatically', () => {
  const src = fs.readFileSync(new URL('../public/js/player.js', import.meta.url), 'utf8');
  // The old silent auto-consent timer is gone.
  for (const removed of ['autoConsentTick', 'consentTimer']) {
    assert.equal(src.includes(removed), false, `${removed} should stay removed`);
  }
  assert.doesNotMatch(src, /setTimeout\([\s\S]{0,80}15000[\s\S]{0,80}proxy/i);

  // Dedicated prompt overlay with both actions wired.
  assert.match(
    src,
    /const proxyPromptOverlay = h\(\s*'div',\s*\{ class: 'player-fail proxy-prompt hidden', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Full proxy fallback' \}/,
  );
  assert.match(src, /const proxyPromptUseBtn = h\([\s\S]{0,180}'Use full proxy',\s*\);/);
  assert.match(src, /const proxyPromptCancelBtn = h\([\s\S]{0,180}'Cancel',\s*\);/);
  assert.match(src, /onclick: \(\) => useFullProxy\(\)/);
  assert.match(src, /onclick: \(\) => cancelProxyPrompt\(\)/);
  assert.match(src, /proxyPromptOverlay,/);

  // failCurrent stops at the prompt on the full-proxy fallback step: no silent
  // proxyFallback mark, no reload, and no source failure until the viewer cancels.
  const failStart = src.indexOf('function failCurrent(reason)');
  const failEnd = src.indexOf('function tryNextFailed(', failStart);
  assert.ok(failStart >= 0 && failEnd > failStart);
  const failBlock = src.slice(failStart, failEnd);
  assert.match(
    failBlock,
    /if \(nextTransport === 'proxy'\) \{[\s\S]{0,260}const index = currentIndex;\s*teardownMedia\(\{ keepResume: true \}\);\s*showProxyPrompt\(failedSource, index, \{ reason: detail, attemptedTransport \}\);\s*return;/,
  );
  assert.doesNotMatch(failBlock, /proxyFallback\.add/);
  const proxyBranch = failBlock.slice(failBlock.indexOf("if (nextTransport === 'proxy')"));
  assert.doesNotMatch(proxyBranch, /loadSource\(/);
  assert.match(failBlock, /if \(nextTransport === 'manifest'\) \{[\s\S]{0,220}loadSource\(currentIndex, \{ auto: true, skipConsent: true \}\);/);

  // Use full proxy marks only that source, keeps stored consent, and reloads with the gesture.
  const useStart = src.indexOf('function useFullProxy()');
  const useEnd = src.indexOf('function cancelProxyPrompt()', useStart);
  assert.ok(useStart >= 0 && useEnd > useStart);
  const useBlock = src.slice(useStart, useEnd);
  assert.match(useBlock, /const resolved = resolvePendingConsent\(pending, sources\);/);
  assert.match(useBlock, /if \(key\) proxyFallback\.add\(key\);/);
  assert.match(useBlock, /loadSource\(resolved\.index, \{ auto: false, skipConsent: true, gesture: true \}\);/);
  assert.doesNotMatch(useBlock, /writeDirectConsent/);

  // Cancel closes the prompt and continues normal failover.
  const cancelStart = src.indexOf('function cancelProxyPrompt()');
  const cancelEnd = src.indexOf('function fallbackStateFor(', cancelStart);
  assert.ok(cancelStart >= 0 && cancelEnd > cancelStart);
  const cancelBlock = src.slice(cancelStart, cancelEnd);
  assert.match(cancelBlock, /const resolved = resolvePendingConsent\(pending, sources\);/);
  assert.match(cancelBlock, /failoverFrom\(resolved\.index, resolved\.source, pending\.reason\);/);
  assert.match(src, /function failoverFrom\(index, failedSource, reason\) \{\s*failed\.add\(index\);\s*teardownMedia\(\{ keepResume: true \}\);/);

  // Prompt lifecycle: focus restore, teardown/destroy cleanup, and inert playback controls.
  const hideStart = src.indexOf('function hideProxyPrompt(');
  const hideEnd = src.indexOf('function showProxyPrompt(', hideStart);
  assert.ok(hideStart >= 0 && hideEnd > hideStart);
  const hideBlock = src.slice(hideStart, hideEnd);
  assert.match(hideBlock, /const wasOpen =/);
  assert.match(hideBlock, /target\.isConnected !== false/);
  assert.match(hideBlock, /restoreFocus &&\s*wasOpen &&/);
  assert.match(hideBlock, /if \(root\.dataset\.state === 'proxy-prompt'\) root\.dataset\.state = 'idle';/);
  assert.match(src, /proxyPromptReturnFocus =[\s\S]{0,200}!inOverlay/);
  assert.match(src, /hideDirectConsent\(\);\s*hideProxyPrompt\(\);/);
  assert.match(src, /hideProxyPrompt\(\{ restoreFocus: false \}\);\s*gestureAutoplay = false;/);
  assert.match(src, /if \(pendingProxyPrompt\) \{[\s\S]{0,420}if \(e\.key === 'Escape'\) \{\s*e\.preventDefault\(\);\s*cancelProxyPrompt\(\);/);
  assert.match(src, /const first = proxyPromptUseBtn;\s*const last = proxyPromptCancelBtn;/);
  assert.match(src, /state === 'idle' \|\| state === 'consent' \|\| state === 'proxy-prompt'/);
  assert.match(src, /pendingConsent \|\| pendingProxyPrompt/);
  assert.match(src, /!pendingConsent &&\s*!pendingProxyPrompt &&\s*video\.paused/);
  assert.match(src, /!autoplayTried &&\s*!pendingConsent &&\s*!pendingProxyPrompt &&\s*root\.dataset\.state === 'loading'/);

  // Copy and non-gesture programmatic retries.
  assert.match(src, /asks before using the full proxy/);
  assert.match(src, /asks before retrying through the full proxy/);
  assert.match(src, /'Direct link failed — using the full proxy…'/);
  assert.match(src, /'Manifest-only proxy failed — using the full proxy…'/);
  assert.match(src, /loadSource\(index, \{ auto: true, gesture \}\);/);
  assert.match(src, /failNextIndex = firstNew;\s*tryNextFailed\(\);/);
});

test('embed reload guards its iframe URL sink before assigning src', () => {
  const src = fs.readFileSync(new URL('../public/js/player.js', import.meta.url), 'utf8');
  const start = src.indexOf('function reloadEmbed(');
  assert.ok(start >= 0, 'reloadEmbed exists');
  const block = src.slice(start, src.indexOf('/* ------------------------------ source loading', start));
  assert.match(block, /if \(!isSafeMediaUrl\(url\)\) \{\s*failCurrent\('unsafe source URL'\);\s*return;\s*\}/);
});

test('loadDashLibrary: cached namespace, shared in-flight load, null on error', async () => {
  const readyDash = { MediaPlayer: { create: () => ({}) } };
  const ready = fakeWindowWithScript(() => {});
  ready.win.dashjs = readyDash;
  assert.equal(await loadDashLibrary(ready.win), readyDash);
  assert.equal(ready.scripts.length, 0);

  const fresh = fakeWindowWithScript(() => {});
  const p1 = loadDashLibrary(fresh.win);
  const p2 = loadDashLibrary(fresh.win);
  assert.equal(p1, p2, 'concurrent callers share the in-flight promise');
  assert.equal(fresh.scripts.length, 1);
  assert.equal(fresh.scripts[0].src, '/vendor/dashjs.min.js');
  fresh.win.dashjs = readyDash;
  fresh.scripts[0].fire('load');
  assert.equal(await p1, readyDash);

  assert.equal(await loadDashLibrary({}), null);
  assert.equal(await loadDashLibrary(undefined), null);
});

test('loadDashLibrary rejects a global missing MediaPlayer and cleans up', async () => {
  const invalid = fakeWindowWithScript(() => {});
  invalid.win.dashjs = { MediaPlayer: null };
  const pending = loadDashLibrary(invalid.win);
  assert.equal(invalid.scripts.length, 1, 'invalid global still triggers a script load');
  invalid.scripts[0].fire('load');
  assert.equal(await pending, null);
  assert.equal(invalid.scripts[0].removed, true);
  assert.equal(invalid.scripts[0].listenerCount(), 0);
  const retry = loadDashLibrary(invalid.win);
  assert.equal(invalid.scripts.length, 2);
  const readyDash = { MediaPlayer: { create: () => ({}) } };
  invalid.win.dashjs = readyDash;
  invalid.scripts[1].fire('load');
  assert.equal(await retry, readyDash);
});

test('externalSubtitleTracks accepts only signed WebVTT sidecars on direct sources', () => {
  const src = {
    id: 's:1',
    mode: 'direct',
    kind: 'mp4',
    subtitles: [
      { url: '/api/proxy?t=subtok.sig', lang: 'en', label: 'English', format: 'vtt' },
      { url: '/api/proxy?t=subtok2.sig', lang: 'fr', format: 'vtt' },
      { url: 'https://subs.example/de.vtt', lang: 'de', format: 'vtt' },
      { url: '/api/proxy?t=subtok3.sig', lang: 'es', format: 'srt' },
      { url: '/api/proxy?t=subtok4.sig', lang: 'it', format: 'hls' },
      'junk',
      { url: 42 },
    ],
  };
  assert.deepEqual(externalSubtitleTracks(src).map((t) => t.lang), ['en', 'fr']);
  assert.equal(externalSubtitleTracks({ ...src, mode: 'embed' }).length, 0);
  assert.equal(externalSubtitleTracks(null).length, 0);
  assert.equal(externalSubtitleTracks({ mode: 'direct' }).length, 0);
  assert.equal(externalSubtitleTracks({ mode: 'direct', subtitles: 'nope' }).length, 0);
});

test('player merges external subtitles and attaches them as native tracks', () => {
  const src = fs.readFileSync(new URL('../public/js/player.js', import.meta.url), 'utf8');
  assert.match(src, /function mergedSubtitleTracks\(\)/);
  assert.match(src, /externalSubtitleTracks\(currentSource\)/);
  assert.match(src, /function showExternalSubtitle\(externalIndex\)/);
  assert.match(src, /document\.createElement\('track'\)/);
  assert.match(src, /function disableExternalSubtitles\(\)/);
  assert.match(src, /attachPreferredExternalSubtitle/);
});
