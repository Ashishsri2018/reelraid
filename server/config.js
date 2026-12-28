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
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

loadDotEnv(path.join(ROOT, '.env'));

const env = process.env;

function int(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

function hours(value, fallback) {
  const n = Number.parseFloat(value ?? '');
  return (Number.isFinite(n) && n > 0 ? n : fallback) * 3600 * 1000;
}

function minutes(value, fallback) {
  const n = Number.parseFloat(value ?? '');
  return (Number.isFinite(n) && n > 0 ? n : fallback) * 60 * 1000;
}

const dataDir = path.resolve(ROOT, env.DATA_DIR || 'data');
fs.mkdirSync(dataDir, { recursive: true });

function loadOrCreate(fileName, bytes, envValue) {
  if (envValue) return { value: envValue, generated: false };
  const file = path.join(dataDir, fileName);
  if (fs.existsSync(file)) {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) return { value: existing, generated: false };
  }
  const value = crypto.randomBytes(bytes).toString('hex');
  fs.writeFileSync(file, value + '\n', { mode: 0o600 });
  return { value, generated: true };
}

const secret = loadOrCreate('secret.key', 32, env.SECRET);
const adminToken = loadOrCreate('admin-token.txt', 18, env.ADMIN_TOKEN);

export const config = {
  root: ROOT,
  dataDir,
  dbFile: env.DB_FILE || path.join(dataDir, 'reelraid.db'),
  port: int(env.PORT, 8080),
  host: env.HOST || '0.0.0.0',
  siteName: env.SITE_NAME || 'Reelraid',
  siteTagline: env.SITE_TAGLINE || 'Movies and series. Press play.',
  secret: secret.value,
  adminToken: adminToken.value,
  adminTokenGenerated: adminToken.generated,
  tmdbKey: (env.TMDB_API_KEY || '').trim(),
  tmdbToken: (env.TMDB_READ_TOKEN || '').trim(),
  tmdbTimeoutMs: int(env.TMDB_TIMEOUT_MS, 15000),
  tmdbImageBase: (env.TMDB_IMAGE_BASE || 'https://image.tmdb.org/t/p').replace(/\/+$/, ''),
  collectionsTtlMs: hours(env.COLLECTIONS_TTL_HOURS, 6),
  detailTtlMs: hours(env.DETAIL_TTL_HOURS, 24 * 7),
  seasonTtlMs: hours(env.SEASON_TTL_HOURS, 24 * 7),
  seedDemo: env.SEED_DEMO !== 'false',
  seedEmbeds: env.SEED_EMBED_PROVIDERS !== 'false',
  proxyTokenTtlMs: hours(env.PROXY_TOKEN_TTL_HOURS, 24),
  proxyConnectTimeoutMs: int(env.PROXY_CONNECT_TIMEOUT_MS, 20000),
  proxyCacheBytes: Math.max(0, int(env.PROXY_CACHE_MB, 32)) * 1024 * 1024,
  proxyAllowHosts: (env.PROXY_ALLOW_HOSTS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  streamCheckTtlMs: hours(env.STREAM_CHECK_TTL_HOURS, 6),
  embedProbeTimeoutMs: int(env.EMBED_PROBE_TIMEOUT_MS, 5000),
  embedCheckTtlMs: minutes(env.EMBED_CHECK_TTL_MINUTES, 30),
  ffprobePath: env.FFPROBE_PATH || 'ffprobe',
  version: '1.0.0',
};

export function tmdbConfigured() {
  return Boolean(config.tmdbKey || config.tmdbToken);
}
