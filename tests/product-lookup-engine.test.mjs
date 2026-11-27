import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { ProductLookupEngine } from '../src/features/products/lookup-engine.ts';
import { normalizeBarcode } from '../src/features/products/barcode.ts';
import { productIdentity } from '../src/features/products/cache-policy.ts';
import { setProductCacheSession, getProductCacheContext } from '../src/features/products/cache-session.ts';
import { searchWithIdentityCache } from '../src/features/products/search-cache.ts';

const barcode = '5010511482313';
const key = normalizeBarcode(barcode);
const product = { id: 'p1', title: 'Tea', barcode, caseBarcode: '5010511040445', retailSize: '120g',
  rrp: 2.99, lowestPrice: 1.89, availableInShops: 4, shops: [{ token: 'secret', stock: 12 }],
  img: { url: 'https://example.invalid/tea.jpg', ean: barcode } };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function fixture(options = {}) {
  let now = 1_000_000;
  let context = { scope: 'CUSTOMER.1.shop1', generation: 1, expiresAt: 1e15 };
  let online = true, calls = 0, gets = 0;
  const records = new Map(), jobs = [], events = [];
  const storageKey = (scope, code) => JSON.stringify([scope, code]);
  const store = {
    async get(scope, code) { gets++; return records.get(storageKey(scope, code)) ?? null; },
    async put(record) { records.set(storageKey(record.scope, record.barcode), { ...record }); },
    async touch(scope, code, at, count = 1) { const record = records.get(storageKey(scope, code)); if (record) { record.scanCount += count; record.lastAccessedAt = at; } },
    async remove(scope, code) { records.delete(storageKey(scope, code)); },
    async clearScope() {}, async maintain() {},
    ...options.store,
  };
  const dependencies = { store, context: () => context, online: () => online, now: () => now,
    remote: async code => { calls++; return options.remote ? options.remote(code) : product; },
    schedule: job => jobs.push(job), measure: event => events.push(event), config: options.config };
  let engine = new ProductLookupEngine(dependencies);
  return {
    get engine() { return engine; }, store, records, events,
    get calls() { return calls; }, get gets() { return gets; },
    async flush() { while (jobs.length) { jobs.splice(0).forEach(job => job()); await nextTurn(); } await nextTurn(); },
    read: () => records.get(storageKey(context.scope, key)),
    seed(overrides = {}) { const record = { scope: context.scope, barcode: key, productId: product.id,
      payload: JSON.stringify(productIdentity(product)), syncedAt: now, schemaVersion: 1, dataVersion: null,
      sizeBytes: 400, lastAccessedAt: now, scanCount: 1, ...overrides }; records.set(storageKey(record.scope, record.barcode), record); return record; },
    restart() { engine = new ProductLookupEngine(dependencies); },
    time(value) { now = value; }, offline() { online = false; },
    switch(scope) { context = { ...context, scope, generation: context.generation + 1 }; engine.clearMemory(); },
    expire() { context.expiresAt = now; }, logout() { context = null; engine.clearMemory(); },
  };
}

test('normalization agrees with valid GS1 aliases without inventing case/unit equivalence', () => {
  assert.equal(normalizeBarcode(` ${barcode} `), `0${barcode}`);
  assert.equal(normalizeBarcode('036000291452'), '00036000291452');
  assert.equal(normalizeBarcode('0036000291452'), '00036000291452');
  assert.equal(normalizeBarcode('5010511482314'), '5010511482314');
  assert.equal(normalizeBarcode('  ABC-001 '), 'ABC-001');
  assert.equal(normalizeBarcode('00000000'), '00000000');
  assert.notEqual(normalizeBarcode(product.caseBarcode), key);
});

test('first online result is returned before persistence; repeated and restarted reads use identity only', async () => {
  const f = fixture(); let spinner = 0;
  assert.deepEqual(await f.engine.lookup(barcode, { onRemoteStart: () => spinner++ }), product);
  assert.equal(f.read(), undefined);
  assert.equal(f.calls, 1); assert.equal(spinner, 1);
  assert.deepEqual(await f.engine.lookup(barcode, { onRemoteStart: () => spinner++ }), productIdentity(product));
  assert.equal(spinner, 1); assert.equal(f.gets, 1);
  await f.flush(); assert.ok(f.read());
  f.restart(); f.offline();
  assert.equal((await f.engine.lookup(barcode)).title, 'Tea');
  assert.equal(f.calls, 1);
  assert.equal(f.events.at(-1).stage, 'local');
});

