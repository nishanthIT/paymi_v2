import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { QueryClient } from '@tanstack/react-query';
import { DatabaseSync } from 'node:sqlite';
import { SqliteListReplicaStore } from '../src/features/lists/local/sqlite-store.ts';
import { ListReplica } from '../src/features/lists/local/replica.ts';
import * as model from '../src/features/lists/local/model.ts';
import { boundedLocal } from '../src/features/products/local-deadline.ts';
import * as bundles from '../src/features/lists/local/bundles.ts';
import * as options from '../src/features/lists/local/product-options.ts';
import { listKeys } from '../src/features/lists/keys.ts';

function load(path, dependencies) {
  const output = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const module = { exports: {} };
  runInNewContext(output, { module, exports: module.exports, require: name => { assert.ok(name in dependencies, `Unmocked ${name}`); return dependencies[name]; },
    setTimeout: () => 1, clearTimeout: () => {}, AbortController, console });
  return module.exports;
}
const row = { id: 'item', productId: 'milk', productName: 'Milk', quantity: 2, isPurchased: false, isUrgent: false, productAtShopId: 'supplier', shopId: 'wholesale' };
const list = { id: 'list', name: 'Restock', description: '', itemCount: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01', products: [row] };
const product = { id: 'milk', title: 'Milk', retailSize: '1l', shops: [{ productAtShopId: 'supplier', shopId: 'wholesale', name: 'Depot', price: 3, effectivePrice: 3, unitsPerPack: 1, unitPrice: 3, priceTiers: [{ quantity: 3, price: 8 }] }], bundles: [] };
async function storeFixture(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new SqliteListReplicaStore({ execAsync: async sql => db.exec(sql), runAsync: async (sql,...args) => db.prepare(sql).run(...args), getFirstAsync: async (sql,...args) => db.prepare(sql).get(...args) || null, getAllAsync: async (sql,...args) => db.prepare(sql).all(...args) });
  await store.initialize(); return store;
}

test('cached list overview/details and durable edits make zero HTTP calls even while online', async t => {
  const store = await storeFixture(t);
  await store.commit('owner.shop', { documents: [{ key: 'overview', value: [list] }, { key: 'detail:list', value: list }] });
  let calls = 0;
  const never = () => { calls++; return new Promise(() => {}); };
  const runtime = load('../src/features/lists/local/runtime.ts', {
    '@tanstack/react-query': { onlineManager: { isOnline: () => true } }, '@/services/api': { __esModule: true, default: { get: never, post: never } },
    '@/features/products/catalog-runtime': { recordProductUse: () => {} }, './persistent-store': { getListReplicaStore: async () => store }, './replica': { ListReplica }, './model': model, '../keys': { listKeys },
  });
  const client = new QueryClient(); t.after(() => client.clear());
  runtime.activateLocalLists('owner.shop', client);
  assert.equal((await runtime.readLocalLists())[0].name, 'Restock');
  assert.equal((await runtime.readLocalList('list')).products.length, 1);
  await runtime.queueListOperation('rename', { listId: 'list', name: 'Saved before any request' });
  assert.equal((await store.operations('owner.shop')).length, 1);
  assert.equal((await runtime.readLocalList('list')).name, 'Saved before any request');
  assert.equal(calls, 0);
  runtime.deactivateLocalLists('owner.shop');
});

function apiFixture(overrides = {}) {
  const documents = new Map(); let active = { scope: 'original', store: { read: async (_scope,key) => documents.get(key) || null, commit: async (_scope,change) => { for (const row of change.documents || []) documents.set(row.key,row.value); } }, detail: async () => list };
  let calls = 0, online = true; const savedProducts = [];
  const transport = overrides.transport || { get: async () => { calls++; return { data: { productId: 'milk', tiers: [], hasTiers: false } }; }, post: async () => { calls++; return { data: { data: product } }; } };
  const runtime = { getActiveListReplica: async () => active, queueListOperation: async () => {}, readLocalList: async () => list, readLocalLists: async () => [list] };
  const api = load('../src/features/lists/api.ts', {
    '@/services/api': { __esModule: true, default: transport }, '@/features/products/product-cache': { isProductNetworkAvailable: () => online }, './local/runtime': runtime,
    '@/features/products/catalog-runtime': { localCatalogProduct: overrides.localCatalogProduct || (async () => ({ product })), localCatalogVariants: async () => [product], catalogContext: () => ({ scope: 'original', generation: 1 }), cacheCatalogProduct: async (...args) => savedProducts.push(args) },
    '@/features/products/product-request': { requestProduct: async (...args) => (await transport.get(...args)).data },
    '@/features/products/local-deadline': { boundedLocal },
    './local/bundles': bundles, './local/product-options': options,
  });
  return { api, documents, savedProducts, setOnline: value => { online = value; }, switchScope: () => { active = { ...active, scope: 'other' }; }, get calls() { return calls; } };
}

test('pack variants, tiers and bundle checks request pricing explicitly instead of using catalog prices', async () => {
  const f = apiFixture();
  await f.api.fetchPackOptions('milk');
  assert.equal((await f.api.fetchPriceTiers('milk')).hasTiers, false);
  await f.api.checkBundleBeforeAdd({ productId: 'milk', listId: 'list' });
  assert.equal(f.calls, 3);
});
test('on-demand prices are saved and available as a recent offline fallback', async () => {
  const f = apiFixture({ localCatalogProduct: async () => null });
  assert.equal((await f.api.fetchPriceTiers('milk')).hasTiers, false);
  f.setOnline(false);
  const cached = await f.api.fetchPriceTiers('milk');
  assert.equal(cached.hasTiers, false); assert.ok(cached.cachedAt);
  assert.equal(f.calls, 1); assert.equal(f.documents.size, 1);
});

test('a supplement request cannot save or return its response into a switched account', async () => {
  let resolve;
  const f = apiFixture({ localCatalogProduct: async () => null, transport: { get: () => new Promise(done => { resolve = done; }) } });
  const pending = f.api.fetchPriceTiers('milk');
  await new Promise(done => setImmediate(done));
  f.switchScope(); resolve({ data: { productId: 'milk', tiers: [{ quantity: 2, price: 1 }], hasTiers: true } });
  assert.equal(await pending, null);
  assert.equal(f.documents.size, 0);
});

test('new product submission caches its returned product under the request identity immediately', async () => {
  const f = apiFixture();
  await f.api.submitNewProduct({ barcode: '12345678', title: 'Milk' });
  assert.equal(f.savedProducts.length, 1);
  assert.equal(f.savedProducts[0][0].id, 'milk');
  assert.equal(f.savedProducts[0][2].scope, 'original');
});

test('old catalog supplier availability never replaces a fresh bundle check', async () => {
  for (const shops of [[], [{ ...product.shops[0], outOfStock: true }]]) {
    const f = apiFixture({ localCatalogProduct: async () => ({ product: { ...product, shops } }) });
    await f.api.checkBundleBeforeAdd({ productId: 'milk', listId: 'list' });
    assert.equal(f.calls, 1);
  }
});

test('missing bundle response is scoped to its originating account and never saved for a different list', async () => {
  let resolve;
  const f = apiFixture({ localCatalogProduct: async () => null, transport: { post: () => new Promise(done => { resolve = done; }) } });
  const pending = f.api.checkBundleBeforeAdd({ productId: 'milk', listId: 'list' });
  await new Promise(done => setImmediate(done));
  f.switchScope(); resolve({ data: { productId: 'milk', offers: [{ bundlePromotionId: 'old' }], hasOffers: true } });
  assert.equal(await pending, null);
  assert.equal(f.documents.size, 0);
});
