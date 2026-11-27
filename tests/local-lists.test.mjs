import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteListReplicaStore } from '../src/features/lists/local/sqlite-store.ts';
import { ListReplica } from '../src/features/lists/local/replica.ts';
const adapter = db => ({ execAsync: async sql => db.exec(sql), runAsync: async (sql, ...args) => db.prepare(sql).run(...args),
  getFirstAsync: async (sql, ...args) => db.prepare(sql).get(...args) || null, getAllAsync: async (sql, ...args) => db.prepare(sql).all(...args) });
const product = { id: 'product', title: 'Milk', barcode: '0500000001', lowestPrice: 1.25 };
const item = { id: 'item', productId: 'product', productName: 'Milk', quantity: 2, isPurchased: false, isUrgent: false, productAtShopId: 'supplier', shopId: 'wholesale' };
const list = { id: 'list', name: 'Restock', description: '', itemCount: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01', products: [item] };
const clone = value => JSON.parse(JSON.stringify(value));
const fail = (status, message = 'permission changed') => Object.assign(new Error(message), { response: { status, data: { error: message } } });
async function fixture(t) {
  const db = new DatabaseSync(':memory:'); const store = new SqliteListReplicaStore(adapter(db)); await store.initialize();
  t.after(() => db.close()); return { store, db };
}
function server() {
  let detail = null; let commits = 0; let loseResponse = false;
  const receipts = new Map(); const requests = [];
  const transport = {
    overview: async () => detail ? [{ ...detail, itemCount: detail.products.length, products: undefined }] : [],
    detail: async id => { if (detail?.id !== id) throw fail(404); return clone(detail); },
    apply: async operation => {
      requests.push(clone(operation));
      if (receipts.has(operation.operationId)) return clone(receipts.get(operation.operationId));
      const { input, kind } = operation; const mappings = {};
      if (kind === 'create') { detail = { ...list, id: 'server-list', name: input.name, products: [] }; mappings[input.localId] = detail.id; }
      else {
        assert.equal(input.listId, detail.id);
        if (kind === 'add-product') { detail.products.push({ ...item, id: 'server-item', quantity: input.quantity }); mappings[input.localItemId] = 'server-item'; }
        if (kind === 'update-quantity') { assert.equal(input.listProductId, 'server-item'); if (input.baseQuantity !== detail.products[0].quantity) throw fail(409, 'changed on another device'); detail.products[0].quantity = input.quantity; }
        if (kind === 'toggle-purchased') detail.products[0].isPurchased = input.isPurchased;
      }
      commits++;
      const result = clone({ operationId: operation.operationId, data: kind === 'create' ? { id: detail.id } : {}, mappings,
        snapshots: { overview: await transport.overview(), details: { [detail.id]: detail } } });
      receipts.set(operation.operationId, result);
      if (loseResponse) { loseResponse = false; throw new Error('connection lost after commit'); }
      return result;
    },
  };
  return { transport, requests, receipts, get commits() { return commits; }, dropNextResponse() { loseResponse = true; } };
}

test('SQLite saves an offline list, add, edit and flag across restart and maps dependent IDs without duplicate replay', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'paymi-lists-')); t.after(() => rm(dir, { recursive: true, force: true }));
  let db = new DatabaseSync(join(dir, 'lists.db'));
  let store = new SqliteListReplicaStore(adapter(db)); await store.initialize();
  const remote = server();
  let replica = new ListReplica('owner.shop', store, remote.transport);
  const created = await replica.enqueue('create', { name: 'Offline restock' });
  const add = await replica.enqueue('add-product', { listId: created.id, productId: product.id, product, quantity: 3 });
  await replica.enqueue('update-quantity', { listId: created.id, listProductId: add.data.listProductId, quantity: 5 });
  await replica.enqueue('toggle-purchased', { listId: created.id, listProductId: add.data.listProductId });
  assert.equal(remote.requests.length, 0);
  assert.equal((await replica.detail(created.id)).products[0].quantity, 5);
  db.close(); db = new DatabaseSync(join(dir, 'lists.db')); t.after(() => db.close());
  store = new SqliteListReplicaStore(adapter(db)); await store.initialize();
  replica = new ListReplica('owner.shop', store, remote.transport);
  assert.equal((await replica.operations()).length, 4);
  assert.equal((await replica.detail(created.id)).products[0].isPurchased, true);
  remote.dropNextResponse(); await replica.flush();
  assert.equal(remote.commits, 1); assert.equal((await replica.operations()).length, 4);
  await replica.flush();
  assert.equal(remote.commits, 4); assert.equal((await replica.operations()).length, 0);
  assert.equal((await replica.detail(created.id)).products[0].quantity, 5);
  assert.equal((await replica.detail(created.id)).products[0].isPurchased, true);
  assert.equal((await replica.overview()).length, 1);
  assert.deepEqual(remote.requests[0], remote.requests[1]);
  assert.equal(new ListReplica('other.shop', store, remote.transport).scope, 'other.shop');
  assert.equal(await new ListReplica('other.shop', store, remote.transport).overview(), null);
});

