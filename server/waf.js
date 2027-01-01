import crypto from 'node:crypto';
import { config } from './config.js';
import { get, run } from './db.js';
import { mapWithConcurrency } from './util.js';
import { sanitizeUpstreamHeaders } from './auth.js';

/**
 * Embed WAF/framing probe.
 *
 * Third-party embed pages run cross-origin inside an iframe, so the browser cannot read
 * whether the frame is a player, a Cloudflare/DDoS-Guard challenge or an X-Frame-Options
 * error page. This module fetches the same URL server-side (browser User-Agent, bounded
 * timeout/body) and classifies the response. Results are advisory: the viewer still loads
 * the iframe, and the player uses the classification to offer "solve captcha in frame"
 * or "open provider in a new tab, solve it there, then reload".
 */

export const PROBE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const MAX_BODY_BYTES = 65536;
const inFlight = new Map();

export function readBodyLimited(res, maxBytes = MAX_BODY_BYTES, { returnBuffer = false } = {}) {
  if (!res.body) return Promise.resolve(returnBuffer ? Buffer.alloc(0) : '');
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  return (async () => {
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remain = maxBytes - total;
        const slice = value.byteLength > remain ? value.subarray(0, remain) : value;
        chunks.push(Buffer.from(slice));
        total += slice.byteLength;
        if (total >= maxBytes) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
    } catch {
      /* timeout or reset mid-body — classify whatever arrived */
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* already released */
      }
    }
    const buf = Buffer.concat(chunks);
    return returnBuffer ? buf : buf.toString('utf8');
  })();
}

function extractTitle(body) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body || '');
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

function frameTokensAllowUs(tokens) {
  for (const raw of tokens || []) {
    const t = String(raw).trim().toLowerCase();
    if (!t) continue;
    if (t === '*' || t === 'http:' || t === 'https:') return true;
  }
  return false;
}

/** Returns a non-empty reason when CSP frame-ancestors stops Reelraid framing the page. */
export function cspFrameAncestorBlock(csp) {
  if (!csp) return '';
  // Split on ';' (directive separator). Headers.get() joins multiple CSP
  // headers with ', ', so also split before a following frame-ancestors
  // directive: browsers intersect policies, so ANY disallowing occurrence
  // blocks framing (a merged "... 'none', frame-ancestors https:" must not
  // read as allowed just because a later policy allows us).
  const directives = String(csp)
    .split(';')
    .flatMap((part) => part.split(/,\s*(?=frame-ancestors(?:\s|$))/i));
  for (const dir of directives) {
    const trimmed = dir.trim();
    if (!/^frame-ancestors(?:\s|$)/i.test(trimmed)) continue;
    const tokens = trimmed.split(/\s+/).slice(1).map((tk) => tk.replace(/,$/, ''));
    if (!tokens.length) continue; // empty source list is ignored by browsers
    if (!frameTokensAllowUs(tokens)) {
      return `CSP frame-ancestors ${tokens.slice(0, 3).join(' ')}${tokens.length > 3 ? ' …' : ''}`;
    }
  }
  return '';
}

/** Returns a reason string when X-Frame-Options / CSP frame-ancestors block cross-origin framing. */
export function analyzeFrameHeaders(headers) {
  const xfo = String(headers.get('x-frame-options') || '').trim().toLowerCase();
  if (xfo === 'deny') return 'X-Frame-Options: DENY';
  if (xfo === 'sameorigin') return 'X-Frame-Options: SAMEORIGIN';
  const csp = headers.get('content-security-policy') || '';
  return cspFrameAncestorBlock(csp);
}

/**
 * Classifies a WAF / bot-check response.
 * Returns null for ordinary pages, otherwise { vendor, kind, label, detail, captcha }.
 * `captcha: true` means a human can plausibly clear it in a top-level browser tab.
 */
