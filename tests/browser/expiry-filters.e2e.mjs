// Run against Metro with EXPO_NO_DOTENV=1 and a localhost-only API URL.
// All API requests are fulfilled in memory; no account, database, or external service is used.
// PAYMI_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs PAYMI_BROWSER_ORIGIN=http://127.0.0.1:8086 node tests/browser/expiry-filters.e2e.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

const { chromium } = await import(process.env.PAYMI_PLAYWRIGHT_MODULE || 'playwright-core');
const site = process.env.PAYMI_BROWSER_ORIGIN || 'http://127.0.0.1:8086';
assert.ok(['127.0.0.1', 'localhost'].includes(new URL(site).hostname), 'Use an isolated localhost Metro server');
const output = process.env.PAYMI_BROWSER_EVIDENCE || '/tmp/paymi-expiry-browser-evidence';
await fs.mkdir(output, { recursive: true });
const today = new Date();
const dateAt = (offset) => {
  const date = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + offset));
  return date.toISOString().slice(0, 10);
};
const user = { id: 'expiry-test-owner', email: 'expiry-owner@example.test', name: 'Expiry Test Owner', userType: 'CUSTOMER', subscriptionStatus: 'ACTIVE' };
const categories = [
  { id: 'chilled', name: 'Chilled reminder', reminderDays: [10, 7, 3], isActive: true, productCount: 4 },
  { id: 'daily', name: 'Daily reminder', reminderDays: [3, 1], isActive: true, productCount: 3 },
];
const product = (id, name, offset, department, category, extra = {}) => ({
  id, productId: `product-${id}`, productName: name, productBarcode: `000${id}`,
  productCategory: department, categoryId: category, categoryName: categories.find((row) => row.id === category)?.name ?? null,
  categoryReminderDays: categories.find((row) => row.id === category)?.reminderDays ?? null,
  productImage: null, expiryDate: `${dateAt(offset)}T00:00:00.000Z`, quantity: 2,
  batchNumber: `BATCH-${id}`, notes: '', isDisposed: false, disposedAt: null,
  daysUntilExpiry: offset, status: offset < 0 ? 'EXPIRED' : 'OK', createdAt: `${dateAt(-30)}T12:00:00.000Z`, ...extra,
});
const initialProducts = [
  product('1001', 'Milk Yesterday', -1, 'Dairy', 'chilled'),
  product('2002', 'Milk Today', 0, 'Dairy', 'chilled'),
  product('3003', 'Milk Three Days', 3, 'Dairy', 'chilled'),
  product('4004', 'Yoghurt Seven Days', 7, 'Dairy', 'chilled'),
  product('5005', 'Bread Ten Days', 10, 'Bakery', 'daily'),
  product('6006', 'Apples Fifteen Days', 15, 'Produce', null),
  product('7007', 'Snacks Thirty Days', 30, 'Grocery', 'daily'),
  product('8008', 'Tea Forty Days', 40, 'Drinks', null),
  product('9009', 'Disposed Bread', -2, 'Bakery', 'daily', { isDisposed: true, status: 'DISPOSED', disposedAt: `${dateAt(-1)}T12:00:00.000Z` }),
];
let products = structuredClone(initialProducts);
const apiRequests = [];
const writes = [];
const errors = [];
const blockedExternal = new Set();
const checks = [];
const browser = await chromium.launch({ executablePath: process.env.PAYMI_CHROMIUM || '/usr/bin/chromium', headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, timezoneId: 'UTC' });
await context.addInitScript((identity) => {
  localStorage.setItem('paymi.auth_token', 'isolated-expiry-test-token');
  localStorage.setItem('paymi.user', JSON.stringify(identity));
}, user);
await context.route('**/*', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) {
    blockedExternal.add(url.hostname);
    return route.abort();
  }
  if (!url.pathname.startsWith('/api/')) {
    if (url.port !== new URL(site).port) return route.abort();
    return route.continue();
  }
  const headers = { 'access-control-allow-origin': site, 'access-control-allow-credentials': 'true',
    'access-control-allow-headers': 'authorization,content-type,x-supermarket-id', 'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS' };
  if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
  apiRequests.push({ path: url.pathname, query: url.search, method: request.method() });
  let response = {};
  if (url.pathname === '/api/auth/me') response = { user };
  else if (url.pathname === '/api/shop/supermarkets') response = {
    supermarkets: [{ id: 'expiry-test-shop', name: 'Expiry Test Shop', address: 'Local fixture', role: 'OWNER', isDefault: true, permissions: [] }],
    defaultSupermarketId: 'expiry-test-shop', canCreateAdditional: true, canSwitchOperationalContext: true,
  };
  else if (url.pathname === '/api/expiry/categories') response = { categories };
  else if (url.pathname === '/api/expiry/notifications') response = { notifications: [] };
  else if (url.pathname === '/api/expiry' && request.method() === 'GET') response = { products, counts: { all: 8, expired: 1, expiringSoon: 4, disposed: 1 } };
  else if (url.pathname.startsWith('/api/expiry/') && request.method() === 'PUT') {
    const id = url.pathname.split('/').at(-1);
    const input = request.postDataJSON();
    writes.push({ id, input });
    products = products.map((row) => row.id === id ? { ...row, ...input, disposedAt: input.isDisposed ? new Date().toISOString() : row.disposedAt } : row);
    response = { success: true };
  } else if (url.pathname.includes('/chat/')) response = { chats: [], rooms: [], unreadCount: 0 };
  return route.fulfill({ status: 200, contentType: 'application/json', headers, body: JSON.stringify(response) });
});
const page = await context.newPage();
page.setDefaultTimeout(15000);
page.on('pageerror', (error) => errors.push(error.message));
const search = page.getByRole('textbox', { name: 'Search tracked products by name, barcode or batch', exact: true });
const clear = page.getByRole('button', { name: 'Clear all expiry filters and sorting', exact: true });
const rowNames = async (prefix = 'Dispose ') => page.getByRole('button', { name: new RegExp(`^${prefix}`) }).evaluateAll((rows, startsWith) => rows.map((row) => row.getAttribute('aria-label').slice(startsWith.length)), prefix);
const expectRows = async (names, prefix = 'Dispose ') => {
  await page.waitForFunction(({ expected, startsWith }) => {
    const actual = [...document.querySelectorAll('[role="button"]')]
      .map((row) => row.getAttribute('aria-label') || '').filter((label) => label.startsWith(startsWith)).map((label) => label.slice(startsWith.length));
    return JSON.stringify(actual) === JSON.stringify(expected);
  }, { expected: names, startsWith: prefix });
  assert.deepEqual(await rowNames(prefix), names);
};
const openFilters = () => page.getByRole('button', { name: 'Open expiry filters', exact: true }).click();
const closeFilters = async () => {
  await page.getByRole('button', { name: 'Close filters', exact: true }).click();
  await page.getByRole('button', { name: 'Close filters', exact: true }).waitFor({ state: 'hidden' });
};
const applyFilters = async () => {
  await page.getByRole('button', { name: 'Apply filters', exact: true }).click();
  await page.getByRole('button', { name: 'Close filters', exact: true }).waitFor({ state: 'hidden' });
};
const chooseSort = async (option) => {
  await openFilters();
  await page.getByRole('radio', { name: option, exact: true }).click();
  await applyFilters();
};
const expectFits = async () => {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'No horizontal document overflow');
};
const expectTabsVisible = async () => {
  const tab = await page.getByText(/^Active \(\d+\)$/).boundingBox();
  const searchBox = await search.boundingBox();
  assert.ok(tab && searchBox && tab.y + tab.height <= searchBox.y,
    'Status tabs must retain their height above the filter controls');
};
const expectCompact = async (firstName) => {
  await page.getByRole('button', { name: 'Close filters', exact: true }).waitFor({ state: 'hidden' });
  const product = await page.getByText(firstName, { exact: true }).boundingBox();
  assert.ok(product && product.y < 250, `First product should start above 250px; got ${product?.y}`);
  for (const name of ['Choose category', '7 days', '15 days', 'Custom range']) {
    assert.equal(await page.getByRole('button', { name, exact: true }).count(), 0, `${name} stays inside the closed panel`);
  }
  assert.equal(await page.getByRole('radio', { name: 'Nearest expiry', exact: true }).count(), 0, 'Sort options stay inside the closed panel');
};
const expectReducedControls = async () => {
  for (const name of ['Department', 'Today', 'Next 3 Days', '10 Days', '30 Days']) {
    assert.equal(await page.getByRole('button', { name, exact: true }).count(), 0, `${name} is not a filter control`);
  }
  assert.equal(await page.getByRole('textbox', { name: 'Search departments', exact: true }).count(), 0);
};