test('permission rejection is retained and blocks dependent changes until explicitly resolved', async t => {
  const { store } = await fixture(t); let calls = 0;
  const replica = new ListReplica('owner.shop', store, { overview: async () => [], detail: async () => list, apply: async () => { calls++; throw fail(403); } });
  await replica.seed([{ key: 'overview', value: [list] }, { key: 'detail:list', value: list }]);
  await replica.enqueue('rename', { listId: 'list', name: 'Saved offline name' });
  await replica.enqueue('toggle-urgent', { listId: 'list', listProductId: 'item' });
  await replica.flush(); await replica.flush();
  assert.equal(calls, 1);
  const [conflict, dependent] = await replica.operations();
  assert.equal(conflict.status, 'conflict'); assert.equal(dependent.status, 'pending');
  assert.equal((await replica.detail('list')).name, 'Saved offline name');
  await assert.rejects(replica.discard(dependent.operationId), /Only a rejected/);
  await replica.discard(conflict.operationId);
  assert.equal((await replica.detail('list')).name, 'Restock');
  assert.equal((await replica.detail('list')).products[0].isUrgent, true);
});

test('multi-device quantity conflict preserves server changes and the rejected local intention', async t => {
  const { store } = await fixture(t); const remote = server();
  const a = new ListReplica('device-a', store, remote.transport);
  const local = await a.enqueue('create', { name: 'Shared' }); await a.flush();
  await a.enqueue('add-product', { listId: local.id, productId: product.id, product, quantity: 2 }); await a.flush();
  const b = new ListReplica('device-b', store, remote.transport); await b.refresh(); await b.refresh('server-list');
  await a.enqueue('update-quantity', { listId: 'server-list', listProductId: 'server-item', quantity: 4 });
  await b.enqueue('update-quantity', { listId: 'server-list', listProductId: 'server-item', quantity: 8 });
  await a.flush(); await b.flush();
  assert.equal((await remote.transport.detail('server-list')).products[0].quantity, 4);
  assert.equal((await b.operations())[0].status, 'conflict');
  assert.equal((await b.detail('server-list')).products[0].quantity, 8);
});

test('late refresh cannot resurrect a snapshot from before a committed local mutation', async t => {
  const { store } = await fixture(t); let resolve;
  const replica = new ListReplica('owner.shop', store, { overview: () => new Promise(done => { resolve = done; }), detail: async () => list, apply: async operation => ({ operationId: operation.operationId, data: {}, mappings: {}, snapshots: { overview: [{ ...list, name: 'New' }], details: { list: { ...list, name: 'New' } } } }) });
  await replica.seed([{ key: 'overview', value: [list] }, { key: 'detail:list', value: list }]);
  const stale = replica.refresh(); await new Promise(done => setTimeout(done, 0));
  await replica.enqueue('rename', { listId: 'list', name: 'New' }); await replica.flush();
  resolve([list]); await stale;
  assert.equal((await replica.overview())[0].name, 'New');
});

