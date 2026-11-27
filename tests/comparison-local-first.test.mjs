import { positivePrice } from '../src/utils/price.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { SqliteListReplicaStore } from '../src/features/lists/local/sqlite-store.ts';
import { productIdentity } from '../src/features/products/cache-policy.ts';
import { localComparison } from '../src/features/products/catalog-comparison.ts';

const source = readFileSync(new URL('../src/features/compare/api.ts', import.meta.url), 'utf8');
const response = () => ({ success: true, product: { id: 'p1', title: 'Tea', barcode: 'TEA', img: 'https://example.invalid/tea.jpg', rrp: 3 },
  shops: [{ shopId: 's1', productAtShopId: 'pas1', shopName: 'Wholesale', price: 3, effectivePrice: 2,
    offerPrice: 2, hasActiveOffer: true, offerExpiryDate: '2999-01-01', priceTiers: [] }], bundles: [] });
async function fixture(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new SqliteListReplicaStore({ execAsync: async sql => db.exec(sql), runAsync: async (sql, ...args) => db.prepare(sql).run(...args),
    getFirstAsync: async (sql, ...args) => db.prepare(sql).get(...args) || null, getAllAsync: async (sql, ...args) => db.prepare(sql).all(...args) });
  await store.initialize();
  let replica = { scope: 'u1', store }, context = { scope: 'u1', generation: 1, expiresAt: 1e15 };
  let online = true, calls = 0, catalog = null, remote = response(), hold;
  const used = [];
  const modules = { '../../utils/price': { positivePrice },
    '@/services/api': { __esModule: true, default: { get: async () => { calls++; if (hold) await hold; return { data: remote }; } } },
    '../products/catalog-runtime': { catalogContext: () => context, localCatalogProduct: async () => catalog, recordProductUse: id => used.push(id) },
    '../products/catalog-comparison': { localComparison }, '../products/cache-policy': { productIdentity },
    '../products/product-request': { requestProduct: async () => { calls++; if (hold) await hold; return remote; } },
    '../lists/local/runtime': { getActiveListReplica: async () => replica },
    '../products/product-cache': { isProductNetworkAvailable: () => online },
  };
  const load = () => {
    const module = { exports: {} };
    runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
      { module, exports: module.exports, require: name => { assert.ok(modules[name], name); return modules[name]; } });
    return module.exports;
  };
  return { load, store, used, setOnline: value => { online = value; }, setCatalog: value => { catalog = value; }, setRemote: value => { remote = value; },
    switchScope: scope => { replica = { scope, store }; context = { scope, generation: context.generation + 1, expiresAt: 1e15 }; },
    holdRemote: () => { let release; hold = new Promise(resolve => { release = resolve; }); return release; }, get calls() { return calls; } };
}
test('missing comparison is saved in SQLite and reused after reload offline with no request', async t => {
  const f = await fixture(t);
  const value = await f.load().fetchProductComparison('p1');
  assert.equal(value.product.title, 'Tea'); assert.equal(f.calls, 1);
  assert.equal((await f.store.read('u1', 'product-extra:comparison:p1')).shops[0].effectivePrice, 2);
  f.setOnline(false);
  const local = await f.load().fetchProductComparison('p1');
  assert.equal(local.shops[0].effectivePrice, 2); assert.ok(local.cachedAt); assert.equal(f.calls, 1);
});
test('explicit comparison fetches current server prices instead of any old catalog price', async t => {
  const f = await fixture(t); await f.load().fetchProductComparison('p1');
  f.setCatalog({ product: { ...response().product, shops: [{ ...response().shops[0], originalPrice: 3, effectivePrice: 1 }], bundles: [] } });
  assert.equal((await f.load().fetchProductComparison('p1')).shops[0].effectivePrice, 2); assert.equal(f.calls, 2);
});
test('deleted catalog products cannot return saved comparisons or late remote responses', async t => {
  const f = await fixture(t); await f.load().fetchProductComparison('p1');
  f.setCatalog({ product: null });
  await assert.rejects(f.load().fetchProductComparison('p1'), /removed/);
  assert.equal(await f.store.read('u1', 'product-extra:comparison:p1'), null); assert.equal(f.calls, 1);
  f.setCatalog(null);
  const release = f.holdRemote(), pending = f.load().fetchProductComparison('p1');
  await new Promise(resolve => setImmediate(resolve));
  f.setCatalog({ product: null }); release();
  await assert.rejects(pending, /removed/);
  assert.equal(await f.store.read('u1', 'product-extra:comparison:p1'), null);
});
test('old-account comparison responses are rejected before persisting in either scope', async t => {
  const f = await fixture(t), release = f.holdRemote(), pending = f.load().fetchProductComparison('p1');
  await new Promise(resolve => setImmediate(resolve));
  f.switchScope('u2'); release();
  await assert.rejects(pending, /Account or shop changed/);
  assert.equal(await f.store.read('u1', 'product-extra:comparison:p1'), null);
  assert.equal(await f.store.read('u2', 'product-extra:comparison:p1'), null);
});
test('saved comparison removes image bytes and credentials, and expires dated offers locally', async t => {
  const f = await fixture(t), data = response();
  data.product.img = 'data:image/png;base64,AAAA'; data.shops[0].token = 'secret';
  data.shops[0].offerExpiryDate = '2000-01-01';
  data.bundles = [{ id: 'old', endDate: '2000-01-01', buyItems: [], getItems: [] }];
  f.setRemote(data);
  const value = await f.load().fetchProductComparison('p1');
  assert.equal(value.product.img, null); assert.equal(value.shops[0].token, undefined);
  assert.equal(value.shops[0].effectivePrice, 3); assert.equal(value.shops[0].hasActiveOffer, false); assert.equal(value.bundles.length, 0);
  assert.equal(JSON.stringify(await f.store.read('u1', 'product-extra:comparison:p1')).includes('base64'), false);
});
test('saved comparisons treat zero as missing online and after an offline restart', async t => {
  const f = await fixture(t), data = response();
  data.shops[0] = { ...data.shops[0], price: 0, effectivePrice: 0, offerPrice: 0,
    priceTiers: [{ quantity: 2, price: 0 }, { quantity: 4, price: 6 }] };
  f.setRemote(data);
  const online = await f.load().fetchProductComparison('p1');
  assert.equal(online.shops[0].effectivePrice, null); assert.equal(online.shops[0].hasActiveOffer, false);
  assert.deepEqual(online.shops[0].priceTiers.map(t => t.price), [6]);
  f.setOnline(false);
  const offline = await f.load().fetchProductComparison('p1');
  assert.equal(offline.shops[0].effectivePrice, null); assert.equal(f.calls, 1);
});
