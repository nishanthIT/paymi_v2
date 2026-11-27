// Real browser IndexedDB verification. No app accounts or external services are used.
// PAYMI_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node tests/browser/catalog-offline.e2e.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import ts from 'typescript';

const { chromium } = await import(process.env.PAYMI_PLAYWRIGHT_MODULE || 'playwright-core');
const sources = new Map();
for (const name of ['cache-store', 'cache-policy', 'barcode', 'catalog-model', 'catalog-persistence.web', 'catalog-lookup', 'catalog-pricing', 'local-deadline']) {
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
  const first = await page.evaluate(async () => {
    // Upgrade a persisted v1 catalog, including the new indexed title lookup.
    await new Promise((resolve, reject) => {
      const open = indexedDB.open('paymi.catalog.v1', 1);
      open.onupgradeneeded = () => {
        const db = open.result;
        db.createObjectStore('products', { keyPath: ['scope', 'id'] }).createIndex('tokens', 'tokens', { multiEntry: true });
        const aliases = db.createObjectStore('aliases', { keyPath: ['scope', 'barcode', 'productId'] });
        aliases.createIndex('barcode', ['scope', 'barcode']); aliases.createIndex('product', ['scope', 'productId']);
        db.createObjectStore('cursors');
        db.createObjectStore('usage', { keyPath: ['scope', 'productId'] }).createIndex('scope', 'scope');
      };
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('products', 'readwrite');
        tx.objectStore('products').put({ scope: 'owner.shop', id: 'existing', version: '0', savedAt: 1,
          product: { id: 'existing', title: 'Tea', barcode: 'EXISTING' }, tokens: ['owner.shop\u0000tea'] });
        tx.oncomplete = () => { db.close(); resolve(); }; tx.onabort = () => reject(tx.error);
      };
    });
    const { IndexedDbCatalogStore } = await import('/catalog-persistence.web.js');
    const { CatalogLookup } = await import('/catalog-lookup.js');
    const store = new IndexedDbCatalogStore();
    let calls = 0, spinners = 0;
    const product = { id: 'p1', title: 'Tea', barcode: 'UNIT-1', caseBarcode: 'CASE-1', rrp: 2.99,
      img: 'https://example.invalid/tea.jpg', shops: [{ shopId: 's1', price: 10 }], bundles: [] };
    await store.apply('owner.shop', '0', { changes: [{ productId: 'p1', version: '1', deleted: false, product }], nextCursor: '1', hasMore: false });
    const engine = new CatalogLookup({ store: async () => store, context: () => ({ scope: 'owner.shop', generation: 1, expiresAt: 1e15 }),
      online: () => true, used: () => {}, remote: async barcode => { calls++; return { ...product, id: 'p2', barcode, caseBarcode: null }; } });
    const cached = await engine.lookup('CASE-1', { requireLive: true, onRemoteStart: () => spinners++ });
    const cachedCalls = calls;
    await engine.lookup('NEW-2', { onRemoteStart: () => spinners++ });
    await engine.lookup('NEW-2');
    await store.saveRemote('owner.shop', { id: 'pedigree', title: 'Pedigree Adult Wet Dog Food', barcode: '5000166014793' }, Date.now());
    await store.saveRemote('other.shop', { id: 'private', title: 'Another shop product' }, Date.now());
    const inspected = []; let after = null;
    do {
      const page = await store.browse('owner.shop', after, 1);
      inspected.push(...page.products.map(p => p.id)); after = page.next;
    } while (after && inspected.length < 10);
    return { cached, cachedCalls, calls, spinners,
      inspected, aliasSearch: (await store.search('owner.shop', '05000166014793')).map(p => p.id),
      variants: (await store.variants('owner.shop', 'tea')).map(product => product.id), complete: await store.isComplete('owner.shop') };
  });
  assert.equal(first.cached.rrp, undefined);
  assert.equal(first.cached.shops, undefined);
  assert.equal(first.cached.img, 'https://example.invalid/tea.jpg');
  assert.equal(first.cachedCalls, 0);
  assert.equal(first.calls, 1); assert.equal(first.spinners, 1);
  assert.deepEqual(first.variants.sort(), ['existing', 'p1', 'p2']); assert.equal(first.complete, true);
  assert.deepEqual(first.inspected, ['pedigree', 'existing', 'p1', 'p2']);
  assert.deepEqual(first.aliasSearch, ['pedigree']);
  await page.reload();
  await page.evaluate(async () => {
    const { IndexedDbCatalogStore } = await import('/catalog-persistence.web.js');
    const { CatalogLookup } = await import('/catalog-lookup.js');
    window.offlineStore = new IndexedDbCatalogStore();
    window.offlineEngine = new CatalogLookup({ store: async () => window.offlineStore, context: () => ({ scope: 'owner.shop', generation: 1, expiresAt: 1e15 }),
      online: () => false, used: () => {}, remote: async () => { throw Error('Offline request'); } });
  });
  await context.setOffline(true);
  const afterRestart = await page.evaluate(async () => {
    const store = window.offlineStore, engine = window.offlineEngine;
    const products = await Promise.all(['UNIT-1', 'NEW-2'].map(code => engine.lookup(code)));
    await store.apply('owner.shop', '1', { changes: [{ productId: 'p1', version: '2', deleted: true }], nextCursor: '2', hasMore: false });
    return { products, deleted: await store.byBarcode('owner.shop', 'UNIT-1') };
  });
  assert.deepEqual(afterRestart.products.map(product => product.id), ['p1', 'p2']);
  assert.equal(afterRestart.deleted, null); assert.deepEqual(errors, []);
  const report = { result: 'pass', browser: await browser.version(), cachedScanNetworkRequests: 0,
    missNetworkRequests: 1, persistedAfterReload: true, offlineLookup: true, tombstoneApplied: true,
    existingCatalogUpgrade: true, indexedVariants: true, cacheInspectorPagination: true, paddedBarcodeSearch: true };
  await writeFile(new URL('../../docs/performance/catalog-offline-browser.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} finally { await browser.close(); server.close(); }