test('failed local transaction rolls back both list rows and outbox; item reads use a scoped index', async t => {
  const { store, db } = await fixture(t);
  await store.commit('a', { documents: [{ key: 'detail:list', value: list }] });
  await assert.rejects(store.commit('a', { documents: [{ key: 'detail:list', value: { ...list, name: 'Broken', products: [item, item] } }], put: { operationId: 'op', createdAt: 1 } }));
  assert.equal((await store.read('a', 'detail:list')).name, 'Restock');
  assert.equal((await store.operations('a')).length, 0);
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT payload FROM list_items WHERE scope=? AND list_id=? ORDER BY id').all('a', 'list').map(row => row.detail).join(' ');
  assert.match(plan, /SEARCH list_items USING INDEX/);
  assert.doesNotMatch(plan, /SCAN list_items/);
});

test('inactive identity stops replay; ordinary offline data remains isolated and durable', async t => {
  const { store } = await fixture(t); let active = true; const remote = server();
  const replica = new ListReplica('owner.shop', store, remote.transport, () => {}, () => active);
  await replica.enqueue('create', { name: 'Original shop' }); active = false;
  await replica.flush(); assert.equal(remote.requests.length, 0);
  await assert.rejects(replica.enqueue('create', { name: 'Wrong shop' }), /shop changed/);
  assert.equal((await replica.operations()).length, 1);
});

test('cached bundles preserve the offer prompt and free-item projection without a server request', async t => {
  const { localBundleCheck } = await import('../src/features/lists/local/bundles.ts');
  const { store } = await fixture(t);
  const now = Date.parse('2026-11-22T00:00:00Z');
  const catalog = { ...product, shops: [{ productAtShopId: 'supplier', shopId: 'wholesale', name: 'Wholesale', effectivePrice: 1.25 }], bundles: [
    { id: 'offer', name: 'Buy 2 get tea', shopId: 'wholesale', isActive: true, startDate: '2026-11-01', endDate: '2026-12-01', promotionType: 'BUY_X_GET_Y', buyItems: [{ productId: product.id, quantity: 2 }], getItems: [{ productId: 'tea', quantity: 1 }] },
    { id: 'expired', name: 'Expired', shopId: 'wholesale', isActive: true, endDate: '2026-11-01', buyItems: [{ productId: product.id, quantity: 1 }] },
  ] };
  const check = await localBundleCheck(catalog, list, async id => ({ id, title: 'Tea' }), now);
  assert.equal(check.offers.length, 1); assert.equal(check.offers[0].freeItems[0].productName, 'Tea');
  assert.equal(check.offers[0].additionalNeeded, 0);
  const replica = new ListReplica('owner.shop', store, server().transport);
  await replica.seed([{ key: 'overview', value: [list] }, { key: 'detail:list', value: list }]);
  await replica.enqueue('claim-bundle', { listId: 'list', productAtShopId: 'supplier', bundlePromotionId: 'offer', quantity: 4, preview: { product, check, offer: check.offers[0] } });
  const products = (await replica.detail('list')).products;
  assert.equal(products.find(row => row.productId === 'product').quantity, 4);
  assert.equal(products.find(row => row.productId === 'tea').freeQuantity, 2);
  assert.equal(products.find(row => row.productId === 'tea').isFreeItem, true);
  assert.equal(await localBundleCheck(product, list, async () => null, now), null);
});

test('moving to Out of Stock preserves separate source rows; chained aliases resolve after supplier-row merges', async t => {
  const { projectDetail, remapInput } = await import('../src/features/lists/local/model.ts');
  assert.equal(remapInput({ listProductId: 'local-item' }, { 'local-item': 'server-item', 'server-item': 'merged-item' }).listProductId, 'merged-item');
  const aggregate = { ...list, id: 'out-of-stock', products: [{ ...item, id: 'other-source', listId: 'other', outOfStockSourceListId: 'other' }] };
  const operation = { operationId: 'operation-1', kind: 'mark-out-of-stock', input: { listId: 'list', listProductId: item.id, movedRow: item }, createdAt: 1, status: 'pending', attempts: 0 };
  const result = projectDetail('out-of-stock', aggregate, [operation]);
  assert.equal(result.products.length, 2);
  assert.equal(result.products[0].id, 'other-source');
  assert.equal(result.products[1].id, 'item');
  assert.equal(result.products[1].quantity, 2);
});
