import test from 'node:test';
import assert from 'node:assert/strict';
import { getMemoryStats, parseCgroupMemory, parseMeminfoAvailable } from '../server/memory.js';

test('parseMeminfoAvailable reads MemAvailable in bytes and rejects malformed text', () => {
  assert.equal(parseMeminfoAvailable('MemTotal:       16384000 kB\nMemFree:          100000 kB\nMemAvailable:    8388608 kB\n'), 8388608 * 1024);
  assert.equal(parseMeminfoAvailable('MemAvailable: 0 kB\n'), 0);
  assert.equal(parseMeminfoAvailable('MemTotal: 1024 kB\n'), null);
  assert.equal(parseMeminfoAvailable('MemAvailable: -5 kB\n'), null);
  assert.equal(parseMeminfoAvailable('MemAvailable: abc kB\n'), null);
  assert.equal(parseMeminfoAvailable(''), null);
  assert.equal(parseMeminfoAvailable(null), null);
});

test('parseCgroupMemory handles finite caps, unlimited, zero and invalid values', () => {
  assert.deepEqual(parseCgroupMemory('1048576', '262144'), { limit: 1048576, used: 262144, available: 786432 });
  assert.deepEqual(parseCgroupMemory('max', '12345'), { limit: null, used: 12345, available: null });
  assert.deepEqual(parseCgroupMemory('', '0'), { limit: null, used: 0, available: null });
  // Usage above the cap clamps available at zero instead of going negative.
  assert.deepEqual(parseCgroupMemory('1000', '1500'), { limit: 1000, used: 1500, available: 0 });
  assert.deepEqual(parseCgroupMemory('0', '10'), { limit: null, used: 10, available: null });
  assert.equal(parseCgroupMemory('1000', 'not-a-number'), null);
  assert.equal(parseCgroupMemory('1000', '-1'), null);
  assert.equal(parseCgroupMemory('1000', ''), null);
});

test('getMemoryStats returns a consistent process, system, container and effective snapshot', () => {
  const m = getMemoryStats();
  assert.ok(m && typeof m === 'object');
  assert.ok(Math.abs(m.sampledAt - Date.now()) < 5000);

  for (const key of ['rss', 'heapTotal', 'heapUsed', 'external', 'arrayBuffers']) {
    assert.equal(typeof m.process[key], 'number', `process.${key}`);
    assert.ok(Number.isFinite(m.process[key]) && m.process[key] >= 0, `process.${key} finite`);
  }
  assert.ok(m.process.rss > 0);
  assert.ok(m.process.heapTotal >= m.process.heapUsed);

  for (const key of ['total', 'free', 'available', 'used']) {
    assert.equal(typeof m.system[key], 'number', `system.${key}`);
    assert.ok(Number.isFinite(m.system[key]) && m.system[key] >= 0, `system.${key} finite`);
  }
  assert.ok(m.system.total > 0);
  assert.ok(m.system.available <= m.system.total);
  assert.equal(m.system.used, m.system.total - m.system.available);

  assert.ok(m.container === null || typeof m.container === 'object');
  if (m.container) {
    assert.equal(typeof m.container.used, 'number');
    assert.ok(m.container.used >= 0);
    if (m.container.limit !== null) {
      assert.ok(m.container.limit > 0);
      assert.equal(m.container.available, Math.max(0, m.container.limit - m.container.used));
    } else {
      assert.equal(m.container.available, null);
    }
  }

  assert.ok(['system', 'container'].includes(m.effective.scope));
  assert.equal(typeof m.effective.total, 'number');
  assert.equal(typeof m.effective.used, 'number');
  assert.equal(typeof m.effective.available, 'number');
  assert.equal(typeof m.effective.percentUsed, 'number');
  assert.ok(m.effective.total > 0);
  assert.ok(m.effective.used >= 0 && m.effective.used <= m.effective.total);
  assert.ok(m.effective.available >= 0 && m.effective.available <= m.effective.total);
  assert.ok(m.effective.percentUsed >= 0 && m.effective.percentUsed <= 100);

  const capped = m.container && m.container.limit !== null;
  assert.equal(m.effective.scope, capped ? 'container' : 'system');
  if (capped) {
    assert.equal(m.effective.total, m.container.limit);
    assert.equal(m.effective.used, m.container.used);
    assert.equal(m.effective.available, m.container.available);
  } else {
    assert.equal(m.effective.total, m.system.total);
    assert.equal(m.effective.available, m.system.available);
  }
});
