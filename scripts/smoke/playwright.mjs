import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Loads Playwright for the manual live smoke scripts. Playwright is not a repo
 * dependency; install it locally or point PLAYWRIGHT_MODULE at its index.mjs.
 */
export async function loadChromium() {
  const spec = process.env.PLAYWRIGHT_MODULE || 'playwright';
  const resolved =
    spec.startsWith('file:') || (!spec.startsWith('.') && !spec.startsWith('/'))
      ? spec
      : pathToFileURL(path.resolve(spec)).href;
  let mod;
  try {
    mod = await import(resolved);
  } catch (err) {
    throw new Error(
      `Playwright is required for live smoke scripts. Install it or set PLAYWRIGHT_MODULE to playwright/index.mjs: ${err.message}`,
      { cause: err },
    );
  }
  const chromium = mod.chromium || mod.default?.chromium;
  if (!chromium) throw new Error('Playwright module did not export chromium.');
  const executablePath =
    process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : '');
  return { chromium, launchOptions: executablePath ? { executablePath } : {} };
}

/** Directory for optional smoke screenshots. */
export function screenshotDir() {
  const dir = process.env.SMOKE_SCREENSHOT_DIR || path.join(os.tmpdir(), 'reelraid-smoke');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
