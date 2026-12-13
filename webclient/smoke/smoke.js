// Browser smoke test for the webclient, run against a live local server.
//
// Start ./proxy.sh --no_archive and ./frontend.sh first, then:
//   npm run smoke [-- http://localhost:3838 [screenshot-dir]]
//
// Exercises routing end to end: every <Route> renders, <Link> clicks are
// client-side navigations, back/forward work, and route params
// (:lineId, :initialStationId, :visibilitySpec) reach their components.
// Fails on any check failure or any browser console error/warning.
//
// Lives outside tests/ so jest does not pick it up.

const { chromium } = require('playwright');

const BASE = process.argv[2] || 'http://localhost:3838';
const SHOTS = process.argv[3] || null;

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const consoleErrors = [];
  page.on('pageerror', e => consoleErrors.push(`pageerror @ ${page.url()}: ${e.message}`));
  page.on('console', m => {
    if (m.type() === 'error' || m.type() === 'warning') {
      consoleErrors.push(`console.${m.type()} @ ${page.url()}: ${m.text()}`);
    }
  });

  const results = [];
  const check = (name, ok, detail = '') => results.push({ name, ok, detail });
  const settle = () => page.waitForTimeout(1500);
  const bodyText = () => page.evaluate(() => document.body.innerText);
  const screenshot = async (name) => {
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
  };

  // Every route renders something.
  const routes = ['/', '/app/lines', '/app/station/028', '/app/line/1',
                  '/app/about', '/app/transfer', '/app/debug/stats'];
  for (const r of routes) {
    await page.goto(BASE + r, { waitUntil: 'networkidle' });
    await settle();
    const t = (await bodyText()).trim();
    check(`render ${r}`, t.length > 20, t.slice(0, 80).replace(/\n/g, ' | '));
    await screenshot(r === '/' ? 'root' : r.slice(1).replace(/\//g, '_'));
  }

  // Line picker -> line page -> station page via <Link>, without a reload.
  await page.goto(BASE + '/app/lines', { waitUntil: 'networkidle' });
  await settle();
  const lineLinks = page.locator('a[href^="/app/line/"]');
  const nLines = await lineLinks.count();
  check('line picker has line links', nLines > 0, `${nLines} links`);
  if (nLines > 0) {
    const lineHref = await lineLinks.first().getAttribute('href');
    // A full page load would wipe this marker.
    await page.evaluate(() => { window.__noReload = true; });
    await lineLinks.first().click();
    await settle();
    check('line Link navigates', page.url().endsWith(lineHref), page.url());
    check('line Link is client-side', await page.evaluate(() => window.__noReload === true));

    const stationLinks = page.locator('a[href^="/app/station/"]');
    const nStations = await stationLinks.count();
    check('line page has station links', nStations > 0, `${nStations} links`);
    if (nStations > 0) {
      const stationHref = await stationLinks.first().getAttribute('href');
      await stationLinks.first().click();
      await settle();
      check('station Link navigates', page.url().endsWith(stationHref), page.url());
      check('station Link is client-side', await page.evaluate(() => window.__noReload === true));
      check('station page shows content', (await bodyText()).trim().length > 20);

      await page.goBack();
      await settle();
      check('back returns to line page', page.url().endsWith(lineHref), page.url());
      await page.goForward();
      await settle();
      check('forward returns to station page', page.url().endsWith(stationHref), page.url());
    }
  }

  // Station filter links exercise the :visibilitySpec route.
  await page.goto(BASE + '/app/station/028', { waitUntil: 'networkidle' });
  await settle();
  await page.getByText('Filter +').click();
  await settle();
  const filterLinks = page.locator('a[href^="/app/station/028/"]');
  const nFilters = await filterLinks.count();
  check('station page has filter links', nFilters > 0, `${nFilters} links`);
  if (nFilters > 0) {
    // FilterControl renders each toggle's active/inactive class from the
    // :visibilitySpec param, so clicking one must flip it. (Comparing page text
    // instead was flaky: toggling a direction with no listed trains changes
    // nothing visible.)
    const filterName = await filterLinks.first().innerText();
    const toggleState = () => page.locator('.filterControl a', { hasText: filterName })
          .first().evaluate(a => a.parentElement.classList.contains('active') ? 'active' : 'inactive');
    const before = await toggleState();
    const filterHref = await filterLinks.first().getAttribute('href');
    await filterLinks.first().click();
    await settle();
    check('filter Link navigates', page.url().endsWith(filterHref), page.url());
    const after = await toggleState();
    check('filter toggles state from URL param', before !== after, `"${filterName}" ${before} -> ${after}`);
    await screenshot('station_filtered');
  }

  await browser.close();

  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? '  -- ' + r.detail : ''}`);
  }
  const uniqueErrors = [...new Set(consoleErrors)];
  console.log(`\n${uniqueErrors.length} browser console errors/warnings`);
  for (const e of uniqueErrors) console.log('  ' + e);

  const failed = results.filter(r => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed === 0 && uniqueErrors.length === 0 ? 0 : 1);
})().catch(e => {
  console.error(e);
  process.exit(1);
});
