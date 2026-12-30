// Live AIO Metadata smoke (network + Playwright required; not part of npm test).
// Run: PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node scripts/smoke/stremio-aio.mjs
import { startTestServer } from '../../tests/helpers.mjs';
import { loadChromium, screenshotDir } from './playwright.mjs';

const MANIFEST_URL =
  'https://aiometadata.elfhosted.com/stremio/12fbda89-de0b-4fcc-a774-611d8956ad8d/manifest.json';

const srv = await startTestServer();
const { chromium, launchOptions } = await loadChromium();
const browser = await chromium.launch(launchOptions);
const shots = screenshotDir();
const pageErrors = [];
const consoleErrors = [];
let failed = 0;
const check = (cond, msg) => {
  if (!cond) {
    failed += 1;
    console.error('FAIL:', msg);
  } else {
    console.log('ok:', msg);
  }
};

const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
page.on('pageerror', (err) => pageErrors.push(String(err)));
page.on('console', (msg) => {
  if (msg.type() === 'error') consoleErrors.push(msg.text());
});
const defaultHomeRequests = [];
const catalogRequests = [];
page.on('request', (req) => {
  const url = new URL(req.url());
  if (url.pathname === '/api/home' || url.pathname === '/api/list') defaultHomeRequests.push(url.pathname);
  if (url.pathname.includes('/catalog/')) catalogRequests.push(url.href);
});
const hasCatalogRequest = (fragment) =>
  catalogRequests.some((u) => {
    try {
      return decodeURIComponent(u).includes(fragment);
    } catch {
      return u.includes(fragment);
    }
  });

const rowByTitle = (title) =>
  page.locator('.stremio-rows .row', { has: page.locator('.row-title', { hasText: title }) }).first();

