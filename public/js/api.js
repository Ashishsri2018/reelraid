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

function withTimeoutSignal(signal, timeoutMs = REQUEST_TIMEOUT_MS) {
  if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') return signal;
  const timed = AbortSignal.timeout(timeoutMs);
  if (!signal) return timed;
  // AbortSignal.any is widely available; fall back to manual chaining otherwise.
  if (typeof AbortSignal.any === 'function') {
    try { return AbortSignal.any([signal, timed]); } catch { return signal; }
  }
  return signal;
}

async function request(path, { method = 'GET', body, admin = false, signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (admin) {
    const token = getAdminToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
      signal: withTimeoutSignal(signal, timeoutMs),
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new ApiError('Network error — the server did not answer.', 0, 'network');
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    throw new ApiError(data?.error?.message || `Request failed (${res.status}).`, res.status, data?.error?.code || 'error');
  }
  return data;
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
    auth: (token) => request('/api/admin/auth', { method: 'POST', body: { token } }),
    overview: () => request('/api/admin/overview', { admin: true }),
    providers: () => request('/api/admin/providers', { admin: true }),
    saveProvider: (payload) => request('/api/admin/providers', { method: 'POST', body: payload, admin: true }),
    deleteProvider: (id) => request(`/api/admin/providers/${encodeURIComponent(id)}`, { method: 'DELETE', admin: true }),
    testProvider: (payload) => request('/api/admin/providers/test', { method: 'POST', body: payload, admin: true }),
    testProviderById: (id) => request(`/api/admin/providers/${encodeURIComponent(id)}/test`, { method: 'POST', body: {}, admin: true }),
    reports: () => request('/api/admin/reports', { admin: true }),
    resolveReport: (id) => request(`/api/admin/reports/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: {}, admin: true }),
    sync: () => request('/api/admin/sync', { method: 'POST', body: {}, admin: true }),
    tmdbSearch: (q) => request(`/api/admin/tmdb/search${qs({ q })}`, { admin: true }),
    importTitle: (payload) => request('/api/admin/import', { method: 'POST', body: payload, admin: true }),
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
