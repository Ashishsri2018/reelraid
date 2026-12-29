import crypto from 'node:crypto';

export class ApiError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function slugify(input) {
  return String(input || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 70) || 'untitled';
}

export function xmlEscape(input) {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function hashStr(input) {
  let h = 2166136261;
  const s = String(input ?? '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

export const MAX_SEASON = 500;
export const MAX_EPISODE = 10000;

const DECIMAL_INT_RE = /^-?\d+$/;

export function toInt(value, fallback = null) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? value : fallback;
  }
  if (typeof value !== 'string') return fallback;
  const text = value.trim();
  if (!text || !DECIMAL_INT_RE.test(text)) return fallback;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : fallback;
}

export function parseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function safeEqual(a, b) {
  const ab = Buffer.from(String(a ?? ''));
  const bb = Buffer.from(String(b ?? ''));
  if (ab.length !== bb.length) {
    // Still burn a comparison so length isn't the only timing signal.
    crypto.timingSafeEqual(ab, ab);
    return false;
  }
  return crypto.timingSafeEqual(ab, bb);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function compactNumber(n) {
  return Number(n) || 0;
}

/** Runs `fn` over `items` with at most `limit` in flight; results keep input order.
 *  On the first rejection no new items are scheduled (in-flight ones settle, but
 *  queued upstream probes/checks stop instead of running to completion pointlessly). */
export async function mapWithConcurrency(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const workers = Math.min(list.length, Math.max(1, Math.floor(Number(limit)) || 1));
  const results = new Array(list.length);
  let next = 0;
  let failed = false;
  async function worker() {
    while (true) {
      if (failed) return;
      const index = next++;
      if (index >= list.length) return;
      try {
        results[index] = await fn(list[index], index);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  }
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}
