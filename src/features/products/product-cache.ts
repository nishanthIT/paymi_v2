import NetInfo from '@react-native-community/netinfo';
import { requestProduct } from './product-request';
import { boundedLocal } from './local-deadline';
import { ambiguousBarcode, catalogBarcodes, catalogIdentity, type CatalogProduct } from './catalog-model';
import { normalizeBarcode } from './barcode';
import type { Product } from '../lists/types';
import type { LookupStage, LookupOptions } from './lookup-engine';
import { CatalogLookup } from './catalog-lookup';
import { openCatalog } from './catalog-persistence';
import { catalogContext, catalogDiagnostics, localCatalogSearch, recordProductUse } from './catalog-runtime';
import { productCacheStore } from './persistent-store';
import { productIdentity } from './cache-policy';

let online = true;
// Internet reachability probes do not test our API. A LAN backend can be
// reachable over Wi-Fi even when the public internet probe fails.
NetInfo.addEventListener(state => { online = state.isConnected !== false; });
const recentSearches = new Map<string, CatalogProduct[]>();
const pendingSearches = new Map<string, Promise<Product[]>>();
const samples = new Map<LookupStage, number[]>();
let diagnosticScope: string | null = null;
const counters = { localHits: 0, localMisses: 0, remoteRequests: 0, storageOpenFailed: 0, storageReadFailed: 0, storageWriteFailed: 0 };
function diagnosticContext() {
  const context = catalogContext();
  const scope = context && context.expiresAt > Date.now() ? context.scope : null;
  if (scope !== diagnosticScope) {
    diagnosticScope = scope; samples.clear();
    for (const key of Object.keys(counters) as (keyof typeof counters)[]) counters[key] = 0;
  }
  return context;
}
function storageFailed(stage: 'open' | 'read' | 'write', captured?: NonNullable<ReturnType<typeof catalogContext>>) {
  const context = diagnosticContext();
  if (!context || captured && (context.scope !== captured.scope || context.generation !== captured.generation)) return;
  if (stage === 'open') counters.storageOpenFailed++;
  else if (stage === 'read') counters.storageReadFailed++;
  else counters.storageWriteFailed++;
}
const engine = new CatalogLookup({
  store: openCatalog, context: catalogContext, online: () => online, used: recordProductUse,
  onStorageError: storageFailed,
  legacy: async (scope, barcode) => {
    const record = await productCacheStore.get(scope, barcode);
    if (!record || record.schemaVersion !== 1) return null;
    const product = productIdentity(JSON.parse(record.payload));
    return product.id === record.productId ? product : null;
  },
  remote: async barcode => {
    diagnosticContext(); counters.remoteRequests++;
    const deadline = Date.now() + 30_000;
    try {
      const response = await requestProduct<{ data?: CatalogProduct; catalogProduct?: CatalogProduct } & CatalogProduct>(
        `/products/barcode/${encodeURIComponent(barcode)}`, { projection: 'identity' });
      const scanned = response.data || response;
      if (!scanned?.id) throw new Error('The server could not verify this barcode. Please try again.');
      // Identity fields need no second request for canonical supplier pricing.
      const identity = catalogIdentity(response.catalogProduct || scanned);
      return { scanned: identity, canonical: identity };
    } catch (error: any) {
      if (error?.response?.status === 404) {
        const body = error.response.data;
        // A missing route/proxy error is not evidence that a product is absent.
        // Retain compatibility with the previous backend's exact JSON error.
        if (body?.code === 'PRODUCT_NOT_FOUND' || (!body?.code && /^Product not found\.?$/.test(body?.error ?? ''))) {
          // Confirm an apparent miss against the existing search endpoint.
          // Older barcode endpoints may miss a unit/case alias that search
          // returns. Only exact aliases may recover a result; never pick a
          // similar title or the first fuzzy match. Failed confirmation is an
          // error, not permission to create a duplicate product.
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new Error('Product lookup timed out. Please try again.');
          counters.remoteRequests++;
          const response = await requestProduct<{ data: CatalogProduct[] }>('/products/search',
            { q: barcode, limit: 20, projection: 'identity' }, remaining);
          if (!Array.isArray(response?.data)) throw new Error('The server could not verify this barcode. Please try again.');
          const matches = [...new Map(response.data.filter(product => catalogBarcodes(product).includes(normalizeBarcode(barcode)))
            .map(product => [product.id, product])).values()];
          if (matches.length > 1) throw ambiguousBarcode();
          if (!matches.length) return null;
          const identity = catalogIdentity(matches[0]);
          return { scanned: identity, canonical: identity };
        }
        throw new Error('Product lookup is unavailable on the server. Please try again shortly.');
      }
      throw error;
    }
  },
  measure: ({ stage, durationMs, hit }) => {
    diagnosticContext();
    if (stage === 'local') { if (hit) counters.localHits++; else counters.localMisses++; }
    const values = samples.get(stage) ?? [];
    if (values.length >= 128) values.shift();
    values.push(durationMs); samples.set(stage, values);
  },
});

