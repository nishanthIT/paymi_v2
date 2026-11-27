// Run: node --import ./scripts/register-ts-hook.mjs scripts/benchmark-product-cache.mjs
// Synthetic host benchmark: real SQLite, deterministic simulated remote latency.
// No production services, camera frames, mobile bridge or device storage are used.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { cpus, platform, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay, setImmediate as nextTurn } from 'node:timers/promises';
import { QueryClient, dehydrate, hydrate } from '@tanstack/react-query';
import { SqliteProductCacheStore, cachedRecordSize } from '../src/features/products/cache-store.ts';
import { ProductLookupEngine } from '../src/features/products/lookup-engine.ts';
import { PRODUCT_CACHE_CONFIG, productIdentity } from '../src/features/products/cache-policy.ts';
import { normalizeBarcode } from '../src/features/products/barcode.ts';

const REMOTE_MS = 40;
const SCOPE = 'CUSTOMER.synthetic-account.synthetic-shop';
const NOW = Date.now();
const context = () => ({ scope: SCOPE, generation: 1, expiresAt: NOW + 365 * 86400000 });
const directory = await mkdtemp(join(tmpdir(), 'paymi-product-benchmark-'));
const filename = join(directory, 'products.db');
const output = new URL('../docs/performance/product-cache-benchmark.json', import.meta.url);
const measurements = [];
const stageSamples = new Map();
const clients = [];
let db;
let store;
let engine;
let connected = true;
let remoteCalls = 0;
const scheduled = [];
const active = new Set();

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}
function summary(values) {
  return {
    samples: values.length,
    p50Ms: Number(percentile(values, 0.5).toFixed(4)),
    p95Ms: Number(percentile(values, 0.95).toFixed(4)),
  };
}
function barcode(index) {
  const body = String(500000000000 + index);
  let sum = 0;
  for (let at = body.length - 1, weight = 3; at >= 0; at--, weight = 4 - weight) sum += Number(body[at]) * weight;
  return body + String((10 - sum % 10) % 10);
}
function product(code) {
  return {
    id: `product-${code}`, title: `Example retailer tea £2.49 — ${code}`,
    barcode: code, caseBarcode: null, retailSize: '500 ml', caseSize: '12 x 500 ml',
    packetSize: '12', category: 'Grocery', img: { url: `https://example.invalid/products/${code}.jpg` },
    rrp: 2.49,
  };
}
function record(code, syncedAt = NOW) {
  const identity = productIdentity(product(code));
  return {
    scope: SCOPE, barcode: normalizeBarcode(code), productId: identity.id,
    payload: JSON.stringify(identity), lastAccessedAt: NOW, scanCount: 1,
    syncedAt, schemaVersion: 1, dataVersion: null, sizeBytes: 0,
  };
}
function adapter(database) {
  return {
    execAsync: async (sql) => { database.exec(sql); },
    runAsync: async (sql, ...args) => database.prepare(sql).run(...args),
    getFirstAsync: async (sql, ...args) => database.prepare(sql).get(...args) ?? null,
    getAllAsync: async (sql, ...args) => database.prepare(sql).all(...args),
  };
}
function tracked(promise) {
  active.add(promise);
  promise.then(() => active.delete(promise), () => active.delete(promise));
  return promise;
}
function newEngine() {
  const trackedStore = Object.fromEntries(['get', 'put', 'touch', 'remove', 'clearScope', 'maintain'].map((method) => [
    method, (...args) => tracked(store[method](...args)),
  ]));
  return new ProductLookupEngine({
    store: trackedStore, context, online: () => connected,
    remote: async (code) => tracked((async () => {
      remoteCalls++;
      await delay(REMOTE_MS);
      return product(code);
    })()),
    schedule: (job) => scheduled.push(job),
    measure: ({ stage, durationMs, hit }) => {
      const key = `${stage}:${hit ? 'hit' : 'miss'}`;
      const values = stageSamples.get(key) ?? [];
      values.push(durationMs); stageSamples.set(key, values);
    },
  });
}
async function flushBackground() {
  do {
    while (scheduled.length) scheduled.shift()();
    await Promise.all([...active]);
    await nextTurn();
  } while (scheduled.length || active.size);
  await store.drain();
}
function queryClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  clients.push(client);
  return client;
}
function oldLookup(client, code) {
  return client.fetchQuery({
    queryKey: ['products', 'barcode', code], staleTime: 10 * 60 * 1000,
    queryFn: async () => { remoteCalls++; await delay(REMOTE_MS); return product(code); },
  });
}
async function benchmark(name, samples, operation, { before, after, notes } = {}) {
  const values = [];
  const remoteBefore = remoteCalls;
  for (let i = 0; i < samples; i++) {
    await before?.(i);
    const start = performance.now();
    const result = await operation(i);
    values.push(performance.now() - start);
    assert.ok(result, `${name}: missing product`);
    await after?.(i);
  }
  const result = { name, ...summary(values), remoteCalls: remoteCalls - remoteBefore, notes };
  measurements.push(result);
  console.log(JSON.stringify(result));
}

