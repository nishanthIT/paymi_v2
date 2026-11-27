import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SqliteCatalogStore } from '../src/features/products/catalog-store.ts';
import { catalogProduct } from '../src/features/products/catalog-model.ts';
import { presentLocalProduct } from '../src/features/products/catalog-pricing.ts';
import { syncCatalog } from '../src/features/products/catalog-sync.ts';
import { readLocalSession } from '../src/utils/local-session.ts';
import { localComparison } from '../src/features/products/catalog-comparison.ts';
import { CatalogLookup } from '../src/features/products/catalog-lookup.ts';

const product = (id = 'p1', more = {}) => ({ id, title: 'Green Tea', barcode: '036000291452',
  img: 'https://example.invalid/tea.jpg', rrp: 2.99, packagingConfigurations: [{ id: 'case1', caseBarcode: 'CASE-001', unitsPerCase: 12 }],
  shops: [{ productAtShopId: 'pas1', shopId: 'wholesale1', price: 12, priceInput: { price: 12, offerPrice: 10, offerExpiryDate: '2026-11-01T00:00:00Z' } }], ...more });
const page = (items, next = items.at(-1)?.version ?? '0', hasMore = false) => ({ changes: items, nextCursor: next, hasMore, visibility: 'all' });
const change = (version, p = product()) => ({ productId: p.id, product: p, version: String(version), deleted: false });
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  let fail = false;
  const store = new SqliteCatalogStore({
    execAsync: async sql => db.exec(sql),
    runAsync: async (sql, ...args) => { if (fail && sql.startsWith('INSERT INTO catalog_cursors')) throw new Error('disk full'); return db.prepare(sql).run(...args); },
    getFirstAsync: async (sql, ...args) => db.prepare(sql).get(...args) ?? null,
    getAllAsync: async (sql, ...args) => db.prepare(sql).all(...args),
  });
  t.after(() => db.close());
  return { db, store, fail: value => { fail = value; } };
}
test('catalog indexes unit/GTIN/case aliases, identity metadata without pricing, FTS and account isolation', async t => {
  const { store, db } = fixture(t);
  await store.apply('user1', '0', page([change(1)]));
  assert.equal((await store.byBarcode('user1', '0036000291452')).rrp, undefined);
  assert.equal((await store.byBarcode('user1', 'CASE-001')).shops, undefined);
  assert.equal((await store.byBarcode('user1', 'CASE-001')).packagingConfigurations[0].unitsPerCase, 12);
  assert.equal(await store.byBarcode('user2', '036000291452'), null);
  assert.equal((await store.search('user1', 'green te'))[0].id, 'p1');
  assert.equal((await store.search('user1', 'Tea OR " *'))?.length, 0);
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT product_id FROM catalog_aliases WHERE scope=? AND barcode=?').all('user1', 'CASE-001');
  assert.match(plan.map(row => row.detail).join(' '), /SEARCH.*INDEX/);
});
test('one failed page rolls back aliases, products, FTS and cursor; retry applies once', async t => {
  const { store, fail } = fixture(t);
  await store.apply('u', '0', page([change(1)]));
  fail(true);
  await assert.rejects(store.apply('u', '1', page([change(2, product('p1', { title: 'New Tea', barcode: 'NEW' }))])), /disk full/);
  assert.equal(await store.cursor('u'), '1');
  assert.equal((await store.byBarcode('u', '036000291452')).title, 'Green Tea');
  assert.equal(await store.byBarcode('u', 'NEW'), null);
  fail(false);
  await store.apply('u', '1', page([change(2, product('p1', { title: 'New Tea', barcode: 'NEW' }))]));
  assert.equal(await store.byBarcode('u', '036000291452'), null);
  assert.equal((await store.search('u', 'new'))[0].title, 'New Tea');
});
test('deletions retain versions and block delayed/offline resurrection; aliases can be reassigned', async t => {
  const { store } = fixture(t);
  await store.apply('u', '0', page([change(1)]));
  await store.apply('u', '1', page([{ productId: 'p1', version: '2', deleted: true }]));
  assert.equal(await store.byBarcode('u', 'CASE-001'), null);
  assert.equal(await store.saveRemote('u', product(), Date.now() + 1000), null);
  assert.equal((await store.byId('u', 'p1')).version, '2');
  assert.equal((await store.search('u', 'tea')).length, 0);
  await store.apply('u', '2', page([change(3, product('p2'))]));
  assert.equal((await store.byBarcode('u', 'CASE-001')).id, 'p2');
  assert.deepEqual(await store.stats().then(({ products, tombstones }) => ({ products, tombstones })), { products: 1, tombstones: 1 });
});
test('ambiguous case aliases fail safely instead of choosing an arbitrary product', async t => {
  const { store } = fixture(t);
  await store.apply('u', '0', page([change(1), change(2, product('p2', { barcode: 'OTHER' }))]));
  await assert.rejects(store.byBarcode('u', 'CASE-001'), error => error.code === 'AMBIGUOUS_BARCODE');
  assert.equal((await store.byBarcode('u', '036000291452')).id, 'p1');
});
test('usage acknowledgement cannot erase a scan recorded while upload was in flight', async t => {
  const { store } = fixture(t);
  await store.markUsed('u', ['p1', 'p1'], 100);
  const batch = await store.usage('u');
  await store.markUsed('u', ['p1'], 200);
  await store.acknowledgeUsage('u', batch);
  assert.equal((await store.usage('u'))[0].usedAt, 200);
  await store.acknowledgeUsage('u', await store.usage('u'));
  assert.equal((await store.usage('u')).length, 0);
});
test('sync resumes committed pages after failure and stops old-account responses before applying', async t => {
  const { store } = fixture(t);
  let calls = [];
  await assert.rejects(syncCatalog({ store, scope: 'u', active: () => true, yield: async () => {}, fetch: async cursor => {
    calls.push(cursor); if (cursor === '1') throw new Error('offline'); return page([change(1)], '1', true);
  } }), /offline/);
  assert.equal(await store.cursor('u'), '1');
  assert.equal(await store.isComplete('u'), false, 'a partial download is not a complete offline catalog');
  await syncCatalog({ store, scope: 'u', active: () => true, fetch: async cursor => { calls.push(cursor); return page([change(2, product('p2', { barcode: 'OTHER' }))]); } });
  assert.deepEqual(calls, ['0', '1', '1']);
  assert.equal(await store.isComplete('u'), true);
  let active = true;
  await syncCatalog({ store, scope: 'u', active: () => active, fetch: async () => { active = false; return page([change(3)]); } });
  assert.equal(await store.cursor('u'), '2');
});
test('permission visibility changes require resetting the authorized catalog partition', async t => {
  const { store } = fixture(t);
  await store.apply('u', '0', page([change(1)]));
  await assert.rejects(store.apply('u', '1', { ...page([], '1'), visibility: 'approved' }), error => error.code === 'CATALOG_RESET_REQUIRED');
  await store.reset('u');
  assert.equal(await store.isComplete('u'), false);
  assert.equal(await store.cursor('u'), '0');
  assert.equal(await store.byBarcode('u', '036000291452'), null);
});
test('cache excludes image bytes/secrets and re-evaluates dated prices without a network request', () => {
  const safe = catalogProduct(product('p1', { img: 'data:image/png;base64,AAAA', shops: [{ price: 2, token: 'secret', priceInput: { price: 2, offerPrice: 1, offerExpiryDate: '2026-01-01T00:00:00Z' } }] }));
  assert.equal(safe.img, undefined);
  assert.equal(safe.shops[0].token, undefined);
  assert.equal(presentLocalProduct(safe, undefined, Date.parse('2026-02-01')).lowestPrice, 2);
  const current = product('p1', { shops: [{ priceInput: { offerPriceSource: 'SUPPLIER_SYNC_CURRENT', current: { effectivePrice: 1, regularPrice: 2, promotionPrice: 1, validUntil: '2026-01-01' } } }] });
  assert.equal(presentLocalProduct(current, undefined, Date.parse('2026-02-01')).lowestPrice, 2);
});
test('usable session restore uses local storage only and rejects expired/mismatched identities', async () => {
  const token = user => `x.${Buffer.from(JSON.stringify({ ...user, exp: Date.now() / 1000 + 600 })).toString('base64url')}.x`;
  const user = { id: 1, userType: 'CUSTOMER' };
  const storage = { migrateLegacyToken: async () => {}, getToken: async () => token(user), getUser: async () => JSON.stringify(user) };
  assert.deepEqual(await readLocalSession(storage), user);
  assert.equal(await readLocalSession({ ...storage, getUser: async () => JSON.stringify({ ...user, id: 2 }) }), null);
  assert.equal(await readLocalSession({ ...storage, getToken: async () => 'invalid' }), null);
  assert.equal(await readLocalSession({ ...storage, getUser: async () => '{corrupt' }), null);
});
test('offline comparison includes available suppliers and only active bundles', () => {
  const now = Date.parse('2026-11-22');
  const p = product('p1', { catalogSyncedAt: now, bundles: [
    { id: 'active', shopId: 'wholesale1', isActive: true, endDate: '2026-12-01', buyItems: [], getItems: [] },
    { id: 'expired', shopId: 'wholesale1', isActive: true, endDate: '2026-01-01', buyItems: [], getItems: [] },
  ] });
  const result = localComparison(p, now);
  assert.equal(result.shops[0].effectivePrice, 12);
  assert.deepEqual(result.bundles.map(row => row.id), ['active']);
  assert.equal(result.cachedAt, now);
  assert.equal(localComparison({ id: 'p1', title: 'Partial remote result' }), null);
});
test('lookup uses catalog offline and never returns an old alias after a feed replacement', async t => {
  const { store } = fixture(t);
  let online = true, calls = 0;
  const engine = new CatalogLookup({ store: async () => store, context: () => ({ scope: 'u', generation: 1, expiresAt: 1e15 }),
    online: () => online, remote: async () => { calls++; return product(); }, used: () => {} });
  assert.equal((await engine.lookup('036000291452')).id, 'p1');
  assert.equal(calls, 1);
  online = false;
  assert.equal((await engine.lookup('CASE-001')).rrp, undefined);
  await new Promise(resolve => setImmediate(resolve));
  await store.apply('u', '0', page([change(1, product('p1', { barcode: 'NEW', packagingConfigurations: [] }))]));
  await assert.rejects(engine.lookup('036000291452'), /not saved/);
  await assert.rejects(engine.lookup('CASE-001'), /not saved/);
  assert.equal((await engine.lookup('NEW')).id, 'p1');
  assert.equal(calls, 1);
});
test('concurrent misses share one request; a deletion arriving during it wins', async t => {
  const { store } = fixture(t);
  let resolve, calls = 0;
  const deferred = new Promise(done => { resolve = done; });
  const engine = new CatalogLookup({ store: async () => store, context: () => ({ scope: 'u', generation: 1, expiresAt: 1e15 }),
    online: () => true, remote: async () => { calls++; return deferred; }, used: () => {} });
  const results = Array.from({ length: 25 }, () => engine.lookup('036000291452'));
  await new Promise(done => setImmediate(done));
  assert.equal(calls, 1);
  await store.apply('u', '0', page([{ productId: 'p1', deleted: true, version: '1' }]));
  resolve(product());
  const settled = await Promise.allSettled(results);
  assert.ok(settled.every(result => result.status === 'rejected' && /removed/.test(result.reason.message)),
    'a deletion conflict must not open the new-product form or resurrect the product');
});
test('old account responses cannot enter a newly selected local catalog', async t => {
  const { store } = fixture(t);
  let resolve, context = { scope: 'u1', generation: 1, expiresAt: 1e15 };
  const engine = new CatalogLookup({ store: async () => store, context: () => context, online: () => true,
    remote: () => new Promise(done => { resolve = done; }), used: () => {} });
  const pending = engine.lookup('036000291452');
  await new Promise(done => setImmediate(done));
  context = { ...context, scope: 'u2', generation: 2 }; resolve(product());
  await assert.rejects(pending, /Account or shop changed/);
  assert.equal(await store.byId('u1', 'p1'), null);
  assert.equal(await store.byId('u2', 'p1'), null);
});
test('reviewed case scans use exactly that packaging price and preserve scalar size compatibility', () => {
  const p = product('p1', { packagingConfigurations: [{ id: 'case1', caseBarcode: 'CASE-001', unitsPerCase: 12, packageSize: '250g' }],
    shops: [{ productAtShopId: 'unit', packagingId: null, price: 1, effectivePrice: 1, priceTiers: [{ packagingId: 'case1', quantity: 12, price: 10 }] },
      { productAtShopId: 'unavailable', price: 2, effectivePrice: 2, priceTiers: [] }] });
  const result = presentLocalProduct(p, 'CASE-001');
  assert.equal(result.caseSize, '12'); assert.equal(result.packetSize, '250g');
  assert.equal(result.shops[0].price, 10); assert.equal(result.shops[0].unitsPerPack, 12);
  assert.equal(result.shops[1].price, null); assert.equal(result.shops[1].availableForScannedPackaging, false);
});
test('all cached scans return product identity with zero server calls, including former live-price callers', async t => {
  const { store } = fixture(t);
  await store.apply('u', '0', page([change(1)]));
  let calls = 0, spinners = 0;
  const engine = new CatalogLookup({ store: async () => store,
    context: () => ({ scope: 'u', generation: 1, expiresAt: 1e15 }), online: () => true,
    remote: async () => { calls++; throw new Error('Cached scan must not contact server'); }, used: () => {} });
  for (const code of ['036000291452', '0036000291452', 'CASE-001']) {
    const result = await engine.lookup(code, { requireLive: true, onRemoteStart: () => spinners++ });
    assert.equal(result.id, 'p1'); assert.equal(result.rrp, undefined);
    assert.equal(result.shops, undefined); assert.equal(result.img, 'https://example.invalid/tea.jpg');
  }
  assert.equal(calls, 0); assert.equal(spinners, 0);
});
test('a first case scan saves all identity aliases without any supplier prices', async t => {
  const { store } = fixture(t);
  const canonical = product('p1', { shops: [{ productAtShopId: 'unit', price: 1, effectivePrice: 1, unitsPerPack: 1,
    packagingId: null, priceTiers: [{ packagingId: 'case1', quantity: 12, price: 10 }] }] });
  let calls = 0;
  const engine = new CatalogLookup({ store: async () => store, context: () => ({ scope: 'u', generation: 1, expiresAt: 1e15 }),
    online: () => true, remote: async () => { calls++; return { scanned: presentLocalProduct(canonical, 'CASE-001'), canonical }; }, used: () => {} });
  assert.equal((await engine.lookup('CASE-001')).caseSize, '12');
  const unit = await engine.lookup('036000291452');
  assert.equal(unit.shops, undefined); assert.equal(unit.barcode, canonical.barcode);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await store.byId('u', 'p1')).product.shops, undefined);
  assert.equal((await engine.lookup('CASE-001')).caseSize, '12');
  assert.equal(calls, 1);
});
test('background bootstrap recognizes an already cached identity without rebuilding barcode/search indexes', async t => {
  const { store, db } = fixture(t);
  await store.saveRemote('u', product(), Date.now());
  db.exec("CREATE TRIGGER prevent_reindex BEFORE DELETE ON catalog_aliases BEGIN SELECT RAISE(ABORT,'unchanged identity was reindexed'); END;");
  await store.apply('u', '0', page([change(1)]));
  assert.equal((await store.byId('u', 'p1')).version, '1');
  assert.equal(await store.cursor('u'), '1');
  assert.equal((await store.byBarcode('u', 'CASE-001')).id, 'p1');
});
test('upgrading removes pricing, keeps identities/tombstones and repairs the legacy sync cursor', async t => {
  const { store, db } = fixture(t);
  await store.apply('u', '0', page([change(1), { productId: 'deleted', version: '2', deleted: true }]));
  db.prepare('UPDATE catalog_products SET payload=? WHERE id=?').run(JSON.stringify(product()), 'p1');
  db.exec('PRAGMA user_version=1');
  const upgraded = new SqliteCatalogStore({ execAsync: async sql => db.exec(sql), runAsync: async (sql,...args) => db.prepare(sql).run(...args),
    getFirstAsync: async (sql,...args) => db.prepare(sql).get(...args) ?? null, getAllAsync: async (sql,...args) => db.prepare(sql).all(...args) });
  await upgraded.initialize();
  const raw = JSON.parse(db.prepare('SELECT payload FROM catalog_products WHERE id=?').get('p1').payload);
  assert.equal(raw.shops, undefined); assert.equal(raw.rrp, undefined);
  assert.equal((await upgraded.byBarcode('u', 'CASE-001')).id, 'p1');
  assert.equal((await upgraded.byId('u', 'deleted')).product, null);
  assert.equal(await upgraded.cursor('u'), '0');
  assert.equal(await upgraded.isComplete('u'), false);
});

