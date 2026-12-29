import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, api, withTimeoutSignal } from '../public/js/api.js';

function withFetch(fetchImpl, run) {
  const prevFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  Object.defineProperty(globalThis, 'fetch', {
    value: fetchImpl,
    configurable: true,
    writable: true,
  });
  return Promise.resolve()
    .then(run)
    .finally(() => {
      if (prevFetch) Object.defineProperty(globalThis, 'fetch', prevFetch);
      else delete globalThis.fetch;
    });
}

test('withTimeoutSignal times out, chains caller aborts and cleans up timers/listeners', async () => {
  const timed = withTimeoutSignal(null, 5);
  await new Promise((resolve) => timed.signal.addEventListener('abort', resolve, { once: true }));
  assert.equal(timed.signal.aborted, true);
  assert.equal(timed.timedOut(), true);
  timed.cleanup();

  const ac = new AbortController();
  const linked = withTimeoutSignal(ac.signal, 1000);
  assert.equal(linked.signal.aborted, false);
  ac.abort();
  assert.equal(linked.signal.aborted, true);
  assert.equal(linked.timedOut(), false);
  linked.cleanup();

  // Already-aborted caller signals stay aborted immediately.
  const aborted = new AbortController();
  aborted.abort();
  const pre = withTimeoutSignal(aborted.signal, 1000);
  assert.equal(pre.signal.aborted, true);
  assert.equal(pre.timedOut(), false);
  pre.cleanup();

  // cleanup() prevents both pending timers and future caller aborts from firing.
  const caller = new AbortController();
  const cleaned = withTimeoutSignal(caller.signal, 10);
  cleaned.cleanup();
  caller.abort();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(cleaned.signal.aborted, false);
  assert.equal(cleaned.timedOut(), false);
});

test('api maps transport, body, HTTP and abort failures to typed errors', async () => {
  await withFetch(
    async () => {
      throw new TypeError('offline');
    },
    async () => {
      await assert.rejects(
        api.home(),
        (err) => err instanceof ApiError && err.status === 0 && err.code === 'network',
      );
    },
  );

  await withFetch(
    async () => ({
      ok: true,
      status: 200,
      text: async () => {
        throw new TypeError('terminated');
      },
    }),
    async () => {
      await assert.rejects(
        api.home(),
        (err) => err instanceof ApiError && err.status === 0 && err.code === 'network',
      );
    },
  );

  await withFetch(
    async () => ({
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ error: { code: 'bad_request', message: 'Bad payload.' } }),
    }),
    async () => {
      await assert.rejects(
        api.toggleWatchlist('movie-1'),
        (err) =>
          err instanceof ApiError &&
          err.status === 400 &&
          err.code === 'bad_request' &&
          err.message === 'Bad payload.',
      );
    },
  );

  await withFetch(
    async () => ({ ok: false, status: 502, text: async () => '<html>bad gateway</html>' }),
    async () => {
      await assert.rejects(
        api.home(),
        (err) =>
          err instanceof ApiError &&
          err.status === 502 &&
          err.code === 'error' &&
          err.message === 'Request failed (502).',
      );
    },
  );

  await withFetch(
    async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) }),
    async () => {
      assert.deepEqual(await api.home(), { ok: true });
    },
  );

  await withFetch(
    (_url, opts) =>
      new Promise((_, reject) => {
        opts.signal.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      }),
    async () => {
      const ac = new AbortController();
      const pending = api.home(ac.signal);
      ac.abort();
      await assert.rejects(
        pending,
        (err) => err?.name === 'AbortError' && !(err instanceof ApiError),
      );
    },
  );
});

test('api maps request deadlines to timeout errors and clears the timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await withFetch(
    (_url, opts) =>
      new Promise((_, reject) => {
        opts.signal.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      }),
    async () => {
      const pending = api.home();
      t.mock.timers.tick(30_000);
      await assert.rejects(
        pending,
        (err) => err instanceof ApiError && err.status === 0 && err.code === 'timeout',
      );
    },
  );
});