export function detectWaf(status, headers, body = '') {
  const h = headers;
  const low = String(body || '').toLowerCase();
  const title = extractTitle(body);
  const tl = title.toLowerCase();
  const server = String(h.get('server') || '').toLowerCase();
  const mitigated = String(h.get('cf-mitigated') || '').toLowerCase();
  const non2xx = status >= 400;

  const cloudflareChallenge = () => ({
    vendor: 'cloudflare',
    kind: 'challenge',
    label: 'Cloudflare check',
    detail: 'Cloudflare human verification page',
    captcha: true,
  });
  const cloudflareBlock = () => ({
    vendor: 'cloudflare',
    kind: 'blocked',
    label: 'Cloudflare block',
    detail: 'Cloudflare blocked the request',
    captcha: false,
  });

  // Cloudflare managed challenge / "Just a moment..." / Turnstile interstitial.
  if (mitigated.includes('challenge')) return cloudflareChallenge();
  if (/just a moment/i.test(title) || /attention required!\s*\|\s*cloudflare/i.test(title)) {
    const human =
      /verify you are human|just a moment|challenge-platform|enable javascript and cookies|turnstile|checking if the site connection is secure|challenges\.cloudflare\.com/i.test(
        low,
      );
    return human ? cloudflareChallenge() : cloudflareBlock();
  }
  if (
    non2xx &&
    (server.includes('cloudflare') || mitigated) &&
    (/(just a moment|enable javascript and cookies to continue|checking your browser|verify you are human|challenge-platform|challenges\.cloudflare\.com)/i.test(
      low,
    ) ||
      /error 10(15|20|27)/i.test(low))
  ) {
    return /error 10(15|20|27)|sorry, you have been blocked/i.test(low) ? cloudflareBlock() : cloudflareChallenge();
  }

  // DDoS-Guard.
  if (/ddos-guard/i.test(title) || low.includes('check.ddos-guard.net') || (non2xx && server.includes('ddos-guard'))) {
    return {
      vendor: 'ddos-guard',
      kind: 'challenge',
      label: 'DDoS-Guard check',
      detail: 'DDoS-Guard browser check',
      captcha: true,
    };
  }

  // Sucuri.
  if (/sucuri website firewall/i.test(title) || /sucuri website firewall - access denied/i.test(low)) {
    return {
      vendor: 'sucuri',
      kind: 'blocked',
      label: 'Sucuri firewall',
      detail: 'Sucuri firewall blocked the request',
      captcha: false,
    };
  }

  // Imperva / Incapsula.
  if (/incapsula incident id|request unsuccessful\. incapsula/i.test(low)) {
    return {
      vendor: 'imperva',
      kind: 'blocked',
      label: 'Imperva block',
      detail: 'Imperva blocked the request',
      captcha: false,
    };
  }

  // DataDome (only its captcha interstitial, not the normal bot-detection script tag).
  if (/geo\.captcha-delivery\.com|captcha-delivery\.com\/captcha/i.test(low) || (non2xx && /datadome/i.test(low + server))) {
    return {
      vendor: 'datadome',
      kind: 'challenge',
      label: 'DataDome check',
      detail: 'DataDome verification page',
      captcha: true,
    };
  }

  // PerimeterX / HUMAN.
  if (/px-captcha|_pxcaptcha|captcha\.px-cdn\.net/i.test(low)) {
    return {
      vendor: 'perimeterx',
      kind: 'captcha',
      label: 'PerimeterX captcha',
      detail: 'PerimeterX captcha challenge',
      captcha: true,
    };
  }

  // AWS WAF.
  if (/awswafcookiedomainlist|awswafintegration|awswaf\/challenge\.js|\/challenge\.js\?.*awswaf/i.test(low)) {
    return {
      vendor: 'aws-waf',
      kind: 'challenge',
      label: 'AWS WAF check',
      detail: 'AWS WAF challenge page',
      captcha: true,
    };
  }

  // Akamai.
  if (/access denied/i.test(low) && /reference #\d+\.[0-9a-f]+/i.test(low)) {
    return {
      vendor: 'akamai',
      kind: 'blocked',
      label: 'Akamai block',
      detail: 'Akamai blocked the request',
      captcha: false,
    };
  }

  // Generic "blocked / access denied" pages (non-2xx only so player pages that merely contain words don't trip).
  if (non2xx && /^(access denied|forbidden|request blocked|too many requests)/i.test(title)) {
    return {
      vendor: 'http',
      kind: 'blocked',
      label: 'Access blocked',
      detail: title || `HTTP ${status}`,
      captcha: false,
    };
  }

  // Captcha widgets embedded in an otherwise 200 page (Turnstile / reCAPTCHA / hCaptcha / Friendly Captcha / ALTCHA).
  const widget =
    /class=["'][^"']*\b(g-recaptcha|h-captcha|cf-turnstile|frc-captcha|altcha)\b/i.test(body) ||
    /(?:grecaptcha|hcaptcha|turnstile)\.render\s*\(/i.test(body);
  if (widget) {
    let vendor = 'captcha';
    let label = 'CAPTCHA';
    if (/cf-turnstile|turnstile\.render|challenges\.cloudflare\.com/i.test(body)) {
      vendor = 'cloudflare';
      label = 'Cloudflare Turnstile';
    } else if (/g-recaptcha|grecaptcha\.render/i.test(body)) {
      vendor = 'captcha';
      label = 'reCAPTCHA';
    } else if (/h-captcha|hcaptcha\.render/i.test(body)) {
      vendor = 'captcha';
      label = 'hCaptcha';
    } else if (/frc-captcha/i.test(body)) {
      vendor = 'captcha';
      label = 'Friendly Captcha';
    }
    return {
      vendor,
      kind: 'captcha',
      label,
      detail: 'Page includes a CAPTCHA widget',
      captcha: true,
    };
  }

  return null;
}

export function classifyEmbedResponse({ status, headers, body = '', finalUrl = '' }) {
  const waf = detectWaf(status, headers, body);
  const frameReason = analyzeFrameHeaders(headers);
  const frameBlocked = Boolean(frameReason);
  const httpStatus = Number.isFinite(status) ? status : null;

  let probeStatus = 'ok';
  // Framing headers on a challenge response describe the challenge page, not the
  // player behind it: a real browser may clear the check and then frame the player
  // normally. Only treat framing as a hard block when no solvable check is present.
  if (frameBlocked && !waf?.captcha) probeStatus = 'frame_blocked';
  else if (waf?.captcha) probeStatus = 'challenge';
  else if (waf) probeStatus = 'blocked';
  else if (httpStatus !== null && httpStatus >= 400) probeStatus = 'http_error';

  return {
    status: probeStatus,
    httpStatus,
    finalUrl,
    frameBlocked,
    frameReason: frameReason || '',
    waf,
    detail: httpStatus !== null ? `HTTP ${httpStatus}` : '',
    checkedAt: Date.now(),
  };
}

function cacheKey(url, headers) {
  const entries = Object.entries(headers || {}).sort(([a], [b]) => a.localeCompare(b));
  return crypto.createHash('sha256').update(`${url}|${JSON.stringify(entries)}`).digest('hex');
}

function readCache(key) {
  const row = get('SELECT payload, checked_at FROM embed_checks WHERE url_hash = ?', key);
  if (!row) return null;
  if (Date.now() - row.checked_at > config.embedCheckTtlMs) return null;
  try {
    return { ...JSON.parse(row.payload), checkedAt: row.checked_at, cached: true };
  } catch {
    return null;
  }
}

function writeCache(key, result) {
  run(
    `INSERT INTO embed_checks (url_hash, status, payload, checked_at) VALUES (?,?,?,?)
     ON CONFLICT(url_hash) DO UPDATE SET status = excluded.status, payload = excluded.payload, checked_at = excluded.checked_at`,
    key,
    result.status || 'unreachable',
    JSON.stringify(result),
    result.checkedAt || Date.now(),
  );
  if (Math.random() < 0.05) {
    run('DELETE FROM embed_checks WHERE checked_at < ?', Date.now() - 7 * 86400 * 1000);
  }
}

function failedProbe(detail) {
  return {
    status: 'unreachable',
    httpStatus: null,
    finalUrl: '',
    frameBlocked: false,
    frameReason: '',
    waf: null,
    detail,
    checkedAt: Date.now(),
  };
}

let fetchPublicFn = null;
async function fetchPublicUrl(url, opts) {
  if (!fetchPublicFn) {
    const mod = await import('./proxy.js');
    fetchPublicFn = mod.fetchPublic;
  }
  return fetchPublicFn(url, opts);
}

async function runProbe(parsed, headers = {}) {
  let res;
  try {
    // Guarded fetch (H1): validates start URL + every redirect hop, pins DNS.
    res = await fetchPublicUrl(parsed.href, {
      headers: {
        'User-Agent': PROBE_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        ...headers,
      },
      signal: AbortSignal.timeout(config.embedProbeTimeoutMs),
    });
  } catch (err) {
    if (err?.name === 'ProxyError' || err?.status === 403 || err?.status === 400) {
      return failedProbe('Probe refused: private or invalid upstream.');
    }
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return failedProbe(timedOut ? 'Probe timed out' : `Probe failed: ${err?.message || 'network error'}`);
  }

  const body = await readBodyLimited(res);
  const finalUrl = res.url || parsed.href;
  const result = classifyEmbedResponse({ status: res.status, headers: res.headers, body, finalUrl });
  // Server-side fetch cannot judge HTML if it came back empty, but status/frame/WAF headers still apply.
  return result;
}

/** Probes (or reads cached) embed WAF/framing status for one URL. Never throws. */
export async function probeEmbed(url, headers = {}, { useCache = true } = {}) {
  // Strip non-allowlisted headers (Authorization/Cookie/…) before probing.
  headers = sanitizeUpstreamHeaders(headers);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return failedProbe('Invalid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return failedProbe('Only http(s) URLs are supported');

  const key = cacheKey(parsed.href, headers);
  if (useCache) {
    const hit = readCache(key);
    if (hit) return hit;
  }
  if (inFlight.has(key)) return inFlight.get(key);

  const job = runProbe(parsed, headers)
    .then((result) => {
      // Unreachable (timeout/network) is transient: don't pin it for the TTL.
      if (result?.status !== 'unreachable') {
        try {
          writeCache(key, result);
        } catch {
          /* cache is best-effort */
        }
      }
      return result;
    })
    .catch((err) => failedProbe(`Probe failed: ${err?.message || 'error'}`))
    .finally(() => inFlight.delete(key));
  inFlight.set(key, job);
  return job;
}

// Bounded fan-out for advisory embed probes: a single watch request with many
// embed providers must not burst every provider connection at once (battery /
// bandwidth burst + competing with playback startup).
const EMBED_PROBE_CONCURRENCY = 4;

/**
 * Adds `embedProbe` to every embed source in place with bounded concurrency.
 * Direct sources are untouched. Provider headers live on a non-enumerable `_probeHeaders`
 * property set by resolveSources so they are never serialized to the browser.
 */
export async function annotateEmbedSources(sources, { useCache = true } = {}) {
  const embeds = (sources || []).filter((s) => s && s.mode === 'embed' && typeof s.url === 'string');
  await mapWithConcurrency(embeds, EMBED_PROBE_CONCURRENCY, async (s) => {
    s.embedProbe = await probeEmbed(s.url, s._probeHeaders || {}, { useCache });
  });
  return sources;
}

export function describeEmbedProbe(probe) {
  if (!probe) return 'No probe result.';
  const code = probe.httpStatus ?? '—';
  if (probe.status === 'unreachable') return probe.detail || 'Probe failed.';
  const waf = probe.waf;
  const frame = probe.frameBlocked ? probe.frameReason || 'framing blocked' : '';
  switch (probe.status) {
    case 'ok':
      return `Embed page responded ${code}; framing headers allow Reelraid. Server probes cannot see browser-only checks.`;
    case 'frame_blocked':
      return `Blocks embedding (${frame})${waf ? ` · ${waf.label}` : ''} (HTTP ${code}). Viewers can open it in a new tab${
        waf?.captcha ? ' and solve the captcha there' : ''
      }.`;
    case 'challenge':
      return `${waf?.label || 'Verification check'} (HTTP ${code})${frame ? ` · Blocks embedding (${frame}) while the check is shown` : ''}. Viewers can solve the captcha in the frame or open a new tab.`;
    case 'blocked':
      return `${waf?.label || 'WAF block'} (HTTP ${code})${frame ? ` · ${frame}` : ''}. Server probe was blocked; a real browser may still load it or ask for verification.`;
    case 'http_error':
      return `Embed page responded HTTP ${code}.`;
    default:
      return `Embed probe status: ${probe.status} (HTTP ${code}).`;
  }
}