// Expo iOS SQLiteBindValue.swift uses sqlite3_bind_text with length -1.
// Mirror its NUL-terminated binding, rather than Node's length-aware binding.
function nativeBindings(db, platform = 'ios') {
  // Android binds an explicit UTF-8 length; iOS currently binds length -1.
  const bind = args => args.map(value => platform === 'ios' && typeof value === 'string' ? value.split('\0')[0] : value);
  return { execAsync: async sql => db.exec(sql), runAsync: async (sql, ...args) => db.prepare(sql).run(...bind(args)),
    getFirstAsync: async (sql, ...args) => db.prepare(sql).get(...bind(args)) ?? null,
    getAllAsync: async (sql, ...args) => db.prepare(sql).all(...bind(args)) };
}
for (const platform of ['ios', 'android']) test(`${platform} bindings keep cursors, visibility and completion separate across pages and reopen`, async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new SqliteCatalogStore(nativeBindings(db, platform));
  await store.apply('u', '0', page([change(1)], '1', true));
  assert.equal(await store.cursor('u'), '1');
  assert.equal(await store.isComplete('u'), false);
  await store.apply('u', '1', page([change(2, product('p2', { barcode: 'NEXT', caseBarcode: null, packagingConfigurations: [] }))], '2', false));
  assert.equal(await store.cursor('u'), '2'); assert.equal(await store.isComplete('u'), true);
  assert.equal((await store.byBarcode('u', 'NEXT')).id, 'p2');
  const reopened = new SqliteCatalogStore(nativeBindings(db, platform));
  assert.equal(await reopened.cursor('u'), '2'); assert.equal(await reopened.isComplete('u'), true);
  await assert.rejects(reopened.apply('u', '2', { ...page([], '2'), visibility: 'approved' }), error => error.code === 'CATALOG_RESET_REQUIRED');
});
for (const platform of ['ios', 'android']) test(`${platform} v2 catalog upgrade preserves cached products and tombstones while repairing sync state`, async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const original = new SqliteCatalogStore(nativeBindings(db, platform));
  await original.apply('u', '0', page([change(1), { productId: 'deleted', version: '2', deleted: true }]));
  if (platform === 'ios') db.prepare('UPDATE catalog_cursors SET cursor=? WHERE scope=?').run('all', 'u');
  else {
    db.prepare('INSERT INTO catalog_cursors VALUES(?,?)').run('u\0visibility', 'all');
    db.prepare('INSERT INTO catalog_cursors VALUES(?,?)').run('u\0complete', '2');
  }
  db.exec('PRAGMA user_version=2');
  const repaired = new SqliteCatalogStore(nativeBindings(db, platform));
  assert.equal(await repaired.cursor('u'), '0'); assert.equal(await repaired.isComplete('u'), false);
  assert.equal((await repaired.byBarcode('u', 'CASE-001')).id, 'p1');
  assert.equal((await repaired.byId('u', 'deleted')).product, null);
  await repaired.apply('u', '0', page([change(1)], '1', true));
  assert.equal(await repaired.cursor('u'), '1');
  assert.equal((await repaired.byId('u', 'deleted')).product, null);
});

