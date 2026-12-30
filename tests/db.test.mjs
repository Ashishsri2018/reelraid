import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'reelraid-db-test-'));
process.env.TMDB_API_KEY = '';
process.env.TMDB_READ_TOKEN = '';

const { transaction, run, get } = await import('../server/db.js');

test('transaction commits, rolls back on throw, and rejects nesting/async', () => {
  run("INSERT INTO meta (key, value, updated_at) VALUES ('a', '1', 0)");
  const result = transaction(() => {
    run("INSERT INTO meta (key, value, updated_at) VALUES ('b', '2', 0)");
    return 42;
  });
  assert.equal(result, 42);
  assert.ok(get("SELECT * FROM meta WHERE key = 'b'"));

  assert.throws(
    () =>
      transaction(() => {
        run("INSERT INTO meta (key, value, updated_at) VALUES ('c', '3', 0)");
        throw new Error('boom');
      }),
    /boom/,
  );
  assert.equal(get("SELECT * FROM meta WHERE key = 'c'"), null);

  assert.throws(() => transaction(() => transaction(() => {})), /must not be nested/);
  assert.throws(() => transaction(async () => {}), /must not be async/);
  // Flag reset after every failure path above: a normal transaction still works.
  transaction(() => run("INSERT INTO meta (key, value, updated_at) VALUES ('d', '4', 0)"));
  assert.ok(get("SELECT * FROM meta WHERE key = 'd'"));
});

test('a failed BEGIN does not permanently poison transaction()', () => {
  run('BEGIN IMMEDIATE');
  try {
    assert.throws(() => transaction(() => {}), /cannot start a transaction/i);
  } finally {
    try {
      run('ROLLBACK');
    } catch {
      /* already rolled back */
    }
  }
  // Regression: inTransaction used to stay true forever after a BEGIN failure.
  transaction(() => run("INSERT INTO meta (key, value, updated_at) VALUES ('e', '5', 0)"));
  assert.ok(get("SELECT * FROM meta WHERE key = 'e'"));
});