try {
  db = new DatabaseSync(filename);
  store = new SqliteProductCacheStore(adapter(db));
  await store.initialize();
  const sampleRecords = Array.from({ length: 2000 }, (_, i) => record(barcode(i)));
  for (const saved of sampleRecords) await store.put(saved);
  await store.maintain();
  engine = newEngine();

  const baseline = queryClient();
  await benchmark('before: uncached remote lookup', 30, (i) => oldLookup(baseline, barcode(10000 + i)), {
    notes: 'Old fetchQuery path, unique codes, deterministic 40 ms simulated remote.',
  });
  const warmCode = barcode(1);
  baseline.setQueryData(['products', 'barcode', warmCode], product(warmCode));
  await benchmark('before: fresh React Query memory hit', 1000, () => oldLookup(baseline, warmCode), {
    notes: 'Existing implementation was already fast while its ten-minute query entry remained fresh.',
  });
  await benchmark('before: stale React Query entry', 30, () => oldLookup(baseline, warmCode), {
    before: () => baseline.setQueryData(['products', 'barcode', warmCode], product(warmCode), { updatedAt: NOW - 11 * 60000 }),
    notes: 'Expired ten-minute entry; fetchQuery awaits the simulated remote result.',
  });
  for (const stale of [false, true]) {
    const snapshotClient = queryClient();
    snapshotClient.setQueryData(['products', 'barcode', warmCode], product(warmCode), { updatedAt: stale ? NOW - 11 * 60000 : NOW });
    const persisted = JSON.stringify(dehydrate(snapshotClient));
    let restarted;
    await benchmark(`before: restart with ${stale ? 'stale' : 'fresh'} persisted query`, stale ? 30 : 100, () => oldLookup(restarted, warmCode), {
      before: () => { restarted = queryClient(); hydrate(restarted, JSON.parse(persisted)); },
      notes: 'Measured lookup after JSON hydration; AsyncStorage bridge and whole-query-cache load are excluded.',
    });
  }

  await benchmark('after: uncached local miss then remote', 30, (i) => engine.lookup(barcode(20000 + i)), {
    after: flushBackground,
    notes: 'Includes indexed miss and deterministic 40 ms simulated remote; persistence runs after the timed result.',
  });
  await engine.lookup(warmCode); await flushBackground();
  await benchmark('after: memory identity hit', 1000, () => engine.lookup(warmCode), {
    after: flushBackground, notes: 'No foreground network; deferred usage writes drained between timed samples.',
  });
  await benchmark('after: indexed SQLite identity hit', 500, (i) => engine.lookup(barcode(i % 2000)), {
    before: () => engine.clearMemory(), after: flushBackground,
    notes: 'Real SQLite file with 2,000 seeded identities, warm connection and host OS file cache; native bridge excluded.',
  });
  await benchmark('after: restarted SQLite connection and first identity lookup', 100, async () => {
    db = new DatabaseSync(filename);
    store = new SqliteProductCacheStore(adapter(db));
    engine = newEngine();
    return engine.lookup(warmCode);
  }, {
    before: async () => { await flushBackground(); db.close(); }, after: flushBackground,
    notes: 'Includes connection opening and schema initialization; host process and OS file cache remain warm, not a device cold launch.',
  });
  connected = false;
  await benchmark('after: offline indexed identity hit', 100, () => engine.lookup(warmCode), {
    before: () => engine.clearMemory(), after: flushBackground,
    notes: 'Connectivity injected as offline; no remote calls and no price fields returned.',
  });
  assert.equal((await engine.lookup(warmCode)).rrp, undefined);
  connected = true;
  for (let i = 0; i < 30; i++) await store.put(record(barcode(30000 + i), NOW - 2 * 86400000));
  await benchmark('after: stale identity returned before background refresh', 30, (i) => engine.lookup(barcode(30000 + i)), {
    before: () => engine.clearMemory(), after: flushBackground,
    notes: 'Thirty background simulated remote calls complete outside foreground timings; cached prices are omitted.',
  });
  await benchmark('after: 25 concurrent requests for one uncached barcode', 20, (i) =>
    Promise.all(Array.from({ length: 25 }, () => engine.lookup(barcode(40000 + i)))), {
    after: flushBackground,
    notes: 'Time until all 25 callers receive a result; exactly one simulated remote call per sample expected.',
  });
  assert.equal(measurements.at(-1).remoteCalls, 20);
  await flushBackground();
  await store.maintain();
  const stats = await store.stats();
  const bytes = sampleRecords.map(cachedRecordSize);
  const databaseBytes = (await stat(filename)).size;
  const sqliteVersion = db.prepare('SELECT sqlite_version() AS version').get().version;
  const queryPlan = db.prepare('EXPLAIN QUERY PLAN SELECT payload FROM product_cache WHERE scope = ? AND barcode = ?')
    .all(SCOPE, normalizeBarcode(warmCode)).map((row) => row.detail);
  assert.ok(queryPlan.every((line) => !line.includes('SCAN product_cache')));
  const report = {
    generatedAt: new Date().toISOString(),
    classification: 'Synthetic Linux-host benchmark; not representative iOS/Android performance evidence',
    environment: {
      platform: platform(), architecture: process.arch, kernel: release(), node: process.version,
      cpu: cpus()[0]?.model, logicalCpus: cpus().length, totalMemoryBytes: totalmem(), sqliteVersion,
      device: 'Execution host; no mobile device attached',
    },
    methodology: {
      remoteDelayMs: REMOTE_MS, statistic: 'Nearest-rank P50 and P95 of sequential wall-clock measurements',
      backgroundWork: 'Engine jobs scheduled into a test queue and completely drained between timed samples',
      storage: 'Real file-backed SQLite through the same asynchronous adapter contract as integration tests',
      exclusions: ['Camera recognition', 'Native bridge', 'UI rendering', 'Images', 'Real network/backend latency', 'Device process cold start'],
      baseline: 'Equivalent former ten-minute React Query fetchQuery path; existing fresh memory and hydrated hits are included honestly',
    },
    measurements,
    engineStages: Object.fromEntries([...stageSamples].map(([stage, values]) => [stage, summary(values)])),
    storage: {
      syntheticSeedRecords: sampleRecords.length, recordBytes: {
        min: Math.min(...bytes), p50: percentile(bytes, 0.5), p95: percentile(bytes, 0.95), max: Math.max(...bytes),
      },
      finalCacheRecords: stats.records, logicalBytes: stats.sizeBytes, databaseBytesAfterCheckpoint: databaseBytes,
      configuredBudget: PRODUCT_CACHE_CONFIG,
      projectedRecordsAtTargetForThisSample: Math.floor(PRODUCT_CACHE_CONFIG.targetBytes / percentile(bytes, 0.5)),
      effectiveMaximumRecords: PRODUCT_CACHE_CONFIG.maxRecords,
      queryPlan,
    },
    conclusion: 'This host simulation verifies that cached identity lookup avoids the simulated network wait, preserves fast fresh-cache behavior, persists across SQLite reopen, and deduplicates remote requests. It does not establish mobile latency targets or camera improvements.',
  };
  await mkdir(new URL('../docs/performance/', import.meta.url), { recursive: true });
  await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  console.log(`Saved ${output.pathname}`);
} finally {
  for (const client of clients) client.clear();
  if (store) await flushBackground();
  db?.close();
  await rm(directory, { recursive: true, force: true });
}