for (const platform of ['ios', 'android']) test(`${platform} cache inspector pages saved names, searches GTIN aliases and excludes deleted/other-account products`, async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new SqliteCatalogStore(nativeBindings(db, platform));
  const p = product('pedigree', { title: 'Pedigree Adult Wet Dog Food Original In Loaf Can — 400 g',
    barcode: '5000166014793', packagingConfigurations: [{ caseBarcode: '5000166137430', unitsPerCase: 12 }] });
  await store.apply('u', '0', page([
    change(1, product('tie-b', { title: 'A product', barcode: 'B' })),
    change(2, product('tie-a', { title: 'A product', barcode: 'A' })), change(3, p),
    { productId: 'deleted', deleted: true, version: '4' },
  ]));
  await store.saveRemote('other-account', product('private', { title: 'Another account product' }), 1);
  const first = await store.browse('u', null, 1);
  assert.deepEqual(first.products.map(p => p.id), ['tie-a']);
  const second = await store.browse('u', first.next, 1);
  assert.deepEqual(second.products.map(p => p.id), ['tie-b']);
  const third = await store.browse('u', second.next, 1);
  assert.deepEqual(third.products.map(p => p.id), ['pedigree']); assert.equal(third.next, null);
  for (const term of ['pedigree adult', '5000166014793', '05000166014793', '05000166137430']) {
    assert.equal((await store.search('u', term))[0].id, p.id);
  }
  assert.deepEqual(await store.search('other-account', '5000166014793'), []);
  const stats = await store.stats('u', true);
  assert.equal(stats.products, 3); assert.equal(stats.tombstones, 1); assert.ok(stats.bytes > 0);
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT id,title,payload FROM catalog_products WHERE scope=? AND payload IS NOT NULL AND (title,id)>(?,?) ORDER BY title,id LIMIT ?').all('u', 'a product', 'tie-a', 51);
  assert.match(plan.map(row => row.detail).join(' '), /USING INDEX catalog_browse/);
  await assert.rejects(store.browse('u', null, 10000), /page size/);
});
for (const platform of ['ios', 'android']) test(`${platform} a not-yet-downloaded EAN falls back once and survives a cold offline lookup`, async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new SqliteCatalogStore(nativeBindings(db, platform));
  const p = product('pedigree', { title: 'Pedigree Adult Wet Dog Food Original In Loaf Can — 400 g',
    barcode: '5000166014793', packagingConfigurations: [] });
  await store.apply('u', '0', page([change(1, product('first-page', { barcode: 'FIRST' }))], '1', true));
  const calls = [];
  const engine = new CatalogLookup({ store: async () => store, context: () => ({ scope: 'u', generation: 1, expiresAt: 1e15 }),
    online: () => true, used() {}, remote: async barcode => { calls.push(barcode); return p; } });
  assert.equal((await engine.lookup('5000166014793')).id, 'pedigree');
  await new Promise(resolve => setImmediate(resolve));
  const reopened = new SqliteCatalogStore(nativeBindings(db, platform));
  const offline = new CatalogLookup({ store: async () => reopened, context: () => ({ scope: 'u', generation: 1, expiresAt: 1e15 }),
    online: () => false, used() {}, remote: async () => { throw Error('No network allowed'); } });
  assert.equal((await offline.lookup('05000166014793')).id, 'pedigree');
  assert.deepEqual(calls, ['5000166014793']);
  assert.equal((await reopened.byId('u', 'pedigree')).product.shops, undefined);
  assert.equal(await reopened.isComplete('u'), false, 'a successful scan must not pretend the whole catalog is downloaded');
});
