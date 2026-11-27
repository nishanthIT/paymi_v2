import type { Product } from '../lists/types';
import type { CacheRecord, ProductCacheStore } from './cache-store';
import { normalizeBarcode } from './barcode';
import { PRODUCT_CACHE_CONFIG, PRODUCT_CACHE_SCHEMA, productIdentity, utf8Bytes } from './cache-policy';

export interface LookupContext { scope: string; generation: number; expiresAt: number }
export interface LookupOptions { requireLive?: boolean; onRemoteStart?: () => void }
export type LookupStage = 'memory' | 'local' | 'remote' | 'refresh';
export interface LookupTiming { stage: LookupStage; durationMs: number; hit: boolean }
interface Entry { product: Product; syncedAt: number }
interface Dependencies {
  store: ProductCacheStore;
  context: () => LookupContext | null;
  remote: (barcode: string) => Promise<Product | null>;
  online: () => boolean;
  now?: () => number;
  clock?: () => number;
  schedule?: (job: () => void) => void;
  measure?: (timing: LookupTiming) => void;
  config?: Partial<{ [K in keyof typeof PRODUCT_CACHE_CONFIG]: number }>;
}

/** Lookup-only data. Business records and mutation queues never enter this cache. */
export class ProductLookupEngine {
  private memory = new Map<string, Entry>();
  private pending = new Map<string, Promise<Product | null>>();
  private retryAfter = new Map<string, number>();
  private jobs = new Map<string, () => Promise<void>>();
  private touches = new Map<string, { at: number; count: number }>();
  private draining = false;
  private now: () => number;
  private clock: () => number;
  private schedule: (job: () => void) => void;
  private config: { [K in keyof typeof PRODUCT_CACHE_CONFIG]: number };

  constructor(private deps: Dependencies) {
    this.now = deps.now ?? Date.now;
    this.clock = deps.clock ?? (() => performance.now());
    this.schedule = deps.schedule ?? (job => { setTimeout(job, 0); });
    this.config = { ...PRODUCT_CACHE_CONFIG, ...deps.config };
  }

  /** Synchronous revocation: queued jobs and old requests cannot repopulate memory. */
  clearMemory() { this.memory.clear(); this.retryAfter.clear(); this.jobs.clear(); this.touches.clear(); }

  private context(): LookupContext {
    const context = this.deps.context();
    if (!context || context.expiresAt <= this.now()) throw new Error('Please sign in to look up products');
    return context;
  }
  private valid(context: LookupContext) {
    const current = this.deps.context();
    return current?.scope === context.scope && current.generation === context.generation && current.expiresAt > this.now();
  }
  private assertValid(context: LookupContext) {
    if (!this.valid(context)) throw new Error('Account or shop changed');
  }
  private key(context: LookupContext, barcode: string) { return JSON.stringify([context.scope, barcode]); }
  private remember(key: string, entry: Entry) {
    const previous = this.memory.get(key);
    if (previous && previous.syncedAt > entry.syncedAt) entry = previous;
    this.memory.delete(key);
    this.memory.set(key, entry);
    while (this.memory.size > this.config.memoryEntries) this.memory.delete(this.memory.keys().next().value!);
  }
  private measured(stage: LookupStage, start: number, hit: boolean) {
    this.deps.measure?.({ stage, durationMs: this.clock() - start, hit });
  }
  /** Coalesce usage writes; bound pending work as well as resident products. */
  private enqueue(key: string, job: () => Promise<void>) {
    this.jobs.set(key, job);
    while (this.jobs.size > this.config.memoryEntries * 2) this.jobs.delete(this.jobs.keys().next().value!);
    if (this.draining) return;
    this.draining = true;
    this.schedule(() => { void this.drain(); });
  }
  private async drain() {
    try {
      for (const [key, job] of this.jobs) {
        this.jobs.delete(key);
        try { await job(); } catch { /* A disposable-cache failure never fails the scan. */ }
      }
    } finally { this.draining = false; }
  }
  private save(context: LookupContext, barcode: string, product: Product, syncedAt: number) {
    let identity: Product;
    try { identity = productIdentity(product); } catch { return; }
    const payload = JSON.stringify(identity);
    const sizeBytes = utf8Bytes(payload) + utf8Bytes(context.scope) + utf8Bytes(barcode) + 256;
    if (sizeBytes > this.config.maxRecordBytes) return;
    const key = this.key(context, barcode);
    this.remember(key, { product: identity, syncedAt });
    const record: CacheRecord = {
      scope: context.scope, barcode, productId: identity.id, payload, sizeBytes,
      lastAccessedAt: this.now(), scanCount: 1, syncedAt, schemaVersion: PRODUCT_CACHE_SCHEMA, dataVersion: null,
    };
    this.enqueue(`save:${key}`, async () => { if (this.valid(context)) await this.deps.store.put(record); });
  }
  private touch(context: LookupContext, barcode: string) {
    const at = this.now();
    const key = this.key(context, barcode);
    this.touches.set(key, { at, count: (this.touches.get(key)?.count ?? 0) + 1 });
    while (this.touches.size > this.config.memoryEntries * 2) this.touches.delete(this.touches.keys().next().value!);
    this.enqueue(`touch:${key}`, async () => {
      const usage = this.touches.get(key);
      this.touches.delete(key);
      if (usage && this.valid(context)) await this.deps.store.touch(context.scope, barcode, usage.at, usage.count);
    });
  }

