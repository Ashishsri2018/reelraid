import test from 'node:test';
import assert from 'node:assert/strict';
import { createKeyedSwrCache, createSwrCache } from '../public/js/swr-cache.js';

test('createSwrCache serves stale values immediately and flips fresh after the TTL', () => {
  const cache = createSwrCache(1000);
  assert.equal(cache.peek(500), null);

  cache.set({ rows: ['a'] }, 'sig-1', 1000);
  assert.deepEqual(cache.peek(1000), { value: { rows: ['a'] }, sig: 'sig-1', fresh: true, at: 1000 });
  assert.deepEqual(cache.peek(2000), { value: { rows: ['a'] }, sig: 'sig-1', fresh: true, at: 1000 });
  assert.deepEqual(cache.peek(2001), { value: { rows: ['a'] }, sig: 'sig-1', fresh: false, at: 1000 });

  cache.set({ rows: ['b'] }, 'sig-2', 3000);
  assert.deepEqual(cache.peek(3500), { value: { rows: ['b'] }, sig: 'sig-2', fresh: true, at: 3000 });
  cache.clear();
  assert.equal(cache.peek(3500), null);
});

test('createSwrCache clamps negative/invalid TTLs to zero and treats same-tick as fresh', () => {
  const negative = createSwrCache(-50);
  negative.set('v', 's', 10);
  assert.deepEqual(negative.peek(10), { value: 'v', sig: 's', fresh: true, at: 10 });
  assert.deepEqual(negative.peek(11), { value: 'v', sig: 's', fresh: false, at: 10 });

  const zero = createSwrCache(0);
  zero.set('v', 's', 10);
  assert.deepEqual(zero.peek(10), { value: 'v', sig: 's', fresh: true, at: 10 });
  assert.deepEqual(zero.peek(11), { value: 'v', sig: 's', fresh: false, at: 10 });

  const fallback = createSwrCache('not-a-number');
  fallback.set('v', 's', 10);
  assert.equal(fallback.peek(11).fresh, false);
});

test('createKeyedSwrCache isolates keys, tracks freshness per entry and bounds the LRU', () => {
  const cache = createKeyedSwrCache(500, { maxEntries: 2 });
  assert.equal(cache.peek('a', 0), null);

  cache.set('a', { items: [1] }, 'a1', 100);
  cache.set('b', { items: [2] }, 'b2', 100);
  assert.equal(cache.size, 2);
  assert.deepEqual(cache.peek('a', 600), { value: { items: [1] }, sig: 'a1', fresh: true, at: 100 });
  assert.deepEqual(cache.peek('b', 601), { value: { items: [2] }, sig: 'b2', fresh: false, at: 100 });
  // Touch 'a' again so 'b' is the least recently used entry.
  assert.deepEqual(cache.peek('a', 650).value, { items: [1] });

  cache.set('c', { items: [3] }, 'c3', 700);
  assert.equal(cache.size, 2);
  assert.equal(cache.peek('b', 700), null);
  assert.deepEqual(cache.peek('a', 700).value, { items: [1] });
  assert.deepEqual(cache.peek('c', 700).value, { items: [3] });

  // Re-setting an existing key updates its value/time without growing the cache.
  cache.set('a', { items: [9] }, 'a9', 800);
  assert.equal(cache.size, 2);
  assert.deepEqual(cache.peek('a', 1299), { value: { items: [9] }, sig: 'a9', fresh: true, at: 800 });
  assert.equal(cache.peek('a', 1301).fresh, false);

  cache.clear();
  assert.equal(cache.size, 0);
  assert.equal(cache.peek('a', 1301), null);
});

test('createKeyedSwrCache enforces at least one slot and a numeric limit', () => {
  const cache = createKeyedSwrCache(100, { maxEntries: 0 });
  cache.set('a', 1, '', 0);
  cache.set('b', 2, '', 0);
  assert.equal(cache.size, 1);
  assert.equal(cache.peek('a', 0), null);
  assert.deepEqual(cache.peek('b', 0), { value: 2, sig: '', fresh: true, at: 0 });

  const badLimit = createKeyedSwrCache(100, { maxEntries: 'nope' });
  badLimit.set('x', 1);
  badLimit.set('y', 2);
  assert.equal(badLimit.size, 1);
});
