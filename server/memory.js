import fs from 'node:fs';
import os from 'node:os';

/** Parses MemAvailable (bytes) out of /proc/meminfo text, or null when absent. */
export function parseMeminfoAvailable(text) {
  const m = /^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(String(text || ''));
  if (!m) return null;
  const kb = Number(m[1]);
  return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null;
}

/** Parses cgroup v2 memory.max / memory.current (bytes) into limit/used/available. */
export function parseCgroupMemory(maxRaw, currentRaw) {
  const current = Number.parseInt(String(currentRaw ?? '').trim(), 10);
  if (!Number.isFinite(current) || current < 0) return null;
  const maxText = String(maxRaw ?? '').trim();
  let limit = null;
  if (maxText && maxText !== 'max') {
    const parsed = Number.parseInt(maxText, 10);
    if (Number.isFinite(parsed) && parsed > 0) limit = parsed;
  }
  return {
    limit,
    used: current,
    available: limit === null ? null : Math.max(0, limit - current),
  };
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

function normalizeContainer(raw, systemTotal) {
  if (!raw) return null;
  // cgroup v1 hosts often show a near-2^63 "unlimited" limit; anything at or above host RAM is not a cap.
  if (raw.limit !== null && (!Number.isFinite(raw.limit) || raw.limit <= 0 || raw.limit >= systemTotal)) {
    return { limit: null, used: raw.used, available: null };
  }
  return raw;
}

function readContainerMemory(systemTotal) {
  const v2 = parseCgroupMemory(readText('/sys/fs/cgroup/memory.max'), readText('/sys/fs/cgroup/memory.current'));
  if (v2) return normalizeContainer(v2, systemTotal);
  const v1 = parseCgroupMemory(
    readText('/sys/fs/cgroup/memory/memory.limit_in_bytes'),
    readText('/sys/fs/cgroup/memory/memory.usage_in_bytes'),
  );
  return normalizeContainer(v1, systemTotal);
}

function pct(used, total) {
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.round((used / total) * 1000) / 10;
}

/**
 * Current memory snapshot: Node process, host system and (when capped) container cgroup.
 * `effective` is the figure an operator cares about: the container cap when one applies,
 * otherwise host RAM. All byte values are numbers; limited fields are null when unknown.
 */
export function getMemoryStats() {
  const proc = process.memoryUsage();
  const systemTotal = os.totalmem();
  const systemFree = os.freemem();
  const meminfoAvailable = parseMeminfoAvailable(readText('/proc/meminfo'));
  const systemAvailable = meminfoAvailable !== null ? Math.min(systemTotal, meminfoAvailable) : systemFree;
  const systemUsed = Math.max(0, systemTotal - systemAvailable);
  const container = readContainerMemory(systemTotal);

  const effective =
    container && container.limit !== null && container.available !== null
      ? {
          scope: 'container',
          total: container.limit,
          used: container.used,
          available: container.available,
          percentUsed: pct(container.used, container.limit),
        }
      : {
          scope: 'system',
          total: systemTotal,
          used: systemUsed,
          available: systemAvailable,
          percentUsed: pct(systemUsed, systemTotal),
        };

  return {
    process: {
      rss: proc.rss,
      heapTotal: proc.heapTotal,
      heapUsed: proc.heapUsed,
      external: proc.external,
      arrayBuffers: proc.arrayBuffers || 0,
    },
    system: {
      total: systemTotal,
      free: systemFree,
      available: systemAvailable,
      used: systemUsed,
    },
    container,
    effective,
    sampledAt: Date.now(),
  };
}