test('25 overlapping slow lookups share one remote request; subsequent intentional scans still work', async () => {
  const pending = deferred(); const f = fixture({ remote: () => pending.promise });
  const results = Array.from({ length: 25 }, () => f.engine.lookup(barcode));
  await nextTurn(); assert.equal(f.calls, 1);
  pending.resolve(product); assert.equal((await Promise.all(results)).length, 25);
  assert.equal((await f.engine.lookup(barcode)).id, 'p1'); assert.equal(f.calls, 1);
});

test('failed and unknown barcodes do not become persistent negative hits', async () => {
  let behavior = 'offline';
  const f = fixture({ remote: () => { if (behavior === 'offline') throw new Error('offline'); return behavior === 'missing' ? null : product; } });
  await assert.rejects(f.engine.lookup(barcode), /offline/);
  behavior = 'missing'; assert.equal(await f.engine.lookup(barcode), null);
  behavior = 'found'; assert.equal((await f.engine.lookup(barcode)).id, 'p1');
  assert.equal(f.calls, 3);
});

test('stale identity returns before background refresh and failures do not block later retries', async () => {
  let title = 'New Tea'; const f = fixture({ remote: () => ({ ...product, title }), config: { identityFreshMs: 100, refreshRetryMs: 50 } });
  f.seed(); f.time(1_000_101);
  assert.equal((await f.engine.lookup(barcode)).title, 'Tea'); assert.equal(f.calls, 0);
  await f.flush(); assert.equal(f.calls, 1);
  assert.equal((await f.engine.lookup(barcode)).title, 'New Tea');
  f.offline(); f.time(1_000_500); title = 'Newest';
  assert.equal((await f.engine.lookup(barcode)).title, 'New Tea'); await f.flush(); assert.equal(f.calls, 1);
});

test('live price consumers revalidate online and receive no stale monetary fields offline', async () => {
  const f = fixture({ remote: () => ({ ...product, rrp: 4.99 }) }); f.seed();
  assert.equal((await f.engine.lookup(barcode, { requireLive: true })).rrp, 4.99);
  assert.equal(f.calls, 1); await f.flush();
  f.offline();
  const cached = await f.engine.lookup(barcode, { requireLive: true });
  assert.equal(cached.rrp, undefined); assert.equal(cached.lowestPrice, undefined); assert.equal(cached.availableInShops, undefined);
  assert.equal(f.calls, 1);
});

test('unit and outer case scans retain their own sizes even when they resolve to one product id', async () => {
  const f = fixture({ remote: code => ({ ...product, caseSize: code === key ? '1' : '12' }) });
  assert.equal((await f.engine.lookup(barcode)).caseSize, '1');
  assert.equal((await f.engine.lookup(product.caseBarcode)).caseSize, '12');
  await f.flush(); f.restart(); f.offline();
  assert.equal((await f.engine.lookup(barcode)).caseSize, '1');
  assert.equal((await f.engine.lookup(product.caseBarcode)).caseSize, '12');
  assert.equal(f.calls, 2);
});

test('refresh failures back off without losing identity, and authoritative not-found removes stale identity', async () => {
  let outcome = 'failure';
  const f = fixture({ config: { identityFreshMs: 10, refreshRetryMs: 50 }, remote: () => {
    if (outcome === 'failure') throw new Error('network unavailable');
    return null;
  } });
  f.seed(); f.time(1_000_020);
  assert.equal((await f.engine.lookup(barcode)).id, 'p1'); await f.flush(); assert.equal(f.calls, 1);
  f.time(1_000_030); assert.equal((await f.engine.lookup(barcode)).id, 'p1'); await f.flush(); assert.equal(f.calls, 1);
  outcome = 'missing'; f.time(1_000_100);
  assert.equal((await f.engine.lookup(barcode)).id, 'p1'); await f.flush(); assert.equal(f.calls, 2); assert.equal(f.read(), undefined);
  assert.equal(await f.engine.lookup(barcode), null);
});

test('logout, account/shop switch and expiration reject old in-flight results and pending saves', async () => {
  const delayed = deferred(); const f = fixture({ remote: () => delayed.promise });
  const pending = f.engine.lookup(barcode); await nextTurn(); f.switch('EMPLOYEE.1.shop2');
  delayed.resolve(product); await assert.rejects(pending, /changed/); await f.flush(); assert.equal(f.records.size, 0);
  await f.engine.lookup(barcode); f.logout(); await f.flush(); assert.equal(f.records.size, 0);
  await assert.rejects(f.engine.lookup(barcode), /sign in/);
  const expired = fixture(); expired.seed(); expired.expire();
  await assert.rejects(expired.engine.lookup(barcode), /sign in/);
});

