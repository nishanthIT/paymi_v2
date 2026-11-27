import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { syncCatalog } from '../src/features/products/catalog-sync.ts';
const source = readFileSync(new URL('../src/features/products/catalog-runtime.ts', import.meta.url), 'utf8');
function fixture(networkState = { isConnected: true, isInternetReachable: true }) {
  const calls = []; let cursor = '0', failUsage = true, missingRoute = false, resets = 0;
  let context = { scope: 'u', generation: 1, expiresAt: 1e15 }, holdDownload = null, foreground;
  const appliedScopes = [];
  const store = { cursor: async () => cursor,
    apply: async (scope, expected, page) => { assert.equal(cursor, expected); appliedScopes.push(scope); calls.push('save-page'); cursor = page.nextCursor; },
    reset: async () => { cursor = '0'; resets++; }, usage: async () => [{ productId: 'p1', usedAt: 1 }],
    acknowledgeUsage: async () => calls.push('ack'), markUsed: async () => {}, stats: async () => ({ products: 1, tombstones: 0 }),
  };
  const api = {
    get: async (_url, { params }) => {
      calls.push(`download:${params.cursor}`);
      const waiting = holdDownload; holdDownload = null;
      if (waiting) await waiting;
      if (missingRoute) throw Object.assign(new Error('Not found'), { response: { data: { code: 'CATALOG_NOT_READY' } } });
      return { data: { changes: params.cursor === '0' ? [{ productId: 'p1', version: '1', deleted: false, product: { id: 'p1', title: 'Tea' } }] : [], nextCursor: '1', hasMore: false } };
    },
    post: async () => { calls.push('usage'); if (failUsage) throw new Error('Usage unavailable'); },
  };
  const modules = {
    'react-native': { AppState: { currentState: 'active', addEventListener: (_event, listener) => { foreground = listener; return { remove() {} }; } } },
    '@react-native-community/netinfo': { addEventListener: listener => { listener(networkState); return () => {}; } }, '@/services/api': { default: api, __esModule: true },
    '../supermarkets/scope': { getSupermarketScope: () => ({ id: 'shop1', generation: 1 }) },
    './cache-session': { getProductCacheContext: () => context },
    './catalog-persistence': { openCatalog: async () => store }, './catalog-sync': { syncCatalog },
    './catalog-pricing': { presentLocalProduct: product => product },
  };
  const module = { exports: {} };
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { module, exports: module.exports, require: name => { assert.ok(modules[name], name); return modules[name]; }, performance, setTimeout, clearTimeout, setInterval, clearInterval });
  return { runtime: module.exports, calls, appliedScopes, foreground: () => foreground('active'),
    switchScope: scope => { context = { ...context, scope, generation: context.generation + 1 }; },
    holdNextDownload: () => { let release; holdDownload = new Promise(resolve => { release = resolve; }); return release; },
    unavailable: value => { missingRoute = value; }, usageWorks: () => { failUsage = false; }, get cursor() { return cursor; }, get resets() { return resets; } };
}
test('full product download commits before usage upload and remains ready when telemetry fails', async () => {
  const f = fixture();
  await f.runtime.runCatalogSync(() => true);
  assert.deepEqual(f.calls, ['download:0', 'save-page', 'usage']);
  assert.equal(f.cursor, '1'); assert.equal(f.runtime.getCatalogDownload().phase, 'ready');
  assert.equal((await f.runtime.catalogDiagnostics()).lastError, null);
  f.usageWorks(); await f.runtime.runCatalogSync(() => true);
  assert.deepEqual(f.calls.slice(3), ['download:1', 'save-page', 'usage', 'ack']);
});
test('unavailable catalog endpoint is visible and retry prepares the offline catalog', async () => {
  const f = fixture(); f.unavailable(true);
  await f.runtime.runCatalogSync(() => true);
  assert.equal(f.runtime.getCatalogDownload().phase, 'error'); assert.equal(f.cursor, '0');
  f.unavailable(false); await f.runtime.runCatalogSync(() => true);
  assert.equal(f.runtime.getCatalogDownload().phase, 'ready'); assert.equal(f.cursor, '1');
});
test('background catalog sync can use the LAN when the internet probe fails', async () => {
  const f = fixture({ isConnected: true, isInternetReachable: false });
  const stop = f.runtime.startCatalogSync();
  try {
    f.foreground();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(f.calls.includes('download:0'));
    assert.equal(f.runtime.getCatalogDownload().phase, 'ready');
  } finally { stop(); }
});
test('changing shops starts its download immediately while an old request is still in flight', async () => {
  const f = fixture();
  const release = f.holdNextDownload();
  const old = f.runtime.runCatalogSync(() => true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, ['download:0']);
  f.switchScope('new-shop');
  await f.runtime.runCatalogSync(() => true);
  assert.equal(f.runtime.getCatalogDownload().phase, 'ready');
  assert.equal(f.runtime.getCatalogDownload().scope, 'new-shop');
  release(); await old;
  assert.deepEqual(f.appliedScopes, ['new-shop'], 'the old response cannot be applied after switching shops');
});
