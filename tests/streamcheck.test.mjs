import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Config resolves on first import, so point state at a scratch dir first.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reelraid-streamcheck-'));
process.env.DATA_DIR = dataDir;
process.env.TMDB_API_KEY = '';
process.env.TMDB_READ_TOKEN = '';
process.env.ADMIN_TOKEN = 'test-admin-token';
process.env.SECRET = 'test-secret';
process.env.REELRAID_ALLOW_PRIVATE_FETCH = '1'; // local mock server targets
// Fake ffprobe: a tiny node script printing canned JSON per URL substring.
// Selected via FFPROBE_PATH before importing server modules.
const fakeProbe = path.join(dataDir, 'fake-ffprobe.mjs');
fs.writeFileSync(
  fakeProbe,
  `#!/usr/bin/env node
const url = process.argv[process.argv.length - 1] || '';
const streams = (items) => JSON.stringify({ streams: items });
const v = (name, tag = '[0][0][0][0]', pic = 0) => ({ codec_type: 'video', codec_name: name, codec_tag_string: tag, disposition: { attached_pic: pic, default: 0 } });
const a = (name, tag = '[0][0][0][0]') => ({ codec_type: 'audio', codec_name: name, codec_tag_string: tag, disposition: { default: 0 } });
let out = '';
if (url.includes('/hevc')) out = streams([v('hevc', 'hev1.1.6.L120.B0'), a('eac3', 'ec-3')]);
else if (url.includes('/multi')) out = streams([v('h264', 'avc1.640028'), v('hevc', 'hev1.1.6.L120.B0'), a('ac3', 'ac-3'), a('aac', 'mp4a.40.2')]);
else if (url.includes('/cover')) out = streams([v('h264', 'avc1.640028'), v('mjpeg', '[1][2][3][4]', 1), a('aac', 'mp4a.40.2')]);
else if (url.includes('/only-hevc-bad-audio')) out = streams([v('hevc', 'hev1.1.6.L120.B0'), a('truehd', '[0][0][0][0]')]);
else if (url.includes('/mpeg4')) out = streams([v('mpeg4', 'mp4v'), a('aac', 'mp4a.40.2')]);
else if (url.includes('/leading-unsupported')) out = streams([v('mpeg4', 'mp4v', 0), v('h264', 'avc1.640028'), a('truehd', '[0][0][0][0]'), a('aac', 'mp4a.40.2')]);
else if (url.includes('/h264')) out = streams([v('h264', 'avc1.640028'), a('aac', 'mp4a.40.2')]);
else out = streams([v('h264', 'avc1.640028'), a('aac', 'mp4a.40.2')]);
process.stdout.write(out);
`,
);
fs.chmodSync(fakeProbe, 0o755);
process.env.FFPROBE_PATH = fakeProbe;

const { checkStream } = await import('../server/streamcheck.js');
const { closeDb } = await import('../server/db.js');

let server;
let base;
const DASH_BODY = `<?xml version="1.0"?><MPD type="static"><Period><AdaptationSet><SegmentTemplate media="seg-$Number$.m4s"/><Representation id="v1"/></AdaptationSet></Period></MPD>`;