test('a late local read cannot replace a newer remote response', async () => {
  const delayed = deferred(); let reads = 0;
  const f = fixture({ store: { get: async () => ++reads === 1 ? delayed.promise : null }, remote: () => ({ ...product, title: 'New Tea' }) });
  const record = f.seed(); const oldLookup = f.engine.lookup(barcode);
  f.time(1_000_100); assert.equal((await f.engine.lookup(barcode)).title, 'New Tea');
  delayed.resolve(record); assert.equal((await oldLookup).title, 'New Tea');
  assert.equal((await f.engine.lookup(barcode)).title, 'New Tea');
});

test('unavailable/corrupt/schema-incompatible local records safely fall back to remote', async () => {
  for (const overrides of [{ payload: '{broken' }, { schemaVersion: 999 }, { syncedAt: 9e12 }, { productId: 'wrong' }]) {
    const f = fixture(); f.seed(overrides); assert.equal((await f.engine.lookup(barcode)).id, 'p1'); assert.equal(f.calls, 1); await f.flush();
  }
  const f = fixture({ store: { get: async () => { throw new Error('database unavailable'); }, put: async () => { throw new Error('full'); } } });
  assert.equal((await f.engine.lookup(barcode)).id, 'p1'); await f.flush();
  assert.equal((await f.engine.lookup(barcode)).id, 'p1'); assert.equal(f.calls, 1);
});

test('LRU and record bounds keep long sessions small; usage writes coalesce without losing repeats', async () => {
  const f = fixture({ config: { memoryEntries: 2 }, remote: code => ({ ...product, barcode: code }) });
  await f.engine.lookup(barcode); await f.flush();
  for (let n = 0; n < 10; n++) await f.engine.lookup(barcode);
  await f.flush(); assert.equal(f.read().scanCount, 11);
  await f.engine.lookup('ABC2'); await f.engine.lookup('ABC3'); await f.flush();
  const gets = f.gets; await f.engine.lookup(barcode); assert.equal(f.gets, gets + 1); assert.equal(f.calls, 3);
  const huge = fixture({ remote: () => ({ ...product, title: 'x'.repeat(17000) }) });
  await huge.engine.lookup(barcode); await huge.flush(); assert.equal(huge.records.size, 0);
});

test('identity projection excludes arbitrary sensitive fields and binary/signed images', () => {
  const identity = productIdentity({ ...product, token: 'secret', inHandStock: 88 });
  for (const field of ['token', 'rrp', 'lowestPrice', 'shops', 'inHandStock']) assert.equal(identity[field], undefined);
  for (const img of ['data:image/png;base64,AAA', 'file:///tmp/x', 'https://x.invalid/x?token=secret', 'https://user:secret@x.invalid/x']) {
    assert.equal(productIdentity({ ...product, img }).img, undefined);
  }
});

test('session cache context separates roles/shops and rejects expired or mismatched JWT claims', () => {
  const user = { id: 1, userType: 'CUSTOMER' };
  const token = claims => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
  setProductCacheSession(user, token({ ...user, exp: Math.ceil(Date.now() / 1000) + 1000 }));
  const first = getProductCacheContext({ id: 'shop1', generation: 1 }); assert.ok(first);
  assert.notEqual(first.scope, getProductCacheContext({ id: 'shop2', generation: 2 }).scope);
  setProductCacheSession(user, token({ ...user, userType: 'EMPLOYEE', exp: 9e9 })); assert.equal(getProductCacheContext({ id: 'shop1', generation: 3 }), null);
  setProductCacheSession(user, token({ ...user, exp: 1 })); assert.equal(getProductCacheContext({ id: null, generation: 0 }), null);
  setProductCacheSession(null, null);
});

test('searched identities survive offline without stale pricing or seeding unverified barcode aliases', async () => {
  const f = fixture(); let online = true, calls = 0; const jobs = [];
  const context = { scope: 'CUSTOMER.1.shop1', generation: 1, expiresAt: Date.now() + 100000 };
  const input = { term: 'tea', store: f.store, context: () => context, online: () => online,
    remote: async () => { calls++; return [product]; }, schedule: job => jobs.push(job) };
  assert.equal((await searchWithIdentityCache(input))[0].rrp, 2.99);
  jobs.splice(0).forEach(job => job()); await nextTurn(); online = false;
  assert.equal((await searchWithIdentityCache(input))[0].rrp, undefined); assert.equal(calls, 1);
  assert.equal(f.read(), undefined); // A search match cannot bypass barcode collision checks.
  online = true;
  await assert.rejects(searchWithIdentityCache({ ...input, remote: async () => { throw { response: { status: 403 } }; } }));
});
