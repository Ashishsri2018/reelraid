import test from 'node:test';
import assert from 'node:assert/strict';
import { toInt, MAX_SEASON, MAX_EPISODE } from '../server/util.js';

test('toInt accepts safe integers and trimmed decimal strings only', () => {
  assert.equal(toInt(0), 0);
  assert.equal(toInt(42), 42);
  assert.equal(toInt(-7), -7);
  assert.equal(toInt(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  assert.equal(toInt('0'), 0);
  assert.equal(toInt(' 42 '), 42);
  assert.equal(toInt('-7'), -7);

  for (const bad of [
    undefined,
    null,
    '',
    '   ',
    '1.5',
    '1e3',
    '0x10',
    '1_000',
    'NaN',
    'Infinity',
    true,
    false,
    [1],
    { value: 1 },
    NaN,
    Infinity,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    '9007199254740993',
  ]) {
    assert.equal(toInt(bad, null), null, `expected ${String(bad)} to be rejected`);
  }
  assert.equal(toInt(undefined, 7), 7);
  assert.equal(toInt('abc', 7), 7);
});

test('shared season/episode bounds stay stable', () => {
  assert.equal(MAX_SEASON, 500);
  assert.equal(MAX_EPISODE, 10000);
});
