import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  SqliteProductCacheStore, cachedRecordSize, createRecoveringCacheStore, utf8Bytes,
} from '../src/features/products/cache-store.ts';

function adapter(db) {
  return {
    execAsync: async (sql) => { db.exec(sql); },
    runAsync: async (sql, ...args) => db.prepare(sql).run(...args),
    getFirstAsync: async (sql, ...args) => db.prepare(sql).get(...args) ?? null,
    getAllAsync: async (sql, ...args) => db.prepare(sql).all(...args),
  };
}
function record(barcode = '05012345678900', overrides = {}) {
  return {
    scope: 'CUSTOMER.1.shop1', barcode, productId: `id-${barcode}`,
    payload: JSON.stringify({ id: `id-${barcode}`, title: 'Example £ tea 🫖', barcode }),
    lastAccessedAt: 1000, scanCount: 1, syncedAt: 1000, schemaVersion: 1,
    dataVersion: null, sizeBytes: 1, ...overrides,
  };
}
async function fixture(t, budget) {
  const db = new DatabaseSync(':memory:');
  const store = new SqliteProductCacheStore(adapter(db), budget);
  await store.initialize();
  t.after(() => db.close());
  return { db, store };
}

test('indexed lookup is isolated by account and shop, counters measure UTF-8 and ignore caller size', async (t) => {
  const { db, store } = await fixture(t);
  const first = record();
  await store.put(first);
  await store.put(record(first.barcode, { scope: 'EMPLOYEE.1.shop1', productId: 'private2' }));
  await store.put(record(first.barcode, { scope: 'CUSTOMER.1.shop2', productId: 'private3' }));
  assert.equal((await store.get(first.scope, first.barcode)).productId, first.productId);
  assert.equal((await store.get('CUSTOMER.1.shop2', first.barcode)).productId, 'private3');
  assert.equal(await store.get('CUSTOMER.2.shop1', first.barcode), null);
  assert.equal(utf8Bytes('£🫖'), Buffer.byteLength('£🫖'));
  assert.equal((await store.get(first.scope, first.barcode)).sizeBytes, cachedRecordSize(first));
  const actual = db.prepare('SELECT SUM(size_bytes) AS bytes, COUNT(*) AS count FROM product_cache').get();
  assert.deepEqual({ ...await store.stats() }, { sizeBytes: actual.bytes, records: actual.count });
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT payload FROM product_cache WHERE scope = ? AND barcode = ?').all(first.scope, first.barcode);
  assert.match(plan.map((row) => row.detail).join(' '), /SEARCH product_cache USING INDEX sqlite_autoindex_product_cache_1/);
  assert.doesNotMatch(plan.map((row) => row.detail).join(' '), /SCAN product_cache/);
});

test('newer synchronized data wins while usage survives revalidation and concurrent writes deduplicate', async (t) => {
  const { store } = await fixture(t);
  const first = record();
  await Promise.all(Array.from({ length: 25 }, (_, i) => store.put({ ...first, syncedAt: 1000 + i, dataVersion: String(i) })));
  assert.equal((await store.stats()).records, 1);
  await Promise.all(Array.from({ length: 50 }, (_, i) => store.touch(first.scope, first.barcode, 2000 + i)));
  await store.put({ ...first, payload: 'older response', syncedAt: 1000 });
  assert.equal((await store.get(first.scope, first.barcode)).dataVersion, '24');
  await store.put({ ...first, payload: 'newer response', syncedAt: 3000 });
  const saved = await store.get(first.scope, first.barcode);
  assert.equal(saved.payload, 'newer response');
  assert.equal(saved.scanCount, 51);
  assert.equal(saved.lastAccessedAt, 2049);
  assert.equal((await store.stats()).records, 1);
});

test('soft-limit eviction protects recently/frequently used entries and enforces a global record bound', async (t) => {
  const budget = { targetBytes: 1300, softBytes: 1600, hardBytes: 2200, maxRecords: 3 };
  const { store } = await fixture(t, budget);
  await store.put(record('frequent', { scanCount: 20 }));
  await store.put(record('rare'));
  await store.put(record('recent', { lastAccessedAt: 5000 }));
  await store.put(record('other-shop', { scope: 'CUSTOMER.2.shop8', lastAccessedAt: 6000 }));
  assert.ok(await store.get(record().scope, 'frequent'));
  assert.equal(await store.get(record().scope, 'rare'), null);
  assert.ok((await store.stats()).records <= 3);
  for (let i = 0; i < 200; i += 1) {
    await store.put(record(`unique-${i}`, { payload: 'x'.repeat(500), lastAccessedAt: 10_000 + i }));
    const stats = await store.stats();
    assert.ok(stats.sizeBytes <= budget.hardBytes);
    assert.ok(stats.records <= budget.maxRecords);
  }
});

