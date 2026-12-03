// Use a local Metro server with EXPO_NO_DOTENV=1 EXPO_PUBLIC_ENV=LOCAL.
// Every API response is synthetic; external requests are blocked.
// PAYMI_PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node --import ./scripts/register-ts-hook.mjs tests/browser/labels-export.e2e.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { TEMPLATES } from '../../src/features/labels/registry/manifest.ts';
import { createCustomItem, setPriceText } from '../../src/features/labels/model/label-item.ts';
import { emptyDraft } from '../../src/features/labels/model/draft.ts';
import { addEntry, changeLayout, newEntry, readMixedState } from '../../src/features/labels/model/mixed.ts';

const { chromium } = await import(process.env.PAYMI_PLAYWRIGHT_MODULE || 'playwright-core');
const origin = process.env.PAYMI_BROWSER_ORIGIN || 'http://127.0.0.1:8091';
assert.ok(['localhost', '127.0.0.1'].includes(new URL(origin).hostname));
const evidence = process.env.PAYMI_BROWSER_EVIDENCE || '/tmp/paymi-label-browser';
await fs.mkdir(evidence, { recursive: true });
const user = { id: 'label-test-owner', email: 'labels@example.test', name: 'Label Test Owner', userType: 'CUSTOMER',
  shopId: 'label-test-shop', subscriptionStatus: 'ACTIVE' };
const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRXsAAAAASUVORK5CYII=';
const product = () => {
  const item = setPriceText(createCustomItem('5010511482313'), '1.99');
  return { ...item, snapshot: { ...item.snapshot, displayName: 'Test product', imageUri: photo }, wasText: '2.99', copies: 2 };
};
const drafts = ['SEL_STANDARD', 'SEL_PROMO', 'REDUCED_STICKER'].map(id => ({ ...emptyDraft(id), items: [product()] }));
drafts.push({ ...emptyDraft('RUNNER'), settings: { headline: 'SALE', support: 'SAVE NOW', copies: 7 } });
const item = product();
const mixed = addEntry(changeLayout(readMixedState({}), 'M01'), { ...newEntry('SHELF_8X3', 'T09'), itemId: item.id }, 0);
drafts.push({ ...emptyDraft('MIXED'), items: [item], settings: mixed });
for (const template of TEMPLATES) drafts.push({ ...emptyDraft(`TEMPLATE_${template.id}`), items: Array.from({ length: template.productSlots }, product) });