  private remote(context: LookupContext, barcode: string, refresh = false): Promise<Product | null> {
    const requestKey = `${context.generation}:${this.key(context, barcode)}`;
    const current = this.pending.get(requestKey);
    if (current) return current;
    const started = this.clock();
    // Record request start, not completion: a slow old response must not replace a newer save.
    const syncedAt = this.now();
    const request = Promise.resolve().then(() => {
      this.assertValid(context);
      return this.deps.remote(barcode);
    }).then(product => {
      this.assertValid(context);
      this.measured(refresh ? 'refresh' : 'remote', started, !!product);
      if (product) this.save(context, barcode, product, syncedAt);
      else {
        this.memory.delete(this.key(context, barcode));
        this.enqueue(`remove:${this.key(context, barcode)}`, async () => {
          if (this.valid(context)) await this.deps.store.remove(context.scope, barcode);
        });
      }
      return product;
    }).catch(error => {
      // A newly ambiguous/revoked entry cannot continue being served indefinitely.
      if (this.valid(context) && [403, 409].includes(error?.response?.status ?? error?.status)) {
        this.memory.delete(this.key(context, barcode));
        this.enqueue(`remove:${this.key(context, barcode)}`, async () => {
          if (this.valid(context)) await this.deps.store.remove(context.scope, barcode);
        });
      }
      throw error;
    }).finally(() => { this.pending.delete(requestKey); });
    this.pending.set(requestKey, request);
    return request;
  }
  private revalidate(context: LookupContext, barcode: string, entry: Entry) {
    const key = this.key(context, barcode);
    if (!this.deps.online() || this.now() - entry.syncedAt < this.config.identityFreshMs
      || (this.retryAfter.get(key) ?? 0) > this.now()) return;
    this.retryAfter.delete(key);
    this.retryAfter.set(key, this.now() + this.config.refreshRetryMs);
    while (this.retryAfter.size > this.config.memoryEntries) this.retryAfter.delete(this.retryAfter.keys().next().value!);
    this.schedule(() => {
      if (this.valid(context) && this.deps.online()) void this.remote(context, barcode, true).catch(() => {});
    });
  }

  async lookup(input: string, options: LookupOptions = {}): Promise<Product | null> {
    const context = this.context();
    const barcode = normalizeBarcode(input);
    if (!barcode) return null;
    const key = this.key(context, barcode);
    let started = this.clock();
    let entry = this.memory.get(key);
    if (entry) {
      this.remember(key, entry);
      this.measured('memory', started, true);
    } else {
      started = this.clock();
      let record: CacheRecord | null = null;
      try { record = await this.deps.store.get(context.scope, barcode); } catch { /* use remote */ }
      this.assertValid(context);
      if (record) {
        try {
          if (record.scope !== context.scope || record.barcode !== barcode || record.schemaVersion !== PRODUCT_CACHE_SCHEMA
            || !Number.isFinite(record.syncedAt) || record.syncedAt > this.now()) throw new Error('Obsolete cache record');
          const product = productIdentity(JSON.parse(record.payload));
          if (product.id !== record.productId || utf8Bytes(record.payload) > this.config.maxRecordBytes) throw new Error('Invalid cache record');
          const newer = this.memory.get(key);
          entry = newer && newer.syncedAt >= record.syncedAt ? newer : { product, syncedAt: record.syncedAt };
          this.remember(key, entry);
        } catch {
          this.enqueue(`remove:${key}`, async () => {
            if (this.valid(context)) await this.deps.store.remove(context.scope, barcode);
          });
        }
      }
      entry ??= this.memory.get(key);
      this.measured('local', started, !!entry);
    }
    if (entry) {
      this.touch(context, barcode);
      // Monetary consumers explicitly request current RRP. Offline, return identity only.
      if (!options.requireLive || !this.deps.online()) {
        this.revalidate(context, barcode, entry);
        return { ...entry.product };
      }
    }
    options.onRemoteStart?.();
    return this.remote(context, barcode);
  }
}
