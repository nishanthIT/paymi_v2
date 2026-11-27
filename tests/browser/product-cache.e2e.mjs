// Real browser IndexedDB verification. No app accounts or external services are used.
// PAYMI_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node tests/browser/product-cache.e2e.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import ts from 'typescript';

const { chromium } = await import(process.env.PAYMI_PLAYWRIGHT_MODULE || 'playwright-core');
const sources = new Map();
for (const name of ['cache-store', 'persistent-store.web']) {
  const source = await readFile(new URL(`../../src/features/products/${name}.ts`, import.meta.url), 'utf8');
  sources.set(`/${name}.js`, ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022,
  } }).outputText.replace(/from '(\.\/[^']+)'/g, "from '$1.js'"));
}
const server = http.createServer((req, res) => {
  res.setHeader('content-type', sources.has(req.url) ? 'text/javascript' : 'text/html');
  res.end(sources.get(req.url) || '<!doctype html><title>Paymi cache verification</title>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ executablePath: process.env.PAYMI_CHROMIUM || '/usr/bin/chromium', headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const initial = await page.evaluate(async () => {
    const { IndexedDbProductCacheStore } = await import('/persistent-store.web.js');
    const store = new IndexedDbProductCacheStore({ targetBytes: 1500, softBytes: 2400, hardBytes: 3000, maxRecords: 4 });
    const record = (barcode, scope = 'owner.shop1') => ({ scope, barcode, productId: barcode,
      payload: JSON.stringify({ id: barcode, title: 'Tea 🫖' }), lastAccessedAt: 1000, scanCount: 1,
      syncedAt: 1000, schemaVersion: 1, dataVersion: null, sizeBytes: 0 });
    await store.put(record('A'));
    await store.touch('owner.shop1', 'A', 2000, 5);
    await store.put({ ...record('A'), payload: '{"id":"A","title":"OLD"}', syncedAt: 500 });
    const preserved = await store.get('owner.shop1', 'A');
    await store.put(record('A', 'employee.shop2'));
    const isolated = await store.get('employee.shop1', 'A');
    for (const code of ['B', 'C', 'D', 'E', 'F']) await store.put(record(code));
    const stats = await store.stats();
    const popular = await store.get('owner.shop1', 'A');
    await store.clearScope('employee.shop2');
    return { preserved, isolated, stats, popular, removed: await store.get('employee.shop2', 'A') };
  });
  assert.equal(initial.preserved.scanCount, 6);
  assert.equal(JSON.parse(initial.preserved.payload).title, 'Tea 🫖');
  assert.equal(initial.isolated, null); assert.equal(initial.removed, null);
  assert.ok(initial.stats.records <= 4 && initial.stats.sizeBytes <= 3000);
  assert.ok(initial.popular);
  await page.reload();
  const restarted = await page.evaluate(async () => {
    const { IndexedDbProductCacheStore } = await import('/persistent-store.web.js');
    const store = new IndexedDbProductCacheStore();
    return await store.get('owner.shop1', 'A');
  });
  assert.equal(JSON.parse(restarted.payload).title, 'Tea 🫖');
  assert.equal(restarted.scanCount, 6); assert.deepEqual(errors, []);
  const report = { browser: await browser.version(), result: 'pass', scenarios: [
    'indexed read/write', 'coalesced usage count', 'older-write rejection', 'account/shop isolation',
    'quota eviction retaining frequently used entries', 'scoped deletion', 'persistence across page reload', 'no browser runtime errors',
  ] };
  await writeFile(new URL('../../docs/performance/browser-cache-verification.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} finally { await browser.close(); server.close(); }