const browser = await chromium.launch({ executablePath: process.env.PAYMI_CHROMIUM || '/usr/bin/chromium', headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
await context.addInitScript(({ user, drafts }) => {
  if (window !== window.top) return;
  if (!localStorage.getItem('label-test-seeded')) {
    const claims = btoa(JSON.stringify({ id: user.id, userType: user.userType, exp: Math.floor(Date.now() / 1000) + 3600 }));
    localStorage.setItem('paymi.auth_token', `eyJhbGciOiJub25lIn0.${claims}.local-test-only`);
    localStorage.setItem('paymi.user', JSON.stringify(user));
    localStorage.setItem(`paymi.shops.${user.userType}.${user.id}`, JSON.stringify({
      supermarkets: [{ id: user.shopId, name: 'Label Test Shop', role: 'OWNER', isDefault: true, permissions: [] }],
      defaultSupermarketId: user.shopId, canSwitchOperationalContext: true,
    }));
    for (const draft of drafts) localStorage.setItem(`labels.draft.v2.${user.shopId}.${user.userType}:${user.id}.${draft.toolId}`, JSON.stringify(draft));
    const savedDraft = drafts.find(draft => draft.toolId === 'RUNNER');
    localStorage.setItem(`labels.saved.v2.${user.shopId}.${user.userType}:${user.id}`, JSON.stringify([
      { id: 'saved-runner', name: 'Saved test runner', toolId: 'RUNNER', draft: savedDraft, createdAt: Date.now(), updatedAt: Date.now() },
    ]));
    localStorage.setItem('label-test-seeded', 'yes');
  }
  window.__labelPrints = [];
  const create = document.createElement.bind(document);
  document.createElement = function (tag, ...args) {
    const element = create(tag, ...args);
    if (tag.toLowerCase() === 'iframe') element.addEventListener('load', () => {
      element.contentWindow.print = () => {
        window.__labelPrints.push(element.contentDocument.documentElement.outerHTML);
        queueMicrotask(() => element.contentWindow?.dispatchEvent(new Event('afterprint')));
      };
    });
    return element;
  };
}, { user, drafts });
await context.route('**/*', async route => {
  const url = new URL(route.request().url());
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return route.abort();
  if (!url.pathname.startsWith('/api/')) return url.port === new URL(origin).port ? route.continue() : route.abort();
  const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true',
    'access-control-allow-headers': 'authorization,content-type,x-supermarket-id', 'access-control-allow-methods': 'GET,OPTIONS' };
  if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
  assert.equal(route.request().method(), 'GET', 'No application writes expected');
  let response = {};
  if (url.pathname === '/api/auth/me') response = { user };
  else if (url.pathname === '/api/shop/supermarkets') response = { supermarkets: [{ id: user.shopId, name: 'Label Test Shop', role: 'OWNER', isDefault: true, permissions: [] }], defaultSupermarketId: user.shopId, canSwitchOperationalContext: true };
  else if (url.pathname.includes('/chat/')) response = { chats: [], rooms: [], unreadCount: 0 };
  return route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify(response) });
});
const page = await context.newPage();
page.setDefaultTimeout(20000);
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const cases = [
  { name: 'shelf-standard', path: '/labels/shelf?mode=standard', button: /Print 2 labels/ },
  { name: 'shelf-promo', path: '/labels/shelf?mode=promo', button: /Print 2 labels/ },
  { name: 'reduced', path: '/labels/reduced', button: /Print label$/, second: 'Save PDF for label roll', recent: 'Reduced price stickers' },
  { name: 'mixed', path: '/labels/mixed', first: /3 large labels\./, button: /Create PDF/ },
  { name: 'runner', path: '/labels/runner', button: /Create PDF/ },
  ...TEMPLATES.map(t => ({ name: t.id, path: `/labels/template/${t.id}`, button: /Print$/, recent: t.id === 'T29' ? t.title : undefined })),
];
const results = [];
try {
  for (const c of cases) {
    if (process.env.PAYMI_BROWSER_FILTER && !new RegExp(process.env.PAYMI_BROWSER_FILTER).test(c.name)) continue;
    await page.goto(origin + c.path, { waitUntil: 'domcontentloaded', timeout: 90000 });
    if (c.first) await page.getByRole('button', { name: c.first }).click();
    await page.getByRole('button', { name: c.button }).click();
    if (c.second) await page.getByRole('button', { name: c.second }).click();
    await page.waitForFunction(() => window.__labelPrints?.length === 1);
    const html = await page.evaluate(() => window.__labelPrints[0]);
    assert.ok(html.includes('<svg'), `${c.name}: no label SVG`);
    assert.ok(html.includes('@page'), `${c.name}: no physical page size`);
    assert.ok(!html.includes('Needs price'), `${c.name}: unfinished labels exported`);
    await fs.writeFile(`${evidence}/${c.name}.html`, html);
    results.push({ path: c.path, passed: true });
    console.log(`PASS ${c.name}: editor action opened the label print document`);
    if (c.recent) {
      await page.goto(origin + '/labels');
      await page.getByText('Recent', { exact: true }).click();
      await page.getByRole('button', { name: `More for ${c.recent}`, exact: true }).last().click();
      await page.getByRole('button', { name: /Print this PDF again/ }).click();
      await page.waitForFunction(() => window.__labelPrints?.length === 1);
      const reprinted = await page.evaluate(() => window.__labelPrints[0]);
      assert.equal(reprinted, html, `${c.name}: recent reprint changed the output`);
      results.push({ path: `Recent → Print this PDF again (${c.name})`, passed: true });
      console.log(`PASS recent reprint: ${c.name}`);
    }
  }
  await page.goto(origin + '/labels');
  await page.getByText('Saved', { exact: true }).click();
  await page.getByRole('button', { name: /^Saved test runner\./ }).click();
  await page.getByRole('button', { name: /Create PDF/ }).click();
  await page.waitForFunction(() => window.__labelPrints?.length === 1);
  const savedOutput = await page.evaluate(() => window.__labelPrints[0]);
  const savedDocument = await page.evaluate(html => {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return { text: [...doc.querySelectorAll('svg text')].map(node => node.textContent).join('').replace(/\s/g, ''),
      pages: doc.querySelectorAll('.page').length };
  }, savedOutput);
  assert.ok(savedDocument.text.includes('SALE') && savedDocument.text.includes('SAVENOW'), 'Saved draft lost its content');
  assert.equal(savedDocument.pages, 2, 'Saved runner copies lost');
  await fs.writeFile(`${evidence}/saved-runner.html`, savedOutput);
  results.push({ path: 'Saved → Open runner → Create PDF', passed: true });
  console.log('PASS saved draft export');
  assert.deepEqual(errors, [], 'Browser runtime errors');
} catch (error) {
  await page.screenshot({ path: `${evidence}/failure.png` });
  await fs.writeFile(`${evidence}/failure.txt`, `${error.stack}\n${await page.locator('body').innerText()}`);
  throw error;
} finally {
  await fs.writeFile(`${evidence}/results.json`, JSON.stringify({ results, errors }, null, 2));
  await browser.close();
}