// Compatibility for existing callers; no stale JS identity LRU is retained.
export function resetProductCacheMemory() { engine.clearMemory(); recentSearches.clear(); }
export function isProductNetworkAvailable() { return online; }
export async function lookupCachedProduct(barcode: string, options?: LookupOptions) {
  let server = false;
  try {
    const product = await engine.lookup(barcode, { ...options, onRemoteStart: () => { server = true; options?.onRemoteStart?.(); } });
    if (typeof __DEV__ !== 'undefined' && __DEV__) console.info('Paymi barcode lookup', {
      barcode: barcode.trim(), source: server ? 'server' : 'local', result: product ? 'found' : 'confirmed-missing',
    });
    return product;
  } catch (error: any) {
    if (typeof __DEV__ !== 'undefined' && __DEV__) console.info('Paymi barcode lookup', {
      barcode: barcode.trim(), source: server ? 'server' : 'local', result: 'error', status: error?.response?.status ?? error?.code ?? null,
    });
    throw error;
  }
}
export async function searchCachedProducts(term: string, remote: () => Promise<Product[]>) {
  const context = catalogContext();
  if (!context || context.expiresAt <= Date.now()) throw new Error('Please sign in to search products');
  const valid = () => {
    const value = catalogContext();
    if (value?.scope !== context.scope || value.generation !== context.generation || value.expiresAt <= Date.now()) throw new Error('Account or shop changed');
  };
  const local = await boundedLocal(localCatalogSearch(term).catch(error => {
    if (error?.message === 'Account or shop changed') throw error;
    return [];
  }), 350, []);
  valid();
  if (local.length) return local;
  const key = JSON.stringify([context.scope, context.generation, term.trim().toLowerCase()]);
  const recent = recentSearches.get(key);
  if (recent) return recent;
  if (!online) return [];
  const pending = pendingSearches.get(key);
  if (pending) return pending;
  const work = (async () => {
    const started = Date.now();
    const products = await remote();
    valid();
    const identities = products.map(catalogIdentity);
    for (const product of identities) engine.rememberRemote(context, product);
    if (identities.length) {
      recentSearches.set(key, identities);
      while (recentSearches.size > 20) recentSearches.delete(recentSearches.keys().next().value!);
    }
    void openCatalog().then(async store => {
      for (const product of identities) {
        valid();
        await store.saveRemote(context.scope, product, started);
      }
    }).catch(() => { storageFailed('write', context); });
    return identities;
  })().finally(() => pendingSearches.delete(key));
  pendingSearches.set(key, work);
  return work;
}
/** Bounded diagnostics; no product IDs, barcodes or account data. */
export async function productCacheDiagnostics() {
  const context = diagnosticContext();
  const latency = Object.fromEntries([...samples].map(([stage, values]) => {
    const sorted = [...values].sort((a, b) => a - b);
    return [stage, { count: sorted.length, p50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1], p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1] }];
  }));
  const lookup = { ...counters };
  const catalog = await catalogDiagnostics();
  const current = catalogContext();
  if (!context || current?.scope !== context.scope || current.generation !== context.generation || current.expiresAt <= Date.now()) {
    return { status: 'inactive', lookup: null, latency: {}, catalog: null };
  }
  return { status: 'active', lookup, latency, catalog };
}
// Read-only, explicit debugger action. Never registered in a release build.
if (typeof __DEV__ !== 'undefined' && __DEV__) {
  (globalThis as typeof globalThis & { __PAYMI_PRODUCT_CACHE_DIAGNOSTICS__?: typeof productCacheDiagnostics })
    .__PAYMI_PRODUCT_CACHE_DIAGNOSTICS__ = productCacheDiagnostics;
}
