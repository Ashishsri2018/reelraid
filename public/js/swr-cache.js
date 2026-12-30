// Tiny stale-while-revalidate caches for SPA view data.
// Pure module (no DOM/globals) so node:test can load it directly.

function normalizeFreshMs(freshMs) {
  return Math.max(0, Number(freshMs) || 0);
}

function hit(entry, now, lifetime) {
  if (!entry) return null;
  return { value: entry.value, sig: entry.sig, fresh: now - entry.at <= lifetime, at: entry.at };
}

/** Single-value SWR cache: peek paints stale data immediately, caller revalidates when `fresh` is false. */
export function createSwrCache(freshMs = 15_000) {
  const lifetime = normalizeFreshMs(freshMs);
  let entry = null;
  return {
    /** Returns `{ value, sig, fresh }`; `fresh` means no revalidation is needed yet. */
    peek(now = Date.now()) {
      return hit(entry, now, lifetime);
    },
    set(value, sig = '', now = Date.now()) {
      entry = { value, sig, at: now };
    },
    clear() {
      entry = null;
    },
  };
}

/** Keyed SWR cache with a bounded LRU-ish entry count for catalog pages. */
export function createKeyedSwrCache(freshMs = 60_000, { maxEntries = 32 } = {}) {
  const lifetime = normalizeFreshMs(freshMs);
  const limit = Math.max(1, Math.floor(Number(maxEntries) || 1));
  const entries = new Map();
  return {
    peek(key, now = Date.now()) {
      const entry = entries.get(key);
      if (!entry) return null;
      entries.delete(key);
      entries.set(key, entry);
      return hit(entry, now, lifetime);
    },
    set(key, value, sig = '', now = Date.now()) {
      if (entries.has(key)) entries.delete(key);
      entries.set(key, { value, sig, at: now });
      while (entries.size > limit) entries.delete(entries.keys().next().value);
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}