try {
  await page.goto(`${site}/manage-expiry`);
  await search.waitFor({ timeout: 60000 });
  await expectRows(initialProducts.filter((row) => !row.isDisposed).map((row) => row.productName));
  await expectFits();
  await expectTabsVisible();
  await expectCompact('Milk Yesterday');
  await expectReducedControls();
  await page.screenshot({ path: path.join(output, 'mobile-expiry.png') });
  checks.push('active list and calendar-day status');
  assert.equal(await page.getByText('Expires today', { exact: true }).count(), 1);
  const initialReads = apiRequests.filter((request) => request.path === '/api/expiry').length;

  await search.fill('0003003');
  await expectRows(['Milk Three Days']);
  await search.fill(' milk ');
  await openFilters();
  await expectReducedControls();
  await page.getByRole('button', { name: 'Choose category', exact: true }).click();
  await page.getByRole('textbox', { name: 'Search categories', exact: true }).fill('chill');
  await page.getByRole('radio', { name: 'Chilled reminder', exact: true }).click();
  await page.getByRole('button', { name: '7 days', exact: true }).click();
  await page.screenshot({ path: path.join(output, 'mobile-filter-panel.png') });
  await applyFilters();
  await expectRows(['Milk Today', 'Milk Three Days']);
  await page.screenshot({ path: path.join(output, 'combined-filters.png') });
  checks.push('collapsed filter panel by default', 'removed department and extra date chips', 'barcode search', 'combined name, category and seven-day filters');

  await chooseSort('Latest expiry');
  await expectRows(['Milk Three Days', 'Milk Today']);
  await chooseSort('Product name');
  await expectRows(['Milk Three Days', 'Milk Today']);
  assert.equal(apiRequests.filter((request) => request.path === '/api/expiry').length, initialReads, 'Search, facets, dates and sorting must not refetch the list');
  checks.push('nearest/latest/name sorting', 'local filtering without extra list requests');

  await clear.click();
  await expectRows(initialProducts.filter((row) => !row.isDisposed).map((row) => row.productName));
  assert.equal(await search.inputValue(), '');
  assert.equal(await clear.count(), 0);
  await chooseSort('Product name');
  await expectRows(['Apples Fifteen Days', 'Bread Ten Days', 'Milk Three Days', 'Milk Today', 'Milk Yesterday', 'Snacks Thirty Days', 'Tea Forty Days', 'Yoghurt Seven Days']);
  await clear.click();
  await openFilters();
  await page.getByRole('button', { name: '15 days', exact: true }).click();
  await applyFilters();
  await expectRows(['Milk Today', 'Milk Three Days', 'Yoghurt Seven Days', 'Bread Ten Days', 'Apples Fifteen Days']);
  await openFilters();
  await page.getByRole('button', { name: '15 days', exact: true }).click();
  await applyFilters();
  await expectRows(initialProducts.filter((row) => !row.isDisposed).map((row) => row.productName));
  checks.push('fifteen-day filter and selected date toggle reset');
  await openFilters();
  await page.getByRole('button', { name: 'Custom range', exact: true }).click();
  const start = page.getByLabel('Start date', { exact: true });
  const end = page.getByLabel('End date', { exact: true });
  const apply = page.getByRole('button', { name: 'Apply filters', exact: true });
  assert.equal(await apply.isDisabled(), true);
  await start.fill(dateAt(7)); await end.fill(dateAt(3));
  assert.equal(await apply.isDisabled(), true);
  await page.getByText('End date must be on or after the start date.', { exact: true }).waitFor();
  await start.fill(dateAt(3)); await end.fill(dateAt(7));
  await applyFilters();
  await expectRows(['Milk Three Days', 'Yoghurt Seven Days']);
  await openFilters();
  await start.fill(dateAt(10)); await end.fill(dateAt(30));
  await page.getByRole('radio', { name: 'Latest expiry', exact: true }).click();
  await closeFilters();
  await expectRows(['Milk Three Days', 'Yoghurt Seven Days']);
  await openFilters();
  assert.equal(await start.inputValue(), dateAt(3));
  assert.equal(await end.inputValue(), dateAt(7));
  await closeFilters();
  checks.push('custom range inclusive endpoints', 'incomplete/reversed ranges disabled', 'cancel preserves applied range', 'clear all resets controls and sorting');

  await clear.click();
  await page.getByText('Expired (1)', { exact: true }).click();
  await expectRows(['Milk Yesterday']);
  await page.getByText('Disposed (1)', { exact: true }).click();
  await expectRows(['Disposed Bread'], 'Restore ');
  await page.getByRole('button', { name: 'Restore Disposed Bread', exact: true }).click();
  await page.getByText('No matching products', { exact: true }).waitFor();
  await clear.click();
  await search.fill('0003003');
  await expectRows(['Milk Three Days']);
  await page.getByText('Milk Three Days', { exact: true }).click();
  await page.getByRole('textbox', { name: 'Quantity', exact: true }).fill('9');
  await page.getByRole('button', { name: 'Save Changes', exact: true }).click();
  await page.getByRole('button', { name: 'Save Changes', exact: true }).waitFor({ state: 'hidden' });
  assert.equal(products.find((row) => row.id === '3003').quantity, 9);
  await page.getByRole('button', { name: 'Dispose Milk Three Days', exact: true }).click();
  await page.getByText('No matching products', { exact: true }).waitFor();
  assert.ok(writes.some((write) => write.id === '9009' && write.input.isDisposed === false));
  assert.ok(writes.some((write) => write.id === '3003' && write.input.isDisposed === true));
  checks.push('expired/disposed tabs', 'restore', 'edit quantity', 'dispose');

  await page.getByText('Reminders', { exact: true }).click();
  await page.getByText('Chilled reminder', { exact: true }).waitFor();
  await page.getByText('New Rule', { exact: true }).click();
  await page.getByText('New Reminder Rule', { exact: true }).waitFor();
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Fixture rule draft');
  await page.keyboard.press('Escape');
  await page.getByText('New Reminder Rule', { exact: true }).waitFor({ state: 'hidden' });
  checks.push('reminder list and new-rule form remain usable');
  await page.getByText('Active (8)', { exact: true }).click();
  await clear.click();
  await page.setViewportSize({ width: 320, height: 568 });
  await expectFits();
  await expectTabsVisible();
  await expectCompact('Disposed Bread');
  await page.getByText('Marked as disposed', { exact: true }).waitFor({ state: 'hidden' });
  await page.screenshot({ path: path.join(output, 'small-mobile-expiry.png') });
  await openFilters();
  await page.getByRole('button', { name: 'Choose category', exact: true }).click();
  await page.getByRole('textbox', { name: 'Search categories', exact: true }).fill('chill');
  await page.getByRole('radio', { name: 'Chilled reminder', exact: true }).waitFor();
  await expectFits();
  await page.screenshot({ path: path.join(output, 'small-mobile-category.png') });
  await page.getByRole('radio', { name: 'Chilled reminder', exact: true }).click();
  await applyFilters();
  await clear.click();
  await openFilters();
  await page.getByRole('button', { name: 'Custom range', exact: true }).click();
  await start.fill(dateAt(0)); await end.fill(dateAt(30));
  await apply.scrollIntoViewIfNeeded();
  await apply.click({ trial: true });
  await expectFits();
  await page.screenshot({ path: path.join(output, 'small-mobile-custom-range.png') });
  checks.push('390px and 320px viewport fit with first product above 250px', 'searchable category selector', 'custom range apply reachable on small screens');
  assert.deepEqual(errors, []);
  await fs.writeFile(path.join(output, 'result.json'), JSON.stringify({ passed: true, browser: await browser.version(), viewports: ['390x844', '320x568'], checks, apiRequests, writes, blockedExternalHosts: [...blockedExternal], browserErrors: errors }, null, 2));
  console.log(JSON.stringify({ passed: true, checks, evidence: output }));
} catch (error) {
  await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
  await fs.writeFile(path.join(output, 'failure.txt'), await page.locator('body').innerText().catch(() => 'unavailable'));
  await fs.writeFile(path.join(output, 'failure-requests.json'), JSON.stringify(apiRequests, null, 2));
  console.error(error, { browserErrors: errors });
  process.exitCode = 1;
} finally {
  await browser.close();
}