test.before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (status, ct, body) => {
      res.writeHead(status, { 'Content-Type': ct });
      res.end(body);
    };
    switch (url.pathname) {
      case '/movie.mov':
      case '/generic.mov':
        return send(200, url.pathname === '/generic.mov' ? 'application/octet-stream' : 'video/quicktime', Buffer.alloc(1024));
      case '/movie.mkv':
        return send(200, 'video/x-matroska', Buffer.alloc(1024));
      case '/movie.webm':
        return send(200, 'video/webm', Buffer.alloc(1024));
      case '/params.mp4':
        return send(200, 'video/mp4; codecs="avc1.640028"', Buffer.alloc(1024));
      case '/leading-unsupported.mp4':
        return send(200, 'video/mp4', Buffer.alloc(1024));
      case '/unsupported.mp4':
        return send(200, 'video/x-flv', Buffer.alloc(1024));
      case '/mpegts.mp4':
        return send(200, 'video/mp2t', Buffer.alloc(1024));
      case '/hevc.mp4':
        return send(200, 'video/mp4', Buffer.alloc(1024));
      case '/multi.mp4':
        return send(200, 'video/mp4', Buffer.alloc(1024));
      case '/cover.mp4':
        return send(200, 'video/mp4', Buffer.alloc(1024));
      case '/only-hevc-bad-audio.mp4':
        return send(200, 'video/mp4', Buffer.alloc(1024));
      case '/mpeg4.mp4':
        return send(200, 'video/mp4', Buffer.alloc(1024));
      case '/h264.mp4':
        return send(200, 'video/mp4', Buffer.alloc(1024));
      case '/manifest.mpd':
        return send(200, 'application/dash+xml', DASH_BODY);
      case '/live.mpd':
        return send(200, 'application/dash+xml', DASH_BODY.replace('static', 'dynamic'));
      case '/drm.mpd':
        return send(200, 'application/dash+xml', DASH_BODY.replace('</AdaptationSet>', '</AdaptationSet><ContentProtection/>'));
      case '/fake.mpd':
        return send(200, 'application/dash+xml', '<html>nope</html>');
      default:
        return send(404, 'text/plain', 'missing');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('checkStream preserves mov/mkv kinds and accepts multi-track files', async () => {
  const mov = await checkStream(`${base}/movie.mov`, {}, { useCache: false });
  assert.equal(mov.ok, true);
  assert.equal(mov.kind, 'mov');

  const mkv = await checkStream(`${base}/movie.mkv`, {}, { useCache: false });
  assert.equal(mkv.ok, true);
  assert.equal(mkv.kind, 'mkv');

  const multi = await checkStream(`${base}/multi.mp4`, {}, { useCache: false });
  assert.equal(multi.ok, true);
  assert.equal(multi.kind, 'mp4');
  assert.deepEqual(multi.codecs.video.map((v) => v.name), ['h264', 'hevc']);
  assert.deepEqual(multi.codecs.audio.map((a) => a.name), ['ac3', 'aac']);
});

test('checkStream accepts HEVC/E-AC-3, ignores attached_pic, rejects impossible codecs', async () => {
  const hevc = await checkStream(`${base}/hevc.mp4`, {}, { useCache: false });
  assert.equal(hevc.ok, true);
  assert.equal(hevc.codecs.video[0].tag, 'hev1.1.6.L120.B0');
  assert.equal(hevc.codecs.audio[0].name, 'eac3');

  const cover = await checkStream(`${base}/cover.mp4`, {}, { useCache: false });
  assert.equal(cover.ok, true, cover.detail);

  const badAudio = await checkStream(`${base}/only-hevc-bad-audio.mp4`, {}, { useCache: false });
  assert.equal(badAudio.ok, false);
  assert.match(badAudio.detail, /audio codec/);

  const mpeg4 = await checkStream(`${base}/mpeg4.mp4`, {}, { useCache: false });
  assert.equal(mpeg4.ok, false);
  assert.match(mpeg4.detail, /video codec/);
});

test('checkStream maps known content types and rejects unsupported video containers', async () => {
  const webm = await checkStream(`${base}/movie.webm`, {}, { useCache: false });
  assert.equal(webm.ok, true, webm.detail);
  assert.equal(webm.kind, 'webm');

  // Generic content type falls back to the final URL extension.
  const mov = await checkStream(`${base}/generic.mov`, {}, { useCache: false });
  assert.equal(mov.ok, true, mov.detail);
  assert.equal(mov.kind, 'mov');

  // Content-Type parameters are ignored when mapping the container.
  const params = await checkStream(`${base}/params.mp4`, {}, { useCache: false });
  assert.equal(params.ok, true, params.detail);
  assert.equal(params.kind, 'mp4');

  // Unknown video/* types must not be assumed to be MP4 because of the path.
  const flv = await checkStream(`${base}/unsupported.mp4`, {}, { useCache: false });
  assert.equal(flv.ok, false);
  assert.match(flv.detail, /Unsupported content-type "video\/x-flv"/);
  const mpegts = await checkStream(`${base}/mpegts.mp4`, {}, { useCache: false });
  assert.equal(mpegts.ok, false);
  assert.match(mpegts.detail, /Unsupported content-type "video\/mp2t"/);
});

test('checkStream reports first browser-possible tracks in the summary', async () => {
  const mixed = await checkStream(`${base}/leading-unsupported.mp4`, {}, { useCache: false });
  assert.equal(mixed.ok, true, mixed.detail);
  assert.match(mixed.detail, /h264 \/ aac/);
  assert.doesNotMatch(mixed.detail, /mpeg4|truehd/);
  assert.deepEqual(mixed.codecs.video.map((v) => v.name), ['h264']);
  assert.deepEqual(mixed.codecs.audio.map((a) => a.name), ['aac']);
});

test('checkStream validates DASH manifests and returns kind dash', async () => {
  const ok = await checkStream(`${base}/manifest.mpd`, {}, { useCache: false });
  assert.equal(ok.ok, true, ok.detail);
  assert.equal(ok.kind, 'dash');

  const live = await checkStream(`${base}/live.mpd`, {}, { useCache: false });
  assert.equal(live.ok, false);
  assert.match(live.detail, /Live\/dynamic/);

  const drm = await checkStream(`${base}/drm.mpd`, {}, { useCache: false });
  assert.equal(drm.ok, false);
  assert.match(drm.detail, /Encrypted/);

  const fake = await checkStream(`${base}/fake.mpd`, {}, { useCache: false });
  assert.equal(fake.ok, false);
  assert.match(fake.detail, /Not a DASH manifest/);
});

test('checkStream caches codec metadata', async () => {
  const first = await checkStream(`${base}/h264.mp4`);
  assert.equal(first.ok, true);
  assert.ok(first.codecs);
  const second = await checkStream(`${base}/h264.mp4`);
  assert.equal(second.cached, true);
  assert.deepEqual(second.codecs, first.codecs);
});