test('oversized records cannot remove valid data or bypass the budget', async (t) => {
  const budget = { targetBytes: 500, softBytes: 600, hardBytes: 700, maxRecords: 5 };
  const { store } = await fixture(t, budget);
  const first = record();
  await store.put(first);
  await store.put(record('oversize', { payload: 'x'.repeat(800) }));
  assert.ok(await store.get(first.scope, first.barcode));
  assert.equal(await store.get(first.scope, 'oversize'), null);
  assert.throws(() => store.put(record('too-big', { payload: 'x'.repeat(17000) })), /too large/);
});

test('physical SQLite page pressure evicts disposable records before retrying a write', async (t) => {
  const { db, store } = await fixture(t);
  // Physical pressure intentionally precedes the much larger logical budget.
  db.exec('PRAGMA max_page_count = 32');
  for (let index = 0; index < 60; index += 1) {
    await store.put(record(`wide-${index}`, { payload: 'x'.repeat(8000), lastAccessedAt: 1000 + index }));
  }
  assert.ok(await store.get(record().scope, 'wide-59'));
  assert.ok((await store.stats()).records < 60);
  assert.ok(db.prepare('PRAGMA page_count').get().page_count <= 32);
});

test('cache cleanup never deletes another scope or permanent business records', async (t) => {
  const { db, store } = await fixture(t);
  db.exec('CREATE TABLE shopping_list (id TEXT); INSERT INTO shopping_list VALUES (\'unsynced\')');
  await store.put(record());
  await store.put(record('other', { scope: 'EMPLOYEE.1.shop1' }));
  await store.clearScope(record().scope);
  assert.equal(await store.get(record().scope, record().barcode), null);
  assert.ok(await store.get('EMPLOYEE.1.shop1', 'other'));
  assert.equal(db.prepare('SELECT id FROM shopping_list').get().id, 'unsynced');
  await store.remove('EMPLOYEE.1.shop1', 'other');
  assert.deepEqual({ ...await store.stats() }, { sizeBytes: 0, records: 0 });
});

test('persistent records survive close/reopen; newer schema versions are preserved on app downgrade', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'paymi-product-cache-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filename = join(dir, 'cache.db');
  let db = new DatabaseSync(filename);
  let store = new SqliteProductCacheStore(adapter(db));
  await store.put(record()); await store.maintain(); db.close();
  db = new DatabaseSync(filename); store = new SqliteProductCacheStore(adapter(db));
  assert.equal((await store.get(record().scope, record().barcode)).productId, record().productId);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
  db.exec('PRAGMA user_version = 99'); db.close();
  db = new DatabaseSync(filename); store = new SqliteProductCacheStore(adapter(db));
  await assert.rejects(() => store.get(record().scope, record().barcode), /newer product cache/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM product_cache').get().count, 1);
  db.close();
});

test('confirmed database corruption recreates only the disposable cache, with one recovery for concurrent callers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'paymi-cache-corruption-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filename = join(dir, 'cache.db');
  const permanent = join(dir, 'shopping-list.json');
  await writeFile(filename, 'a corrupted SQLite database');
  await writeFile(permanent, '{"unsynced":true}');
  let resets = 0;
  let lastDb;
  const store = createRecoveringCacheStore(async () => {
    const db = new DatabaseSync(filename);
    try {
      const store = new SqliteProductCacheStore(adapter(db));
      await store.initialize();
      lastDb = db;
      return { store, close: async () => db.close() };
    } catch (error) { db.close(); throw error; }
  }, async () => { resets += 1; await rm(filename); });
  const results = await Promise.all(Array.from({ length: 8 }, () => store.get(record().scope, record().barcode)));
  assert.ok(results.every((result) => result === null));
  assert.equal(resets, 1);
  await store.put(record());
  assert.ok(await store.get(record().scope, record().barcode));
  assert.equal(await readFile(permanent, 'utf8'), '{"unsynced":true}');
  lastDb.close();
});

test('disk/permission failures and unsupported upgrades do not trigger destructive corruption recovery', async () => {
  for (const message of ['SQLITE_FULL: database or disk is full', 'permission denied', 'Unsupported newer product cache database']) {
    let resets = 0;
    const store = createRecoveringCacheStore(async () => { throw new Error(message); }, async () => { resets += 1; });
    await assert.rejects(() => store.get('scope', 'barcode'), { message });
    assert.equal(resets, 0);
  }
});
