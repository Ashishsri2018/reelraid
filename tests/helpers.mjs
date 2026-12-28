import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Asks the OS for an unused TCP port on loopback. */
export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Starts the real server entry point in a child process with an isolated DATA_DIR,
 * TMDB disabled, and a known admin token. Waits until /api/health answers.
 */
export async function startTestServer(overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reelraid-test-'));
  const port = await getFreePort();
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    TMDB_API_KEY: '',
    TMDB_READ_TOKEN: '',
    ADMIN_TOKEN: 'test-admin-token',
    SECRET: 'test-secret',
    SEED_DEMO: 'true',
    PROXY_ALLOW_HOSTS: '',
    // Tests always exercise readable sources, never a stale local dist build.
    PUBLIC_DIR: 'public',
    REELRAID_ALLOW_PRIVATE_FETCH: '1',
    ...overrides,
  };
  const child = spawn(process.execPath, ['--no-warnings', 'server/index.js'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => {
    logs += d;
  });
  child.stderr.on('data', (d) => {
    logs += d;
  });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  let up = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early (code ${child.exitCode}):\n${logs}`);
    }
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        up = true;
        break;
      }
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!up) {
    child.kill('SIGKILL');
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw new Error(`Server did not start in time:\n${logs}`);
  }

  return {
    base,
    port,
    dataDir,
    child,
    get logs() {
      return logs;
    },
    async stop() {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await Promise.race([
          new Promise((r) => child.once('exit', r)),
          new Promise((r) => setTimeout(r, 5000)),
        ]);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/**
 * Minimal HTTP client with an rr_cid cookie jar and an optional admin bearer token.
 * Parses JSON responses opportunistically; non-JSON bodies are left in `text`.
 */
export class Session {
  constructor(base, { token = '' } = {}) {
    this.base = base;
    this.token = token;
    this.cookie = '';
  }

  async request(pathname, { method = 'GET', body, headers = {}, raw } = {}) {
    const h = { ...headers };
    if (this.cookie) h.Cookie = this.cookie;
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    let payload;
    if (raw !== undefined) {
      payload = raw;
      if (!h['Content-Type']) h['Content-Type'] = 'application/json';
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      h['Content-Type'] = 'application/json';
    }
    const res = await fetch(this.base + pathname, { method, headers: h, body: payload });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const [pair] = sc.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0 && pair.slice(0, eq).trim() === 'rr_cid') this.cookie = pair.trim();
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    return { status: res.status, headers: res.headers, text, json, setCookies };
  }

  get(pathname, opts) {
    return this.request(pathname, { ...opts, method: 'GET' });
  }

  post(pathname, body, opts = {}) {
    return this.request(pathname, { ...opts, method: 'POST', body });
  }

  del(pathname, opts) {
    return this.request(pathname, { ...opts, method: 'DELETE' });
  }
}
