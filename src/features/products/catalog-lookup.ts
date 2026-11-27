import type { CatalogProduct, CatalogStore } from './catalog-model';
import type { LookupContext, LookupOptions, LookupTiming } from './lookup-engine';
import { normalizeBarcode } from './barcode';
import { presentLocalProduct } from './catalog-pricing';
import { catalogBarcodes, catalogIdentity } from './catalog-model';
import { boundedLocal } from './local-deadline';

/** A case scan is a presentation of a product, not its canonical stored prices. */
export interface CatalogRemoteResult { scanned: CatalogProduct; canonical: CatalogProduct | null }

/** The catalog is the lookup authority, so an obsolete LRU alias cannot survive a deletion or rename. */
export class CatalogLookup {
  private pending = new Map<string, Promise<CatalogProduct | null>>();
  private recent = new Map<string, CatalogProduct>();
  clearMemory() { this.recent.clear(); }
  private key(context: LookupContext, barcode: string) { return JSON.stringify([context.scope, context.generation, barcode]); }
  rememberRemote(context: LookupContext, product: CatalogProduct) {
    this.valid(context);
    const value = catalogIdentity(product);
    for (const barcode of catalogBarcodes(value)) this.recent.set(this.key(context, barcode), value);
    while (this.recent.size > 128) this.recent.delete(this.recent.keys().next().value!);
  }
  constructor(private deps: {
    store(): Promise<CatalogStore>; context(): LookupContext | null; online(): boolean;
    remote(barcode: string): Promise<CatalogProduct | CatalogRemoteResult | null>; used(id: string): void;
    legacy?(scope: string, barcode: string): Promise<CatalogProduct | null>;
    measure?(timing: LookupTiming): void;
    onStorageError?(stage: 'open' | 'read' | 'write', context: LookupContext): void;
    localTimeoutMs?: number; legacyTimeoutMs?: number;
  }) {}
  private valid(context: LookupContext) {
    const current = this.deps.context();
    if (!current || current.scope !== context.scope || current.generation !== context.generation || current.expiresAt <= Date.now()) throw new Error('Account or shop changed');
  }
  async lookup(input: string, options: LookupOptions = {}): Promise<CatalogProduct | null> {
    const context = this.deps.context();
    if (!context || context.expiresAt <= Date.now()) throw new Error('Please sign in to look up products');
    const barcode = normalizeBarcode(input);
    if (!barcode) return null;
    const started = performance.now();
    const budget = this.deps.localTimeoutMs ?? 250;
    const opening = this.deps.store().catch(() => { this.deps.onStorageError?.('open', context); return null; });
    const store = await boundedLocal(opening, budget, null);
    this.valid(context);
    let saved: CatalogProduct | null = null;
    try { saved = store ? await boundedLocal(store.byBarcode(context.scope, barcode), budget, null) : null; }
    catch (error: any) { if (error?.status === 409) throw error; this.deps.onStorageError?.('read', context); }
    this.valid(context);
    if (!saved) {
      const recent = this.recent.get(this.key(context, barcode));
      if (recent) {
        const known = store ? await boundedLocal(store.byId(context.scope, recent.id), budget, null) : null;
        this.valid(context);
        if (!known) saved = recent;
        else if (known.product && catalogBarcodes(known.product).includes(barcode)) saved = known.product;
        else this.recent.delete(this.key(context, barcode));
      }
    }
    // Migrate an old scanned identity on demand, without trusting it over any
    // versioned catalog row. This preserves offline scans during an upgrade.
    if (!saved && store && this.deps.legacy) {
      try {
        const legacy = await boundedLocal(this.deps.legacy(context.scope, barcode), this.deps.legacyTimeoutMs ?? 100, null);
        this.valid(context);
        if (legacy && legacy.category !== 'USER_SUBMITTED_PENDING' && !await boundedLocal(store.byId(context.scope, legacy.id), budget, null)) {
          saved = catalogIdentity(legacy);
          this.rememberRemote(context, saved);
          void store.saveRemote(context.scope, saved, Date.now()).catch(() => { this.deps.onStorageError?.('write', context); });
        }
      } catch { this.valid(context); }
    }
    this.deps.measure?.({ stage: 'local', durationMs: performance.now() - started, hit: !!saved });
    // Identity lookup never waits for supplier prices or a background database writer.
    if (saved) {
      this.deps.used(saved.id);
      return presentLocalProduct(catalogIdentity(saved), barcode);
    }
    if (!this.deps.online()) throw new Error('This barcode is not saved yet. Connect to look it up.');
    options.onRemoteStart?.();
    const key = this.key(context, barcode);
    let request = this.pending.get(key);
    if (!request) {
      const beganAt = Date.now(), began = performance.now();
      // Normalization is a local index/deduplication detail. Older servers may
      // only store the original EAN/UPC spelling, so preserve the scanned value.
      request = this.deps.remote(input.trim()).then(async response => {
        this.valid(context);
        const remote = response && ('scanned' in response ? response.scanned : response);
        const canonical = response && ('scanned' in response ? response.canonical : response);
        this.deps.measure?.({ stage: 'remote', durationMs: performance.now() - began, hit: !!remote });
        if (!remote) return null;
        const known = store ? await boundedLocal(store.byId(context.scope, remote.id).catch(() => null), budget, null) : null;
        this.valid(context);
        if (known && !known.product) throw new Error('This product was removed from the saved catalog. Refresh the catalog and try again.');
        if (known && known.version !== '0' && known.savedAt >= beganAt) {
          if (!catalogBarcodes(known.product!).includes(barcode)) throw new Error('This barcode changed while it was being checked. Please scan it again.');
          return presentLocalProduct(catalogIdentity(known.product!), barcode);
        }
        const identity = catalogIdentity(canonical ?? remote);
        this.rememberRemote(context, identity);
        // Keep a short-lived recent result so repeated scans don't fetch again
        // while durable writes wait behind an initial download page.
        void opening.then(async target => {
          this.valid(context);
          if (!target) return;
          const saved = await target.saveRemote(context.scope, identity, beganAt).catch(error => { this.deps.onStorageError?.('write', context); throw error; });
          if (!saved) this.recent.delete(key);
        }).catch(() => {});
        return presentLocalProduct(identity, barcode);
      }).finally(() => { this.pending.delete(key); });
      this.pending.set(key, request);
    }
    const result = await request;
    this.valid(context);
    if (result) this.deps.used(result.id);
    return result;
  }
}
