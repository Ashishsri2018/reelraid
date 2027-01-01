export class ApiError extends Error {
  constructor(message, status = 0, code = 'error') {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

const ADMIN_KEY = 'rr_admin_token';

export function getAdminToken() {
  try {
    return sessionStorage.getItem(ADMIN_KEY) || '';
  } catch {
    return '';
  }
}

export function setAdminToken(token) {
  try {
    if (token) sessionStorage.setItem(ADMIN_KEY, token);
    else sessionStorage.removeItem(ADMIN_KEY);
  } catch {
    /* storage may be blocked */
  }
}

const REQUEST_TIMEOUT_MS = 30_000;

function makeAbortError(cause) {
  if (cause && typeof cause === 'object' && cause.name === 'AbortError') return cause;
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted.', 'AbortError');
  }
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

/**
 * Explicit timeout + caller-abort chaining. Using our own controller (not
 * AbortSignal.timeout/any) keeps timer and listener cleanup deterministic and
 * works in browsers without AbortSignal.any; `timedOut()` distinguishes a
 * timeout from an intentional caller abort after fetch/body failures.
 */
export function withTimeoutSignal(signal, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  let timer = null;
  let timedOut = false;
  let onCallerAbort = null;

  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (signal && onCallerAbort) {
      signal.removeEventListener('abort', onCallerAbort);
      onCallerAbort = null;
    }
  };

  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else {
      onCallerAbort = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (!controller.signal.aborted) controller.abort(signal.reason);
      };
      signal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }
  if (!controller.signal.aborted && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      timer = null;
      timedOut = true;
      if (!controller.signal.aborted) controller.abort();
    }, timeoutMs);
  }
  return { signal: controller.signal, timedOut: () => timedOut, cleanup };
}

function transportFailure(err, callerSignal, timeout) {
  if (callerSignal?.aborted) return makeAbortError(err);
  if (timeout.timedOut()) {
    return new ApiError('Request timed out — the server did not answer.', 0, 'timeout');
  }
  return new ApiError('Network error — the server did not answer.', 0, 'network');
}

async function request(path, { method = 'GET', body, admin = false, signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (admin) {
    const token = getAdminToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  const timeout = withTimeoutSignal(signal, timeoutMs);
  try {
    let res;
    try {
      res = await fetch(path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        credentials: 'same-origin',
        signal: timeout.signal,
      });
    } catch (err) {
      throw transportFailure(err, signal, timeout);
    }
    let text;
    try {
      text = await res.text();
    } catch (err) {
      throw transportFailure(err, signal, timeout);
    }
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        // Non-JSON bodies (proxy error pages, truncation) surface as null data + HTTP status.
        data = null;
      }
    }
    if (!res.ok) {
      throw new ApiError(
        data?.error?.message || `Request failed (${res.status}).`,
        res.status,
        data?.error?.code || 'error',
      );
    }
    return data;
  } finally {
    timeout.cleanup();
  }
}

function qs(params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== null && v !== undefined && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

export const api = {
  config: () => request('/api/config'),
  providers: (signal) => request('/api/providers', { signal }),
  home: (signal) => request('/api/home', { signal }),
  genres: (type, signal) => request(`/api/genres${qs({ type })}`, { signal }),
  titles: (params, signal) => request(`/api/titles${qs(params)}`, { signal }),
  search: (q, signal) => request(`/api/search${qs({ q })}`, { signal }),
  title: (slug, signal) => request(`/api/titles/${encodeURIComponent(slug)}`, { signal }),
  person: (id, signal) => request(`/api/person/${encodeURIComponent(id)}`, { signal }),
  season: (slug, season, signal) =>
    request(`/api/titles/${encodeURIComponent(slug)}/season/${encodeURIComponent(season)}`, { signal }),
  sources: (slug, params, signal) =>
    request(`/api/titles/${encodeURIComponent(slug)}/sources${qs(params)}`, { signal }),
  resolveStremio: (payload, signal) =>
    request('/api/stremio/resolve', { method: 'POST', body: payload, signal }),
  toggleWatchlist: (id) => request(`/api/watchlist/${encodeURIComponent(id)}`, { method: 'POST' }),
  list: (signal) => request('/api/list', { signal }),
  saveProgress: (payload) => request('/api/progress', { method: 'POST', body: payload }),
  removeProgress: (id) => request(`/api/progress/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  report: (payload) => request('/api/reports', { method: 'POST', body: payload }),

  admin: {
    auth: (token, signal) => request('/api/admin/auth', { method: 'POST', body: { token }, signal }),
    overview: (signal) => request('/api/admin/overview', { admin: true, signal }),
    providers: (signal) => request('/api/admin/providers', { admin: true, signal }),
    saveProvider: (payload, signal) =>
      request('/api/admin/providers', { method: 'POST', body: payload, admin: true, signal }),
    deleteProvider: (id, signal) =>
      request(`/api/admin/providers/${encodeURIComponent(id)}`, { method: 'DELETE', admin: true, signal }),
    testProvider: (payload, signal) =>
      request('/api/admin/providers/test', { method: 'POST', body: payload, admin: true, signal }),
    testProviderById: (id, signal) =>
      request(`/api/admin/providers/${encodeURIComponent(id)}/test`, {
        method: 'POST',
        body: {},
        admin: true,
        signal,
      }),
    reports: (signal) => request('/api/admin/reports', { admin: true, signal }),
    resolveReport: (id, signal) =>
      request(`/api/admin/reports/${encodeURIComponent(id)}/resolve`, {
        method: 'POST',
        body: {},
        admin: true,
        signal,
      }),
    sync: (signal) => request('/api/admin/sync', { method: 'POST', body: {}, admin: true, signal }),
    tmdbSearch: (q, signal) => request(`/api/admin/tmdb/search${qs({ q })}`, { admin: true, signal }),
    importTitle: (payload, signal) =>
      request('/api/admin/import', { method: 'POST', body: payload, admin: true, signal }),
  },
};

export function sendProgressBeacon(payload) {
  try {
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    if (navigator.sendBeacon && navigator.sendBeacon('/api/progress', blob)) return true;
  } catch {
    /* fall through to keepalive fetch */
  }
  try {
    fetch('/api/progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      credentials: 'same-origin',
      keepalive: true,
    }).catch(() => {});
  } catch {
    /* ignore */
  }
  return false;
}
