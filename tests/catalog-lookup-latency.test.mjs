import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { CatalogLookup } from '../src/features/products/catalog-lookup.ts';

const product = (id = 'p1') => ({ id, title: `Product ${id}`, barcode: 'SAVED-CODE', img: 'https://example.invalid/product.jpg' });
const context = () => ({ scope: 'u1', generation: 1, expiresAt: 1e15 });
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
// This independent watchdog makes regressions report a failure instead of
// hanging the suite. The small injected budgets test the timeout path; these
// are not claimed as physical-device performance measurements.
async function settles(promise, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), 400);
    })]);
  } finally { clearTimeout(timer); }
}
const turn = () => new Promise(resolve => setImmediate(resolve));
function fixture(overrides = {}) {
  let remoteCalls = 0;
  const store = { byBarcode: async () => null, byId: async () => null, saveRemote: async (_scope, value) => value };
  const engine = new CatalogLookup({ store: async () => store, context, online: () => true,
    remote: async () => { remoteCalls++; return product(); }, used() {}, localTimeoutMs: 20, legacyTimeoutMs: 15, ...overrides });
  return { engine, store, get remoteCalls() { return remoteCalls; } };
}
test('a stuck catalog open cannot prevent the server fallback from completing', async () => {
  const open = deferred(), f = fixture({ store: () => open.promise });
  assert.equal((await settles(f.engine.lookup('SAVED-CODE'), 'lookup waited indefinitely for catalog open')).id, 'p1');
  assert.equal(f.remoteCalls, 1);
  open.resolve(f.store); await turn();
});
test('a stuck indexed local read cannot prevent the server fallback from completing', async () => {
  const read = deferred(), f = fixture(); f.store.byBarcode = () => read.promise;
  assert.equal((await settles(f.engine.lookup('SAVED-CODE'), 'lookup waited indefinitely for barcode read')).id, 'p1');
  assert.equal(f.remoteCalls, 1);
  read.resolve(null); await turn();
});
test('a stuck legacy cache migration cannot hold up a new barcode lookup', async () => {
  const legacy = deferred(), f = fixture({ legacy: () => legacy.promise });
  assert.equal((await settles(f.engine.lookup('SAVED-CODE'), 'lookup waited indefinitely for legacy storage')).id, 'p1');
  assert.equal(f.remoteCalls, 1);
  legacy.resolve(null); await turn();
});
test('a successful server lookup renders while its cache write is blocked, and repeat scans reuse it', async () => {
  const write = deferred(), f = fixture(); let writes = 0;
  f.store.saveRemote = () => { writes++; return write.promise; };
  const first = await settles(f.engine.lookup('SAVED-CODE'), 'server result waited for blocked catalog writer');
  assert.equal(first.id, 'p1');
  await turn(); assert.equal(writes, 1, 'the product is still scheduled for durable caching');
  const second = await settles(f.engine.lookup('SAVED-CODE'), 'repeat scan waited for pending cache write');
  assert.equal(second.id, 'p1'); assert.equal(f.remoteCalls, 1, 'repeat scan must use recent result until disk catches up');
  write.resolve(product()); await turn();
});
test('a failed cache write retains the successful lookup for subsequent scans', async () => {
  const f = fixture();
  f.store.saveRemote = async () => { throw new Error('disk temporarily unavailable'); };
  assert.equal((await settles(f.engine.lookup('SAVED-CODE'), 'lookup failed to settle after cache error')).id, 'p1');
  await turn();
  assert.equal((await f.engine.lookup('SAVED-CODE')).id, 'p1');
  assert.equal(f.remoteCalls, 1);
});
test('a late local read cannot replace the newer server result after its deadline', async () => {
  const local = deferred(), f = fixture(); let reads = 0;
  f.store.byBarcode = () => ++reads === 1 ? local.promise : Promise.resolve(null);
  assert.equal((await settles(f.engine.lookup('SAVED-CODE'), 'slow local read blocked remote result')).id, 'p1');
  local.resolve(product('obsolete')); await turn();
  assert.equal((await f.engine.lookup('SAVED-CODE')).id, 'p1');
  assert.equal(f.remoteCalls, 1);
});
test('a cached barcode resolves without touching a blocked writer or the server', async () => {
  const f = fixture(); let writes = 0, spinners = 0;
  f.store.byBarcode = async () => product();
  f.store.saveRemote = () => { writes++; return new Promise(() => {}); };
  const result = await settles(f.engine.lookup('SAVED-CODE', { onRemoteStart: () => spinners++ }), 'local hit waited for catalog writer');
  assert.equal(result.id, 'p1'); assert.equal(writes, 0); assert.equal(f.remoteCalls, 0); assert.equal(spinners, 0);
});

function requestFixture(get) {
  const source = readFileSync(new URL('../src/features/products/product-request.ts', import.meta.url), 'utf8');
  const module = { exports: {} };
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { module, exports: module.exports, require: name => {
      assert.equal(name, '@/services/api'); return { __esModule: true, default: { get } };
    }, setTimeout, clearTimeout, AbortController });
  return module.exports;
}
test('product request deadline covers a stuck interceptor and aborts the request', async () => {
  const hanging = deferred(); let signal, calls = 0;
  const { requestProduct } = requestFixture((_url, config) => { calls++; signal = config.signal; return hanging.promise; });
  const request = requestProduct('/products/barcode/SAVED-CODE', undefined, 20);
  await assert.rejects(settles(request, 'whole request deadline did not cover a stuck interceptor'), /timed out|timeout|taking too long|try again/i);
  assert.equal(calls, 1); assert.equal(signal.aborted, true);
  // An adapter/interceptor that ignores cancellation may resolve later. It must
  // not change the already-rejected foreground result or create a new request.
  hanging.resolve({ data: product('late') }); await turn();
  await assert.rejects(request); assert.equal(calls, 1);
});
test('successful product requests return data and clear the deadline without a later abort', async () => {
  let signal, params;
  const { requestProduct } = requestFixture(async (_url, config) => { signal = config.signal; params = config.params; return { data: product() }; });
  const result = await requestProduct('/products/barcode/SAVED-CODE', { includePrices: false }, 20);
  assert.equal(result.id, 'p1'); assert.equal(params.includePrices, false);
  assert.ok(Number.isSafeInteger(params._fresh), 'server fallback must bypass previously cached HTTP misses');
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(signal.aborted, false, 'successful request must release its timeout');
});
