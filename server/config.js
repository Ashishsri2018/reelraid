import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    // Require length >= 2 so a lone '"' value does not slice to '' and
    // silently enable the setting (empty = explicit disable in this app).
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

loadDotEnv(path.join(ROOT, '.env'));

const env = process.env;

function strictNumber(value) {
  if (value === null || value === undefined) return NaN;
  const text = String(value).trim();
  // Reject partial parses (`32abc` -> 32) and hex (`0x10`): only plain decimal
  // integers/floats count as configuration.
  if (!/^-?\d+(\.\d+)?$/.test(text)) return NaN;
  return Number(text);
}

function int(value, fallback) {
  const n = strictNumber(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function positiveInt(value, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const n = int(value, NaN);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

// Hours/minutes TTLs: reject absurd values (`1e-300` -> ~0 ms instantly-expired
// tokens, `1e9` -> effectively infinite) by clamping to a sane range.
function boundedDuration(value, fallback, unitMs, minHoursOrMinutes, maxHoursOrMinutes) {
  const n = strictNumber(value);
  const valid = Number.isFinite(n) && n >= minHoursOrMinutes && n <= maxHoursOrMinutes;
  return (valid ? n : fallback) * unitMs;
}

function hours(value, fallback) {
  return boundedDuration(value, fallback, 3600 * 1000, 0.01, 24 * 365);
}

function minutes(value, fallback) {
  return boundedDuration(value, fallback, 60 * 1000, 0.1, 60 * 24 * 365);
}

const dataDir = path.resolve(ROOT, env.DATA_DIR || 'data');
fs.mkdirSync(dataDir, { recursive: true });

function loadOrCreate(fileName, bytes, envValue) {
  if (envValue) return { value: String(envValue), source: 'env' };
  const file = path.join(dataDir, fileName);
  const readExisting = () => {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) {
      // Tighten permissions on pre-existing files too (L7).
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        /* best-effort */
      }
      return existing;
    }
    return '';
  };
  if (fs.existsSync(file)) {
    const existing = readExisting();
    if (existing) return { value: existing, source: 'file' };
    // Pre-existing EMPTY file (e.g. `touch data/secret.key`): regenerate
    // instead of crashing on the 'wx' EEXIST below (L7 residue). Re-check the
    // size immediately before removing: another process may have just won the
    // first-boot race and written a real secret into this path.
    try {
      if (fs.statSync(file).size === 0) fs.rmSync(file, { force: true });
      else {
        const existing = readExisting();
        if (existing) return { value: existing, source: 'file' };
      }
    } catch {
      /* fall through to the wx write, which will surface any real error */
    }
  }
  const value = crypto.randomBytes(bytes).toString('hex');
  try {
    // 'wx' fails if another process won the first-boot race (L7).
    fs.writeFileSync(file, value + '\n', { mode: 0o600, flag: 'wx' });
    return { value, source: 'generated' };
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      const existing = readExisting();
      if (existing) return { value: existing, source: 'file' };
    }
    throw err;
  }
}

const ADMIN_TOKEN_MIN_LENGTH = 8;
function warnWeakAdminToken(token, source) {
  if (source !== 'env') return;
  if (typeof token !== 'string' || token.length < ADMIN_TOKEN_MIN_LENGTH) {
    console.warn(
      `[config] ADMIN_TOKEN is shorter than ${ADMIN_TOKEN_MIN_LENGTH} characters — use a long random token (e.g. \`openssl rand -hex 18\`).`,
    );
  }
}

const secret = loadOrCreate('secret.key', 32, env.SECRET);
const adminToken = loadOrCreate('admin-token.txt', 18, env.ADMIN_TOKEN);
warnWeakAdminToken(adminToken.value, adminToken.source);

export const config = {
  root: ROOT,
  dataDir,
  // Relative DB_FILE resolves against DATA_DIR (like every other data path), not
  // the process cwd — starting the server from another directory must not create
  // a fresh ./custom.db with no providers/catalog.
  dbFile: env.DB_FILE ? path.resolve(dataDir, env.DB_FILE) : path.join(dataDir, 'reelraid.db'),
  port: positiveInt(env.PORT, 8080, 1, 65535),
  host: env.HOST || '0.0.0.0',
  siteName: env.SITE_NAME || 'Reelraid',
  siteTagline: env.SITE_TAGLINE || 'Movies and series. Press play.',
  secret: secret.value,
  adminToken: adminToken.value,
  adminTokenGenerated: adminToken.source === 'generated',
  adminTokenSource: adminToken.source,
  tmdbKey: (env.TMDB_API_KEY || '').trim(),
  tmdbToken: (env.TMDB_READ_TOKEN || '').trim(),
  tmdbTimeoutMs: positiveInt(env.TMDB_TIMEOUT_MS, 15000, 100, 120000),
  tmdbApiBase: (env.TMDB_API_BASE || 'https://api.themoviedb.org/3').replace(/\/+$/, ''),
  tmdbImageBase: (env.TMDB_IMAGE_BASE || 'https://image.tmdb.org/t/p').replace(/\/+$/, ''),
  collectionsTtlMs: hours(env.COLLECTIONS_TTL_HOURS, 6),
  detailTtlMs: hours(env.DETAIL_TTL_HOURS, 24 * 7),
  seasonTtlMs: hours(env.SEASON_TTL_HOURS, 24 * 7),
  seedEmbeds: env.SEED_EMBED_PROVIDERS !== 'false',
  proxyTokenTtlMs: hours(env.PROXY_TOKEN_TTL_HOURS, 24),
  proxyConnectTimeoutMs: positiveInt(env.PROXY_CONNECT_TIMEOUT_MS, 20000, 100, 120000),
  proxyStreamIdleTimeoutMs: positiveInt(env.PROXY_STREAM_IDLE_TIMEOUT_MS, 60000, 1000, 600000),
  proxyCacheBytes: Math.max(0, int(env.PROXY_CACHE_MB, 32)) * 1024 * 1024,
  proxyAllowHosts: (env.PROXY_ALLOW_HOSTS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  streamCheckTtlMs: hours(env.STREAM_CHECK_TTL_HOURS, 6),
  embedProbeTimeoutMs: positiveInt(env.EMBED_PROBE_TIMEOUT_MS, 15000, 100, 120000),
  embedCheckTtlMs: minutes(env.EMBED_CHECK_TTL_MINUTES, 30),
  ffprobePath: env.FFPROBE_PATH || 'ffprobe',
  version: '1.0.0',
};

export function tmdbConfigured() {
  return Boolean(config.tmdbKey || config.tmdbToken);
}
