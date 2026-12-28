import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIRECT_CONSENT_KEY,
  directPlaybackUrl,
  isSafeMediaUrl,
  needsDirectConsent,
  shouldFallbackToProxy,
  sourcePlaybackUrl,
} from '../public/js/player.js';

const directSource = {
  id: 'p:0',
  mode: 'direct',
  kind: 'mp4',
  url: '/api/proxy?t=signed-token',
  directUrl: 'https://cdn.example/movie.mp4',
};

/* ------------------------------------------------------------------ */
/* Direct playback consent and fallback helpers                        */
/* ------------------------------------------------------------------ */

test('directPlaybackUrl accepts only safe, separate direct URLs on direct sources', () => {
  assert.equal(directPlaybackUrl(directSource), 'https://cdn.example/movie.mp4');
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: 'https://cdn.example/stream.webm' }), 'https://cdn.example/stream.webm');
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: 'javascript:alert(1)' }), '');
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: 'data:video/mp4;base64,AAAA' }), '');
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: '/same-origin.mp4' }), '/same-origin.mp4');
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: directSource.url }), '');
  assert.equal(directPlaybackUrl({ ...directSource, directUrl: '' }), '');
  assert.equal(directPlaybackUrl({ mode: 'direct', url: '/api/proxy?t=x' }), '');
  assert.equal(directPlaybackUrl({ ...directSource, mode: 'embed' }), '');
  assert.equal(directPlaybackUrl(null), '');
  assert.equal(isSafeMediaUrl('https://cdn.example/a.mp4'), true);
  assert.equal(isSafeMediaUrl('vbscript:msgbox(1)'), false);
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
