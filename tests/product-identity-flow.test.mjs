import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { CatalogLookup } from '../src/features/products/catalog-lookup.ts';
import { ambiguousBarcode, catalogBarcodes, catalogIdentity } from '../src/features/products/catalog-model.ts';
import { normalizeBarcode } from '../src/features/products/barcode.ts';
import { productIdentity } from '../src/features/products/cache-policy.ts';
import { boundedLocal } from '../src/features/products/local-deadline.ts';

const product = { id: 'p1', title: 'Green Tea', barcode: 'UNIT', rrp: 2,
  matchedPackaging: { id: 'case', caseBarcode: 'CASE', unitsPerCase: 12 },
  packagingConfigurations: [{ id: 'case', caseBarcode: 'CASE', unitsPerCase: 12 }], shops: [{ price: 99 }], bundles: [] };
function fixture() {
  const calls = [], saved = [], rows = new Map(); let blockWrite = false, networkListener;
  const store = {
    byId: async (_scope, id) => rows.has(id) ? { product: rows.get(id), version: '0' } : null,
    byBarcode: async (_scope, barcode) => [...rows.values()].find(row => row.barcode === barcode || row.packagingConfigurations?.some(pack => pack.caseBarcode === barcode)) || null,
    saveRemote: async (_scope, value) => { saved.push(value); if (blockWrite) await new Promise(() => {}); rows.set(value.id, value); return value; },
  };
  const module = { exports: {} };
  const deps = {
    '@react-native-community/netinfo': { addEventListener: listener => { networkListener = listener; return () => {}; } },
    './product-request': { requestProduct: async (url, params) => { calls.push({ url, params }); return { data: product }; } },
    './local-deadline': { boundedLocal }, './barcode': { normalizeBarcode }, './catalog-model': { ambiguousBarcode, catalogBarcodes, catalogIdentity }, './catalog-lookup': { CatalogLookup },
    './catalog-persistence': { openCatalog: async () => store },
    './catalog-runtime': { catalogContext: () => ({ scope: 'u', generation: 1, expiresAt: 1e15 }), recordProductUse() {},
      localCatalogSearch: async term => [...rows.values()].filter(row => row.title.toLowerCase().includes(term.toLowerCase())) },
    './persistent-store': { productCacheStore: { get: async () => null } }, './cache-policy': { productIdentity },
  };
  runInNewContext(ts.transpileModule(readFileSync(new URL('../src/features/products/product-cache.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { module, exports: module.exports, require: name => { assert.ok(deps[name], name); return deps[name]; }, performance });
  return { api: module.exports, calls, saved, rows, network: state => networkListener(state), blockWrites: () => { blockWrite = true; } };
}
test('a case miss uses one identity request, never a follow-up pricing request, then scans locally', async () => {
  const f = fixture();
  const first = await f.api.lookupCachedProduct('CASE');
  assert.equal(first.caseSize, '12'); assert.equal(first.shops, undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await f.api.lookupCachedProduct('UNIT')).title, 'Green Tea');
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].params.projection, 'identity');
  assert.equal(f.saved[0].rrp, undefined);
});
test('search reads local first and renders/cache-reuses a miss while disk writes are blocked', async () => {
  const f = fixture(); let remote = 0;
  f.rows.set('p1', catalogIdentity(product));
  assert.equal((await f.api.searchCachedProducts('Green', async () => { remote++; return []; }))[0].id, 'p1');
  assert.equal(remote, 0);
  f.rows.clear(); f.blockWrites();
  const fetch = async () => { remote++; return [product]; };
  const first = await f.api.searchCachedProducts('Green', fetch);
  assert.equal(first[0].shops, undefined);
  assert.equal((await f.api.searchCachedProducts('Green', fetch))[0].id, 'p1');
  assert.equal((await f.api.lookupCachedProduct('CASE')).id, 'p1');
  assert.equal(remote, 1); assert.equal(f.calls.length, 0);
});
test('LAN scans and searches still reach the API when the public internet probe reports offline', async () => {
  const f = fixture();
  f.network({ isConnected: true, isInternetReachable: false });
  assert.equal((await f.api.lookupCachedProduct('CASE')).id, 'p1');
  assert.equal(f.calls.length, 1);
  let searches = 0;
  assert.equal((await f.api.searchCachedProducts('Missing locally', async () => { searches++; return [product]; }))[0].id, 'p1');
  assert.equal(searches, 1);
});
test('disconnected devices serve saved products and do not send uncached scans or searches', async () => {
  const f = fixture(); f.rows.set('p1', catalogIdentity(product));
  f.network({ isConnected: false, isInternetReachable: false });
  assert.equal((await f.api.lookupCachedProduct('UNIT')).id, 'p1');
  await assert.rejects(f.api.lookupCachedProduct('NOT-SAVED'), /Connect/);
  assert.equal((await f.api.searchCachedProducts('Missing locally', async () => { throw new Error('must not fetch'); })).length, 0);
  assert.equal(f.calls.length, 0);
});
