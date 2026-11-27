import type { Product } from '../lists/types';
import { cachedRecordSize, MAX_CACHE_RECORD_BYTES, type ProductCacheStore } from './cache-store';
import { PRODUCT_CACHE_SCHEMA, productIdentity } from './cache-policy';
import type { LookupContext } from './lookup-engine';

/** Cache only searches the person actually makes. Never seed ambiguous barcode aliases from search rows. */
export async function searchWithIdentityCache(input: {
  term: string;
  store: ProductCacheStore;
  context: () => LookupContext | null;
  online: () => boolean;
  remote: () => Promise<Product[]>;
  schedule?: (job: () => void) => void;
}): Promise<Product[]> {
  const context = input.context();
  if (!context || context.expiresAt <= Date.now()) throw new Error('Please sign in to search products');
  const valid = () => {
    const current = input.context();
    return current?.scope === context.scope && current.generation === context.generation && current.expiresAt > Date.now();
  };
  const scope = `search:${context.scope}`;
  // Preserve search order/case semantics; a different query still goes to the backend.
  const barcode = input.term.trim();
  let cached: Product[] | null = null;
  try {
    const record = await input.store.get(scope, barcode);
    if (record && record.schemaVersion === PRODUCT_CACHE_SCHEMA) {
      const products = JSON.parse(record.payload);
      if (Array.isArray(products) && products.length <= 20) cached = products.map(productIdentity);
    }
  } catch { /* Cache unavailable: existing remote search still works. */ }
  if (!valid()) throw new Error('Account or shop changed');
  const schedule = input.schedule ?? (job => { setTimeout(job, 0); });
  if (cached && !input.online()) {
    schedule(() => { if (valid()) void input.store.touch(scope, barcode, Date.now()).catch(() => {}); });
    return cached;
  }
  const syncedAt = Date.now();
  try {
    // Search displays live supplier pricing. Preserve its online response and existing query TTL.
    const products = await input.remote();
    if (!valid()) throw new Error('Account or shop changed');
    schedule(() => {
      if (!valid()) return;
      try {
        const record = {
          scope, barcode, productId: `search:${barcode}`, payload: JSON.stringify(products.slice(0, 20).map(productIdentity)),
          lastAccessedAt: Date.now(), scanCount: 1, syncedAt, schemaVersion: PRODUCT_CACHE_SCHEMA,
          dataVersion: null, sizeBytes: 0,
        };
        if (cachedRecordSize(record) <= MAX_CACHE_RECORD_BYTES) void input.store.put(record).catch(() => {});
      } catch { /* Invalid/oversized search results never affect the live workflow. */ }
    });
    return products;
  } catch (error: any) {
    // Only connectivity errors may fall back. Permission/server errors remain visible.
    if (cached && valid() && !error?.response && !error?.silent && ['ERR_NETWORK', 'ECONNABORTED', 'ETIMEDOUT'].includes(error?.code)) return cached;
    throw error;
  }
}
