import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';
import { CatalogLookup } from '../src/features/products/catalog-lookup.ts';
import { ambiguousBarcode, catalogBarcodes, catalogIdentity } from '../src/features/products/catalog-model.ts';
import { normalizeBarcode } from '../src/features/products/barcode.ts';
import { productIdentity } from '../src/features/products/cache-policy.ts';
import { boundedLocal } from '../src/features/products/local-deadline.ts';
import { SqliteCatalogStore } from '../src/features/products/catalog-store.ts';

const turn = () => new Promise(resolve => setImmediate(resolve));
function evaluate(name, modules, dev = true) {
  const module = { exports: {} }, globals = { module, exports: module.exports, __DEV__: dev,
    require: key => { assert.ok(modules[key], key); return modules[key]; }, performance, setTimeout, clearTimeout, setInterval, clearInterval };
  const source = readFileSync(new URL(`../src/features/products/${name}.ts`, import.meta.url), 'utf8');
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, globals);
  return { exports: module.exports, globals };
}
function fixture(dev = true, remote) {
  let context = { scope: 'private-account-shop', generation: 1, expiresAt: 1e15 }, row = null, failSave = false, holdStats;
  const scopes = [], p = { id: 'private-product-id', title: 'Tea', barcode: 'PRIVATE-BARCODE' };
  const store = { byBarcode: async () => row, byId: async () => null,
    saveRemote: async (_scope, value) => { if (failSave) throw new Error('SQLITE_FULL secret-token PRIVATE-BARCODE'); row = value; return value; },
    stats: async scope => { scopes.push(scope); if (holdStats) await holdStats; return { products: 4, tombstones: 1 }; },
    cursor: async () => '123', isComplete: async () => true,
  };
  const runtime = evaluate('catalog-runtime', {
    'react-native': { AppState: {} }, '@react-native-community/netinfo': {}, '@/services/api': {},
    '../supermarkets/scope': { getSupermarketScope: () => ({ id: 'private-shop', generation: 1 }) },
    './cache-session': { getProductCacheContext: () => context }, './catalog-persistence': { openCatalog: async () => store },
    './catalog-sync': {}, './catalog-pricing': {},
  }).exports;
  const cache = evaluate('product-cache', {
    '@react-native-community/netinfo': { __esModule: true, default: { addEventListener() {} } },
    './product-request': { requestProduct: remote ?? (async () => ({ data: p })) }, './local-deadline': { boundedLocal },
    './barcode': { normalizeBarcode }, './catalog-model': { ambiguousBarcode, catalogBarcodes, catalogIdentity }, './catalog-lookup': { CatalogLookup }, './catalog-persistence': { openCatalog: async () => store },
    './catalog-runtime': { ...runtime, recordProductUse() {} }, './persistent-store': { productCacheStore: { get: async () => null } },
    './cache-policy': { productIdentity },
  }, dev);
  return { cache: cache.exports, globals: cache.globals, runtime, scopes,
    failSave: () => { failSave = true; }, switchScope: () => { context = { ...context, scope: 'another-private-account', generation: 2 }; },
    logout: () => { context = null; }, holdStats: () => { let release; holdStats = new Promise(resolve => { release = resolve; }); return release; } };
}
test('dev diagnostic reports current-scope durable state and lookup counts without identifiers', async () => {
  const f = fixture();
  assert.equal(typeof f.globals.__PAYMI_PRODUCT_CACHE_DIAGNOSTICS__, 'function');
  await f.cache.lookupCachedProduct('PRIVATE-BARCODE'); await turn();
  await f.cache.lookupCachedProduct('PRIVATE-BARCODE');
  const snapshot = await f.globals.__PAYMI_PRODUCT_CACHE_DIAGNOSTICS__();
  assert.equal(snapshot.status, 'active'); assert.equal(snapshot.catalog.status, 'ready');
  assert.equal(snapshot.catalog.storage.products, 4); assert.equal(snapshot.catalog.storage.tombstones, 1);
  assert.equal(snapshot.catalog.cursor, '123'); assert.equal(snapshot.catalog.complete, true);
  assert.equal(snapshot.lookup.localHits, 1); assert.equal(snapshot.lookup.localMisses, 1); assert.equal(snapshot.lookup.remoteRequests, 1);
  assert.equal(snapshot.latency.local.count, 2); assert.equal(snapshot.latency.remote.count, 1);
  assert.deepEqual(f.scopes, ['private-account-shop']);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-|PRIVATE-BARCODE|secret-token/);
});
test('release modules do not expose the debugger global', () => {
  assert.equal(fixture(false).globals.__PAYMI_PRODUCT_CACHE_DIAGNOSTICS__, undefined);
});
test('only an explicit product miss opens new-product submission; route, proxy, server and network errors remain retryable', async () => {
  for (const data of [{ code: 'PRODUCT_NOT_FOUND', error: 'Product not found.' }, { error: 'Product not found.' }]) {
    const f = fixture(true, async url => { if (url === '/products/search') return { data: [] }; throw { response: { status: 404, data } }; });
    assert.equal(await f.cache.lookupCachedProduct('5000166014793'), null);
  }
  for (const error of [
    { response: { status: 404, data: '<html>Cannot GET /api/products/barcode/5000166014793</html>' } },
    { response: { status: 404, data: { error: 'Not found', code: 'ROUTE_NOT_FOUND' } } },
    { response: { status: 503, data: { error: 'Unavailable' } } },
    new Error('Network Error'), new Error('Product lookup timed out'),
  ]) {
    const f = fixture(true, async () => { throw error; });
    await assert.rejects(f.cache.lookupCachedProduct('5000166014793'));
    const diagnostics = await f.cache.productCacheDiagnostics();
    assert.equal(diagnostics.lookup.remoteRequests, 1);
  }
  for (const response of [{ success: true, data: null }, {}, '<html>Proxy response</html>']) {
    await assert.rejects(fixture(true, async () => response).cache.lookupCachedProduct('5000166014793'), /could not verify/);
  }
});
test('the reported EAN is sent unchanged to the server and cached without shop prices', async () => {
  const urls = [];
  const f = fixture(true, async (url, params) => {
    urls.push(url); assert.equal(params.projection, 'identity');
    return { data: { id: 'pedigree', title: 'Pedigree Adult Wet Dog Food Original In Loaf Can — 400 g', barcode: '5000166014793',
      rrp: 2, shops: [{ price: 1 }], img: '/api/image/5000166014793' } };
  });
  const first = await f.cache.lookupCachedProduct(' 5000166014793 '); await turn();
  const second = await f.cache.lookupCachedProduct('05000166014793');
  assert.deepEqual(urls, ['/products/barcode/5000166014793']);
  assert.equal(first.id, 'pedigree'); assert.equal(second.id, 'pedigree');
  assert.equal(first.shops, undefined); assert.equal(second.rrp, undefined);
});
test('failed durable writes are counted without disclosing the storage error message', async () => {
  const f = fixture(); f.failSave();
  await f.cache.lookupCachedProduct('PRIVATE-BARCODE'); await turn();
  const snapshot = await f.cache.productCacheDiagnostics();
  assert.equal(snapshot.lookup.storageWriteFailed, 1);
  assert.doesNotMatch(JSON.stringify(snapshot), /secret-token|PRIVATE-BARCODE|SQLITE_FULL/);
});
test('an existing exact server search result recovers a false barcode miss and is cached for the next scan', async () => {
  const requests = [];
  const f = fixture(true, async (url, params, timeout) => {
    requests.push(url);
    if (url.startsWith('/products/barcode/')) throw { response: { status: 404, data: { error: 'Product not found.' } } };
    assert.equal(params.q, '5000166014793'); assert.equal(params.projection, 'identity');
    assert.ok(timeout > 0 && timeout <= 30000);
    return { data: [
      { id: 'similar', title: 'Pedigree', barcode: '5000166014794' },
      { id: 'existing', title: 'Pedigree Adult Wet Dog Food', barcode: '5000166014793', shops: [{ price: 2 }] },
    ] };
  });
  assert.equal((await f.cache.lookupCachedProduct('5000166014793')).id, 'existing'); await turn();
  assert.equal((await f.cache.lookupCachedProduct('05000166014793')).id, 'existing');
  assert.deepEqual(requests, ['/products/barcode/5000166014793', '/products/search']);
});
test('confirmation cannot substitute a fuzzy product or turn failures/ambiguous matches into new products', async () => {
  for (const [response, expectMissing] of [
    [{ data: [{ id: 'similar', title: 'Pedigree', barcode: '5000166014794' }] }, true],
    [{ data: [{ id: 'a', title: 'A', barcode: '5000166014793' }, { id: 'b', title: 'B', barcode: '5000166014793' }] }, false],
    [{ success: false }, false], [new Error('Network failed'), false],
  ]) {
    const f = fixture(true, async url => {
      if (url.startsWith('/products/barcode/')) throw { response: { status: 404, data: { code: 'PRODUCT_NOT_FOUND' } } };
      if (response instanceof Error) throw response;
      return response;
    });
    if (expectMissing) assert.equal(await f.cache.lookupCachedProduct('5000166014793'), null);
    else await assert.rejects(f.cache.lookupCachedProduct('5000166014793'));
  }
});
test('diagnostics discard a snapshot if the account changes while storage is read', async () => {
  const f = fixture(), release = f.holdStats();
  const snapshot = f.cache.productCacheDiagnostics(); await turn();
  f.switchScope(); release();
  const result = await snapshot;
  assert.equal(result.status, 'inactive'); assert.equal(result.catalog, null); assert.equal(result.lookup, null);
  const next = await f.cache.productCacheDiagnostics();
  assert.equal(next.lookup.remoteRequests, 0); assert.equal(next.lookup.localHits, 0);
  f.logout(); assert.equal((await f.cache.productCacheDiagnostics()).status, 'inactive');
});
test('SQLite diagnostic counts isolate the active scope and retain unscoped benchmark stats', async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new SqliteCatalogStore({ execAsync: async sql => db.exec(sql), runAsync: async (sql, ...args) => db.prepare(sql).run(...args),
    getFirstAsync: async (sql, ...args) => db.prepare(sql).get(...args) || null, getAllAsync: async (sql, ...args) => db.prepare(sql).all(...args) });
  await store.saveRemote('u1', { id: 'p1', title: 'Tea' }, 1);
  await store.saveRemote('u2', { id: 'p2', title: 'Coffee' }, 1);
  await store.apply('u1', '0', { changes: [{ productId: 'old', version: '1', deleted: true }], nextCursor: '1', hasMore: false });
  assert.deepEqual(await store.stats('u1'), { products: 1, tombstones: 1 });
  assert.deepEqual(await store.stats('u2'), { products: 1, tombstones: 0 });
  const total = await store.stats(); assert.equal(total.products, 2); assert.equal(total.tombstones, 1); assert.ok(total.bytes > 0);
});
