// Live AIO Metadata MAL click smoke (network + Playwright required; not part of npm test).
// Verifies an AIO MAL card with real IMDb/TMDB ids posts those only and never sends the
// wrapper mal: genericId that used to trigger 400 unsupported_id.
// Run: PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node scripts/smoke/stremio-mal-click.mjs
import { startTestServer } from '../../tests/helpers.mjs';
import { loadChromium } from './playwright.mjs';

const MANIFEST_URL =
  'https://aiometadata.elfhosted.com/stremio/12fbda89-de0b-4fcc-a774-611d8956ad8d/manifest.json';

const srv = await startTestServer();
const { chromium, launchOptions } = await loadChromium();
const browser = await chromium.launch(launchOptions);
let failed = 0;
const check = (cond, msg) => {
  if (!cond) {
    failed += 1;
    console.error('FAIL:', msg);
  } else {
    console.log('ok:', msg);
  }
};

const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
try {
  await page.goto(srv.base, { waitUntil: 'domcontentloaded' });
  await page.locator('.nav-settings').click();
  const modal = page.locator('[role="dialog"][aria-label="Settings"]');
  await modal.waitFor();
  const master = modal.locator('input[name="stremioEnabled"]');
  if (!(await master.isChecked())) await master.check();
  await modal.locator('input[name="stremioAddonUrl"]').fill(MANIFEST_URL);
  await modal.locator('.settings-addon-add').click();
  await modal.locator('.settings-addon-status.is-ok').waitFor({ timeout: 30000 });
  await modal.getByRole('button', { name: 'Save settings' }).click();
  await modal.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.querySelectorAll('.stremio-rows .row').length === 8, null, {
    timeout: 45000,
  });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.stremio-rows .row')].every(
        (r) => r.querySelectorAll('.card-stremio').length >= 10,
      ),
    null,
    { timeout: 45000 },
  );

  const row = page
    .locator('.stremio-rows .row', { has: page.locator('.row-title', { hasText: 'MAL Top Series' }) })
    .first();
  const card = row
    .locator('.card-stremio', { has: page.locator('.card-title', { hasText: 'Fullmetal Alchemist: Brotherhood' }) })
    .first();
  check((await card.count()) === 1, 'Fullmetal Alchemist: Brotherhood card exists in MAL Top Series');
  await card.scrollIntoViewIfNeeded();
  const responsePromise = page.waitForResponse(
    (res) => res.url().includes('/api/stremio/resolve'),
    { timeout: 15000 },
  );
  await card.click();
  const response = await responsePromise;
  const requestBody = JSON.parse(response.request().postData() || '{}');
  const responseText = await response.text();
  console.log('resolve request:', JSON.stringify(requestBody));
  console.log('resolve response:', response.status(), responseText);

  check(
    requestBody.type === 'series' &&
      requestBody.imdbId === 'tt1355642' &&
      requestBody.tmdbId === 31911 &&
      !Object.hasOwn(requestBody, 'genericId'),
    `FMA post sends only IMDb/TMDB ids without genericId (${JSON.stringify(requestBody)})`,
  );
  check(
    response.status() !== 400 &&
      !responseText.includes('unsupported_id') &&
      !responseText.includes('mal: ids cannot be matched'),
    `FMA resolve is not rejected as an unsupported mal: id (HTTP ${response.status()})`,
  );
  await page.waitForTimeout(1000);
  const note = (await page.locator('.stremio-home-status').textContent().catch(() => '')) || '';
  check(
    !/mal: ids cannot be matched/i.test(note),
    `home status does not show the old mal: error (${note.trim()})`,
  );
} finally {
  await browser.close();
  await srv.stop();
}

if (failed) process.exit(1);
console.log('All AIO MAL click smoke checks passed.');
