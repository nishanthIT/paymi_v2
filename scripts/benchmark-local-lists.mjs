import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteListReplicaStore } from '../src/features/lists/local/sqlite-store.ts';
import { ListReplica } from '../src/features/lists/local/replica.ts';
const directory = await mkdtemp(join(tmpdir(), 'paymi-lists-benchmark-'));
const file = join(directory, 'lists.db');
const db = new DatabaseSync(file);
const store = new SqliteListReplicaStore({ execAsync: async sql => db.exec(sql), runAsync: async (sql, ...args) => db.prepare(sql).run(...args), getFirstAsync: async (sql, ...args) => db.prepare(sql).get(...args) || null, getAllAsync: async (sql, ...args) => db.prepare(sql).all(...args) });
const count = 100, items = 100, samples = 100;
const lists = Array.from({ length: count }, (_, i) => ({ id: `list-${i}`, name: `Restock ${i}`, description: 'Weekly supplier order', itemCount: items,
  createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-22T00:00:00.000Z',
  products: Array.from({ length: items }, (_, j) => ({ id: `item-${i}-${j}`, productId: `product-${j}`, productAtShopId: `supplier-${j}`, productName: `Product ${j}`, barcode: String(5000000000000 + j), category: 'Groceries', lowestPrice: 2.5, originalPrice: 2.5, offerPrice: null, hasActiveOffer: false, shopName: 'Wholesale', shopId: 'supplier', img: `https://images.example/product-${j}.jpg`, quantity: 2, isPurchased: false, isUrgent: false })) }));
const overview = lists.map(({ products, ...list }) => list);
const legacyBlob = JSON.stringify({ clientState: { queries: [{ queryKey: ['lists'], state: { data: overview } }, ...lists.map(list => ({ queryKey: ['list', list.id], state: { data: list } }))] } });
const summary = values => { values.sort((a,b) => a-b); return { p50Ms: +values[Math.floor(values.length * .5)].toFixed(3), p95Ms: +values[Math.floor(values.length * .95)].toFixed(3) }; };
try {
  await store.initialize();
  const populationStart = performance.now();
  await store.commit('owner.shop', { documents: [{ key: 'overview', value: overview }, ...lists.map(list => ({ key: `detail:${list.id}`, value: list }))] });
  const populationMs = performance.now() - populationStart;
  const before = [], after = [], enqueue = [];
  const replica = new ListReplica('owner.shop', store, { overview: async () => [], detail: async () => { throw Error('No network in local benchmark'); }, apply: async () => { throw Error('Offline'); } });
  for (let i = 0; i < samples; i++) {
    let start = performance.now(); JSON.parse(legacyBlob); before.push(performance.now() - start);
    start = performance.now(); await replica.detail(`list-${i % count}`); after.push(performance.now() - start);
    start = performance.now(); await replica.enqueue('toggle-urgent', { listId: `list-${i % count}`, listProductId: `item-${i % count}-0` }); enqueue.push(performance.now() - start);
  }
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const result = { generatedAt: new Date().toISOString(), environment: { runtime: process.version, platform: process.platform, measurement: 'Host Node SQLite; excludes JS/native bridge and network; not device startup certification' }, workload: { lists: count, itemsPerList: items, totalItems: count * items, samples }, legacyQueryJson: { bytes: Buffer.byteLength(legacyBlob), wholeCacheParse: summary(before) }, localDatabase: { bytes: (await stat(file)).size, initialPopulationMs: +populationMs.toFixed(2), indexedDetailRead: summary(after), durableMutation: summary(enqueue), pendingChangesRetained: (await replica.operations()).length }, queryPlan: db.prepare('EXPLAIN QUERY PLAN SELECT payload FROM list_items WHERE scope=? AND list_id=? ORDER BY id').all('owner.shop', 'list-50').map(row => row.detail) };
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
} finally { db.close(); await rm(directory, { recursive: true, force: true }); }
