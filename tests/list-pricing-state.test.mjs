import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SqliteListReplicaStore } from '../src/features/lists/local/sqlite-store.ts';
import { ListReplica } from '../src/features/lists/local/replica.ts';
import { awaitingShop, listPriceLabel } from '../src/features/lists/pricing-state.ts';
import { collectionProducts, summarizeCollectionShops } from '../src/features/collect/model.ts';

for (const price of [2.5, null]) test(`pending addition stays quiet offline, then receives its real supplier with price ${price}`, async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new SqliteListReplicaStore({ execAsync: async sql => db.exec(sql),
    runAsync: async (sql, ...args) => db.prepare(sql).run(...args),
    getFirstAsync: async (sql, ...args) => db.prepare(sql).get(...args) ?? null,
    getAllAsync: async (sql, ...args) => db.prepare(sql).all(...args) });
  await store.initialize();
  const list = { id: 'list', name: 'Restock', products: [], createdAt: '', updatedAt: '', itemCount: 0 };
  await store.commit('u', { documents: [{ key: 'detail:list', value: list }, { key: 'overview', value: [list] }] });
  let online = false, requests = 0;
  const transport = { overview: async () => [list], detail: async () => list, apply: async op => {
    requests++;
    if (!online) throw new Error('Offline');
    const product = { id: 'server-item', productId: 'p1', productName: 'Milk', quantity: 2,
      productAtShopId: 'stock-1', shopId: 'supplier-1', shopName: 'Real supplier', lowestPrice: price, originalPrice: price,
      offerPrice: null, hasActiveOffer: false, isPurchased: false };
    return { operationId: op.operationId, data: {}, mappings: { [op.input.localItemId]: product.id },
      snapshots: { overview: [{ ...list, itemCount: 1 }], details: { list: { ...list, products: [product] } } } };
  } };
  const replica = new ListReplica('u', store, transport);
  await replica.enqueue('add-product', { listId: 'list', productId: 'p1', product: { id: 'p1', title: 'Milk' }, quantity: 2 });
  const pending = (await replica.detail('list')).products[0];
  assert.equal(requests, 0, 'local addition does not wait for supplier assignment');
  assert.equal(awaitingShop(pending), true); assert.equal(listPriceLabel(pending), null);
  assert.deepEqual(summarizeCollectionShops([pending]), []);
  assert.equal(collectionProducts([pending], {}).length, 1, 'pending addition remains visible in All shops');
  await replica.flush();
  const reopened = new ListReplica('u', store, transport);
  assert.equal(listPriceLabel((await reopened.detail('list')).products[0]), null, 'offline retry never becomes No price');
  online = true; await reopened.flush();
  const resolved = (await reopened.detail('list')).products[0];
  assert.equal(awaitingShop(resolved), false);
  assert.equal(listPriceLabel(resolved), price === null ? 'No price' : '£2.50');
  assert.equal(summarizeCollectionShops([resolved])[0].shopName, 'Real supplier');
  assert.equal((await reopened.operations()).length, 0);
});
test('explicit bundle free items remain free and existing supplier assignments survive quantity edits', () => {
  assert.equal(listPriceLabel({ productAtShopId: '', shopId: 'supplier', isFreeItem: true }), 'Free');
  const product = { productAtShopId: 'stock', shopId: 'supplier', lowestPrice: 3, quantity: 1 };
  assert.equal(listPriceLabel({ ...product, quantity: 4 }), '£3.00');
});