try {
  await page.goto(srv.base, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.nav-settings');
  await page.locator('.nav-settings').click();
  const modal = page.locator('[role="dialog"][aria-label="Settings"]');
  await modal.waitFor();

  const master = modal.locator('input[name="stremioEnabled"]');
  if (!(await master.isChecked())) await master.check();
  await modal.locator('input[name="stremioAddonUrl"]').fill(MANIFEST_URL);
  await modal.locator('.settings-addon-add').click();
  await modal.locator('.settings-addon-status.is-ok').waitFor({ timeout: 30000 });
  const status = (await modal.locator('.settings-addon-status').textContent()) || '';
  check(/Added AIO — enabled automatically\./.test(status), `AIO auto-enabled while master switch is on (${status})`);
  const addonRow = modal.locator('.settings-addon', { hasText: 'AIO' }).first();
  check((await addonRow.count()) === 1, 'AIO addon row is rendered');
  check(await addonRow.locator('.settings-addon-switch').isChecked(), 'AIO addon switch is checked');
  const metaText = (await addonRow.locator('.settings-addon-meta').textContent()) || '';
  check(/v4\.3\./.test(metaText) && /catalogs/.test(metaText) && /aiometadata\.elfhosted\.com/.test(metaText), `addon metadata shows host/version/catalogs (${metaText})`);

  defaultHomeRequests.length = 0;
  catalogRequests.length = 0;
  await modal.getByRole('button', { name: 'Save settings' }).click();
  await modal.waitFor({ state: 'detached', timeout: 10000 });

  await page.waitForFunction(
    () => document.querySelectorAll('.stremio-rows .row').length === 8,
    null,
    { timeout: 45000 },
  );
  await page.waitForFunction(
    () => [...document.querySelectorAll('.stremio-rows .row')].every((row) => row.querySelectorAll('.card-stremio').length >= 10),
    null,
    { timeout: 45000 },
  );
  const rowTitles = await page.locator('.stremio-rows .row-title').allTextContents();
  console.log('rows:', rowTitles);
  const expectedTitles = [
    'AIO · TVDB Trending · Series',
    'AIO · TVDB Trending · Movies',
    'AIO · TMDB Popular · Movies',
    'AIO · TMDB Popular · Series',
    'AIO · TMDB Top Rated · Movies',
    'AIO · TMDB Top Rated · Series',
    'AIO · MAL Top Movies · Anime',
    'AIO · MAL Top Series · Anime',
  ];
  check(
    expectedTitles.every((title) => rowTitles.includes(title)) && rowTitles.length === expectedTitles.length,
    'eight AIO catalog rows including MAL anime rows rendered',
  );
  check(
    !rowTitles.some((t) => /Search|Calendar|More Like This/.test(t)),
    'required search/calendar/similar catalogs are skipped',
  );
  check(
    hasCatalogRequest('/catalog/series/tvdb.trending/genre=Action.json') &&
      hasCatalogRequest('/catalog/movie/tvdb.trending/genre=Action.json'),
    'required TVDB Trending rows requested their default genre=Action',
  );
  check(
    hasCatalogRequest('/catalog/movie/tmdb.top/genre=Action.json') &&
      hasCatalogRequest('/catalog/movie/tmdb.top_rated/genre=Action.json') &&
      hasCatalogRequest('/catalog/series/tmdb.top/genre=Action & Adventure.json') &&
      hasCatalogRequest('/catalog/series/tmdb.top_rated/genre=Action & Adventure.json'),
    'optional TMDB rows requested their manifest default genre instead of All',
  );
  check(
    !hasCatalogRequest('genre=All.json'),
    'no AIO row sent a synthetic genre=All',
  );
  check(
    !/\/catalog\/(movie|series)\/tmdb\.(top|top_rated)\.json/.test(
      catalogRequests.map((u) => {
        try {
          return decodeURIComponent(u);
        } catch {
          return u;
        }
      }).join(' '),
    ),
    'optional TMDB rows did not request a bare catalog',
  );
  check(
    hasCatalogRequest('/catalog/anime/mal.top_movies.json') &&
      hasCatalogRequest('/catalog/anime/mal.top_series.json'),
    'MAL anime rows requested /catalog/anime/... endpoints',
  );
  check(
    !catalogRequests.some((u) => /\/catalog\/anime\/mal\.top_(movies|series)\/genre=/.test(u)),
    'MAL rows with only placeholder None did not request a fake genre filter',
  );
  const animeLabels = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.stremio-rows .row')];
    const find = (name) => rows.find((r) => r.querySelector('.row-title')?.textContent?.includes(name));
    return {
      movies: find('MAL Top Movies')?.querySelector('.card-stremio .card-meta')?.textContent?.trim() || '',
      series: find('MAL Top Series')?.querySelector('.card-stremio .card-meta')?.textContent?.trim() || '',
    };
  });
  check(animeLabels.movies.endsWith('Movie') && animeLabels.series.endsWith('Series'), `MAL anime cards keep movie/series item types (${JSON.stringify(animeLabels)})`);

  const menuAudit = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.stremio-rows .row')];
    return rows.map((row) => {
      const select = row.querySelector('.row-stremio-genre');
      return {
        title: row.querySelector('.row-title')?.textContent?.trim() || '',
        hasCustomMenu: Boolean(select?.classList.contains('menu-select')),
        hasTrigger: Boolean(select?.querySelector('.menu-select-trigger')),
        hasNativeSelect: Boolean(row.querySelector('select.row-stremio-genre, select')),
        hasControls: Boolean(row.querySelector('.row-stremio-controls')),
        label: select?.querySelector('.menu-select-label')?.textContent?.trim() || '',
      };
    });
  });
  const tvdbRows = menuAudit.filter((r) => /TVDB Trending/.test(r.title));
  const tmdbRows = menuAudit.filter((r) => /TMDB (Popular|Top Rated)/.test(r.title));
  const malRows = menuAudit.filter((r) => /MAL Top/.test(r.title));
  const tmdbLabelFor = (title) => (/TMDB .* · Series/.test(title) ? 'Action & Adventure' : 'Action');
  check(
    menuAudit.length === 8 &&
      tvdbRows.length === 2 &&
      tvdbRows.every(
        (r) => r.hasCustomMenu && r.hasTrigger && !r.hasNativeSelect && r.label === 'Action',
      ) &&
      tmdbRows.length === 4 &&
      tmdbRows.every(
        (r) =>
          r.hasCustomMenu &&
          r.hasTrigger &&
          !r.hasNativeSelect &&
          r.label === tmdbLabelFor(r.title),
      ) &&
      malRows.length === 2 &&
      malRows.every((r) => !r.hasCustomMenu && !r.hasTrigger && !r.hasNativeSelect && !r.hasControls),
    `TVDB and TMDB rows use custom menu-select defaulting to their declared default genres, MAL rows hide the genre menu (${JSON.stringify(menuAudit)})`,
  );
  const collapsedAudit = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.stremio-rows .row')];
    return {
      moreButtons: document.querySelectorAll('.stremio-rows .row-stremio-more').length,
      visibleMoreButtons: [...document.querySelectorAll('.stremio-rows .row-stremio-more')].filter(
        (btn) => btn.offsetParent !== null,
      ).length,
      expandedCount: rows.filter((row) => row.classList.contains('is-expanded')).length,
    };
  });
  check(
    collapsedAudit.moreButtons > 0 &&
      collapsedAudit.moreButtons <= 8 &&
      collapsedAudit.visibleMoreButtons === 0 &&
      collapsedAudit.expandedCount === 0,
    `collapsed rows hide Load more until expanded (${JSON.stringify(collapsedAudit)})`,
  );
  const homeHidden = await page.locator('.home-default').evaluate((el) => el.classList.contains('hidden'));
  check(homeHidden, 'default hidden home stays hidden while Stremio rows render');
  check(defaultHomeRequests.length === 0, `no /api/home or /api/list traffic after Stremio takeover (${defaultHomeRequests.join(', ')})`);

  // Required AIO TVDB row: menu exposes real genres only (no fake All) and starts on Action.
  const tvdbRow = rowByTitle('AIO · TVDB Trending · Series');
  let tvdbTrigger = tvdbRow.locator('.row-stremio-genre .menu-select-trigger');
  await tvdbTrigger.scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
  await tvdbTrigger.click();
  const tvdbMenu = tvdbRow.locator('.row-stremio-genre .menu-select-menu');
  await tvdbMenu.waitFor({ state: 'visible' });
  const tvdbMenuAudit = await page.evaluate(() => {
    const open = document.querySelector('.row-stremio-genre .menu-select-menu:not(.hidden)');
    const labels = [...(open?.querySelectorAll('.menu-select-option') || [])].map((opt) =>
      opt.textContent?.replace(/\s+/g, ' ').trim() || '',
    );
    const selected = open?.querySelector('.menu-select-option.is-selected');
    return {
      firstLabel: labels[0] || '',
      labels,
      selectedLabel: selected?.textContent?.replace(/\s+/g, ' ').trim() || '',
    };
  });
  check(
    tvdbMenuAudit.selectedLabel === 'Action' &&
      tvdbMenuAudit.firstLabel === 'Action' &&
      !tvdbMenuAudit.labels.includes('All') &&
      tvdbMenuAudit.labels.length > 5,
    `TVDB Trending menu defaults to Action and has no fake All option (${JSON.stringify(tvdbMenuAudit)})`,
  );
  await page.keyboard.press('Escape');
  await tvdbMenu.waitFor({ state: 'hidden' });

  // Custom genre menu: open, inspect options/selection, pick Adventure then default Action.
  const targetTitle = 'AIO · TMDB Popular · Movies';
  let row = rowByTitle(targetTitle);
  let trigger = row.locator('.row-stremio-genre .menu-select-trigger');
  // Let Playwright's scroll-into-view settle before opening; open menus dismiss on scroll.
  await trigger.scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
  await trigger.click();
  const menu = row.locator('.row-stremio-genre .menu-select-menu');
  await menu.waitFor({ state: 'visible' });
  check((await trigger.getAttribute('aria-expanded')) === 'true', 'genre menu opens with aria-expanded=true');
  const menuAuditOpen = await page.evaluate(() => {
    const open = document.querySelector('.row-stremio-genre .menu-select-menu:not(.hidden)');
    const options = [...(open?.querySelectorAll('.menu-select-option') || [])];
    const selected = open?.querySelector('.menu-select-option.is-selected');
    const rect = open?.getBoundingClientRect();
    return {
      firstLabel: options[0]?.textContent?.replace(/\s+/g, ' ').trim() || '',
      labels: options.map((opt) => opt.textContent?.replace(/\s+/g, ' ').trim() || ''),
      optionCount: options.length,
      selectedLabel: selected?.textContent?.replace(/\s+/g, ' ').trim() || '',
      inViewport: Boolean(rect && rect.left >= 0 && rect.right <= window.innerWidth && rect.top >= 0 && rect.bottom <= window.innerHeight),
    };
  });
  check(
    menuAuditOpen.firstLabel === 'Action' &&
      menuAuditOpen.selectedLabel === 'Action' &&
      !menuAuditOpen.labels.includes('All') &&
      menuAuditOpen.optionCount > 5,
    `genre menu lists Action first (default) and has no All option (${JSON.stringify(menuAuditOpen)})`,
  );
  check(menuAuditOpen.inViewport, 'genre menu popover stays inside the viewport');
  await menu.locator('.menu-select-option', { hasText: /^Adventure$/ }).click();
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.stremio-rows .row')].some(
        (row) =>
          row.querySelector('.row-title')?.textContent?.includes('AIO · TMDB Popular · Movies') &&
          row.querySelector('.menu-select-label')?.textContent?.trim() === 'Adventure',
      ),
    null,
    { timeout: 30000 },
  );
  await page.waitForFunction(
    () => {
      const row = [...document.querySelectorAll('.stremio-rows .row')].find((r) =>
        r.querySelector('.row-title')?.textContent?.includes('AIO · TMDB Popular · Movies'),
      );
      return row && row.querySelectorAll('.card-stremio').length >= 1;
    },
    null,
    { timeout: 30000 },
  );
  check(
    hasCatalogRequest('/catalog/movie/tmdb.top/genre=Adventure.json'),
    'picking Adventure requests the filtered genre=Adventure page',
  );
  row = rowByTitle(targetTitle);
  trigger = row.locator('.row-stremio-genre .menu-select-trigger');
  check(
    (await trigger.locator('.menu-select-label').textContent())?.trim() === 'Adventure',
    'genre menu displays Adventure after selection',
  );
  const adventureCardCount = await row.locator('.card-stremio').count();
  check(adventureCardCount >= 1, `Adventure-filtered row rendered cards (${adventureCardCount})`);
  await trigger.scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
  await trigger.click();
  await row.locator('.row-stremio-genre .menu-select-menu').waitFor({ state: 'visible' });
  await row.locator('.row-stremio-genre .menu-select-menu .menu-select-option', { hasText: /^Action$/ }).click();
  await page.waitForFunction(
    () => {
      const row = [...document.querySelectorAll('.stremio-rows .row')].find((r) =>
        r.querySelector('.row-title')?.textContent?.includes('AIO · TMDB Popular · Movies'),
      );
      return (
        row &&
        row.querySelector('.menu-select-label')?.textContent?.trim() === 'Action' &&
        row.querySelectorAll('.card-stremio').length >= 10
      );
    },
    null,
    { timeout: 30000 },
  );
  check(
    hasCatalogRequest('/catalog/movie/tmdb.top/genre=Action.json'),
    'picking default Action restores the genre=Action page',
  );

  // Expand the row into multiline cards, load more in place, then collapse again.
  row = rowByTitle(targetTitle);
  await row.scrollIntoViewIfNeeded();
  const beforeExpand = await page.evaluate((title) => {
    const row = [...document.querySelectorAll('.stremio-rows .row')].find((r) =>
      r.querySelector('.row-title')?.textContent?.includes(title),
    );
    const track = row.querySelector('.row-track');
    const rect = row.getBoundingClientRect();
    window.__rrFirstCard = row.querySelector('.card-stremio');
    return {
      scrollY: window.scrollY,
      rowTop: rect.top,
      cardCount: row.querySelectorAll('.card-stremio').length,
      flexWrap: getComputedStyle(track).flexWrap,
      overflowX: getComputedStyle(track).overflowX,
      expanded: row.classList.contains('is-expanded'),
      moreHidden: row.querySelector('.row-stremio-more')?.classList.contains('hidden'),
      expandAria: row.querySelector('.row-expand-btn')?.getAttribute('aria-expanded'),
      expandLabel: row.querySelector('.row-expand-btn')?.getAttribute('aria-label'),
    };
  }, targetTitle);
  check(
    !beforeExpand.expanded && beforeExpand.moreHidden && beforeExpand.expandAria === 'false',
    `row starts collapsed with hidden Load more (${JSON.stringify(beforeExpand)})`,
  );
  check(
    beforeExpand.flexWrap === 'nowrap' && beforeExpand.overflowX === 'auto',
    'collapsed row keeps horizontal scrolling track',
  );
  await row.locator('.row-expand-btn').click();
  const afterExpand = await page.evaluate((title) => {
    const row = [...document.querySelectorAll('.stremio-rows .row')].find((r) =>
      r.querySelector('.row-title')?.textContent?.includes(title),
    );
    const track = row.querySelector('.row-track');
    const cards = [...row.querySelectorAll('.card-stremio')];
    const more = row.querySelector('.row-stremio-more');
    const arrow = row.querySelector('.row-arrow');
    const rect = row.getBoundingClientRect();
    return {
      scrollY: window.scrollY,
      rowTop: rect.top,
      cardCount: cards.length,
      flexWrap: getComputedStyle(track).flexWrap,
      overflowX: getComputedStyle(track).overflowX,
      expanded: row.classList.contains('is-expanded'),
      moreVisible: Boolean(more && !more.classList.contains('hidden') && more.offsetParent !== null),
      moreText: more?.textContent?.trim() || '',
      expandAria: row.querySelector('.row-expand-btn')?.getAttribute('aria-expanded'),
      expandLabel: row.querySelector('.row-expand-btn')?.getAttribute('aria-label'),
      arrowDisplay: arrow ? getComputedStyle(arrow).display : '',
      cardRowTops: new Set(cards.map((c) => Math.round(c.getBoundingClientRect().top))).size,
    };
  }, targetTitle);
  check(
    afterExpand.expanded && afterExpand.expandAria === 'true' && /^Collapse /.test(afterExpand.expandLabel || ''),
    `expand arrow toggles expanded state and aria attributes (${JSON.stringify(afterExpand)})`,
  );
  check(
    afterExpand.flexWrap === 'wrap' && afterExpand.overflowX === 'visible' && afterExpand.cardRowTops > 1,
    `expanded row wraps cards into multiple card lines (${afterExpand.cardRowTops} rows)`,
  );
  check(afterExpand.arrowDisplay === 'none', 'expanded row hides horizontal scroll arrows');
  check(
    afterExpand.moreVisible && afterExpand.moreText === 'Load more',
    'expanded row shows Load more below the cards',
  );
  check(
    Math.abs(afterExpand.scrollY - beforeExpand.scrollY) <= 4 && Math.abs(afterExpand.rowTop - beforeExpand.rowTop) <= 2,
    `expanding does not jump the page scroll (${beforeExpand.scrollY} -> ${afterExpand.scrollY})`,
  );

  // Load more appends new cards to the existing track without rebuilding the row.
  // Scroll the button into view first so Playwright's own auto-scroll is not
  // mistaken for an application scroll jump.
  await row.locator('.row-stremio-more').scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
  const beforeLoadMore = await page.evaluate((title) => {
    const row = [...document.querySelectorAll('.stremio-rows .row')].find((r) =>
      r.querySelector('.row-title')?.textContent?.includes(title),
    );
    return { scrollY: window.scrollY, rowTop: row.getBoundingClientRect().top };
  }, targetTitle);
  await row.locator('.row-stremio-more').click();
  await page.waitForFunction(
    (title) => {
      const row = [...document.querySelectorAll('.stremio-rows .row')].find((r) =>
        r.querySelector('.row-title')?.textContent?.includes(title),
      );
      return row && row.querySelectorAll('.card-stremio').length > 20;
    },
    targetTitle,
    { timeout: 30000 },
  );
  const afterLoadMore = await page.evaluate((title) => {
    const row = [...document.querySelectorAll('.stremio-rows .row')].find((r) =>
      r.querySelector('.row-title')?.textContent?.includes(title),
    );
    const track = row.querySelector('.row-track');
    const cards = [...row.querySelectorAll('.card-stremio')];
    const more = row.querySelector('.row-stremio-more');
    const rect = row.getBoundingClientRect();
    return {
      scrollY: window.scrollY,
      rowTop: rect.top,
      cardCount: cards.length,
      firstCardPreserved: row.querySelector('.card-stremio') === window.__rrFirstCard,
      firstCardConnected: Boolean(window.__rrFirstCard?.isConnected),
      expanded: row.classList.contains('is-expanded'),
      flexWrap: getComputedStyle(track).flexWrap,
      moreVisible: Boolean(more && !more.classList.contains('hidden') && more.offsetParent !== null),
      moreDisabled: Boolean(more?.disabled),
      cardRowTops: new Set(cards.map((c) => Math.round(c.getBoundingClientRect().top))).size,
      lastCardTitle: cards.at(-1)?.querySelector('.card-title')?.textContent?.trim() || '',
    };
  }, targetTitle);
  check(afterLoadMore.cardCount > beforeExpand.cardCount, `Load more appended cards (${beforeExpand.cardCount} -> ${afterLoadMore.cardCount})`);
  check(
    afterLoadMore.firstCardPreserved && afterLoadMore.firstCardConnected,
    'Load more keeps the existing track/card DOM node (no row repaint)',
  );
  check(
    afterLoadMore.expanded && afterLoadMore.flexWrap === 'wrap' && afterLoadMore.cardRowTops > 1,
    'row stays expanded and multiline after Load more',
  );
  check(
    afterLoadMore.moreVisible && !afterLoadMore.moreDisabled,
    'Load more stays visible and re-enabled after appending',
  );
  check(
    Math.abs(afterLoadMore.scrollY - beforeLoadMore.scrollY) <= 4 && Math.abs(afterLoadMore.rowTop - beforeLoadMore.rowTop) <= 2,
    `Load more does not jump page/row scroll (${beforeLoadMore.scrollY} -> ${afterLoadMore.scrollY})`,
  );
  check(
    hasCatalogRequest('/catalog/movie/tmdb.top/genre=Action&skip=20.json'),
    'Load more requested the next skip page for the selected genre',
  );

  // Collapse again: Load more hides, horizontal track and arrows return, appended cards stay.
  await row.locator('.row-expand-btn').click();
  const afterCollapse = await page.evaluate((title) => {
    const row = [...document.querySelectorAll('.stremio-rows .row')].find((r) =>
      r.querySelector('.row-title')?.textContent?.includes(title),
    );
    const track = row.querySelector('.row-track');
    const more = row.querySelector('.row-stremio-more');
    return {
      cardCount: row.querySelectorAll('.card-stremio').length,
      expanded: row.classList.contains('is-expanded'),
      flexWrap: getComputedStyle(track).flexWrap,
      overflowX: getComputedStyle(track).overflowX,
      moreHidden: Boolean(more?.classList.contains('hidden')),
      moreDisplay: more ? getComputedStyle(more).display : '',
      expandAria: row.querySelector('.row-expand-btn')?.getAttribute('aria-expanded'),
    };
  }, targetTitle);
  check(
    !afterCollapse.expanded &&
      afterCollapse.flexWrap === 'nowrap' &&
      afterCollapse.overflowX === 'auto' &&
      afterCollapse.moreHidden &&
      afterCollapse.moreDisplay === 'none' &&
      afterCollapse.expandAria === 'false',
    `collapsing restores horizontal row and hides Load more (${JSON.stringify(afterCollapse)})`,
  );
  check(afterCollapse.cardCount === afterLoadMore.cardCount, 'appended cards stay after collapsing');

  // Mobile viewport sanity: menus and expanded layout fit horizontally without page overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await row.scrollIntoViewIfNeeded();
  const mobile = await page.evaluate((title) => {
    const row = [...document.querySelectorAll('.stremio-rows .row')].find((r) =>
      r.querySelector('.row-title')?.textContent?.includes(title),
    );
    const trigger = row.querySelector('.menu-select-trigger');
    const rect = trigger.getBoundingClientRect();
    return {
      triggerInside: rect.left >= 0 && rect.right <= window.innerWidth,
      pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      title: row.querySelector('.row-title')?.textContent?.trim() || '',
    };
  }, targetTitle);
  check(mobile.triggerInside, 'genre menu trigger stays inside a 390px mobile viewport');
  check(!mobile.pageOverflow, 'no horizontal page overflow on mobile with Stremio rows');
  await row.locator('.row-expand-btn').click();
  const mobileExpanded = await page.evaluate((title) => {
    const row = [...document.querySelectorAll('.stremio-rows .row')].find((r) =>
      r.querySelector('.row-title')?.textContent?.includes(title),
    );
    return {
      expanded: row.classList.contains('is-expanded'),
      pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      cardOverflow: [...row.querySelectorAll('.card-stremio')].some((c) => c.getBoundingClientRect().right > window.innerWidth + 1),
    };
  }, targetTitle);
  check(mobileExpanded.expanded && !mobileExpanded.pageOverflow && !mobileExpanded.cardOverflow, 'expanded multiline row fits a 390px mobile viewport');
  await page.screenshot({ path: `${shots}/stremio-aio-mobile.png`, fullPage: true });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({ path: `${shots}/stremio-aio-desktop.png`, fullPage: false });

  check(pageErrors.length === 0, `no page errors (${pageErrors.join('; ')})`);
  if (consoleErrors.length) console.log('console errors (non-fatal):', consoleErrors.slice(0, 10));
} finally {
  await browser.close();
  await srv.stop();
}

if (failed) process.exit(1);
console.log('All AIO Metadata catalog addon smoke checks passed.');
