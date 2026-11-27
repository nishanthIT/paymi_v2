import { normalizeBarcode } from './barcode';
import { ambiguousBarcode, assertCatalogPage, catalogBarcodes, catalogIdentity,
  type CatalogBrowseCursor, type CatalogBrowsePage, type CatalogEntry, type CatalogPage, type CatalogProduct, type CatalogStore } from './catalog-model';

const request = <T>(value: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  value.onsuccess = () => resolve(value.result); value.onerror = () => reject(value.error);
});
const completed = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error ?? new Error('Catalog transaction aborted'));
  tx.onerror = () => {};
});
type Row = { scope: string; id: string; version: string; product: CatalogProduct | null; savedAt: number; tokens: string[]; title: string };
const words = (text: string) => text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/[\p{L}\p{N}]+/gu) ?? [];
function eachCursor(source: IDBRequest<IDBCursorWithValue | null>, visit: (cursor: IDBCursorWithValue) => boolean | void) {
  return new Promise<void>((resolve, reject) => {
    source.onerror = () => reject(source.error);
    source.onsuccess = () => {
      const cursor = source.result;
      if (!cursor || visit(cursor) === false) { resolve(); return; }
      cursor.continue();
    };
  });
}
export class IndexedDbCatalogStore implements CatalogStore {
  private opening: Promise<IDBDatabase> | null = null;
  private open() {
    return this.opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const value = indexedDB.open('paymi.catalog.v1', 3);
      value.onupgradeneeded = event => {
        const db = value.result;
        if (event.oldVersion === 0) {
        const products = db.createObjectStore('products', { keyPath: ['scope', 'id'] });
        products.createIndex('tokens', 'tokens', { multiEntry: true });
        const aliases = db.createObjectStore('aliases', { keyPath: ['scope', 'barcode', 'productId'] });
        aliases.createIndex('barcode', ['scope', 'barcode']);
        aliases.createIndex('product', ['scope', 'productId']);
        db.createObjectStore('cursors');
        db.createObjectStore('usage', { keyPath: ['scope', 'productId'] }).createIndex('scope', 'scope');
        }
        const products = value.transaction!.objectStore('products');
        if (!products.indexNames.contains('title')) products.createIndex('title', ['scope', 'title']);
        const cursor = products.openCursor();
        cursor.onsuccess = () => { const row = cursor.result; if (!row) return; row.update({ ...row.value, product: row.value.product ? catalogIdentity(row.value.product) : null, title: row.value.product?.title.trim().toLowerCase() || '' }); row.continue(); };
      };
      value.onsuccess = () => {
        value.result.onversionchange = () => { value.result.close(); this.opening = null; };
        resolve(value.result);
      };
      value.onerror = () => reject(value.error);
      value.onblocked = () => reject(new Error('Close other Paymi tabs to upgrade catalog storage'));
    }).catch(error => { this.opening = null; throw error; });
  }
  private async write<T>(fn: (tx: IDBTransaction) => Promise<T>) {
    const tx = (await this.open()).transaction(['products', 'aliases', 'cursors', 'usage'], 'readwrite');
    const done = completed(tx); void done.catch(() => {});
    try { const result = await fn(tx); await done; return result; }
    catch (error) { try { tx.abort(); } catch {} await done.catch(() => {}); throw error; }
  }
  async cursor(scope: string) {
    return await request<string | undefined>((await this.open()).transaction('cursors').objectStore('cursors').get(scope)) ?? '0';
  }
  async isComplete(scope: string) {
    return await request((await this.open()).transaction('cursors').objectStore('cursors').get(`${scope}\u0000complete`)) !== undefined;
  }
  async byId(scope: string, id: string): Promise<CatalogEntry | null> {
    const row = await request<Row | undefined>((await this.open()).transaction('products').objectStore('products').get([scope, id]));
    return row ? { product: row.product ? { ...catalogIdentity(row.product), catalogSyncedAt: row.savedAt } : null, version: row.version, savedAt: row.savedAt } : null;
  }
  async byBarcode(scope: string, barcode: string) {
    const tx = (await this.open()).transaction(['aliases', 'products']);
    const aliases = await request<{ productId: string }[]>(tx.objectStore('aliases').index('barcode').getAll([scope, normalizeBarcode(barcode)], 2));
    if (aliases.length > 1) throw ambiguousBarcode();
    if (!aliases[0]) return null;
    const row = await request<Row | undefined>(tx.objectStore('products').get([scope, aliases[0].productId]));
    return row?.product ? { ...catalogIdentity(row.product), catalogSyncedAt: row.savedAt } : null;
  }
  async variants(scope: string, title: string): Promise<CatalogProduct[]> {
    const rows = await request<Row[]>((await this.open()).transaction('products').objectStore('products').index('title').getAll([scope, title.trim().toLowerCase()], 25));
    return rows.flatMap(row => row.product ? [{ ...catalogIdentity(row.product), catalogSyncedAt: row.savedAt }] : []);
  }
  async search(scope: string, term: string) {
    const exact = await this.byBarcode(scope, term);
    if (exact) return [exact];
    const tokens = words(term).slice(0, 10);
    if (!tokens.length) return [];
    const prefix = `${scope}\u0000${tokens[0]}`;
    const found = new Map<string, CatalogProduct>();
    const index = (await this.open()).transaction('products').objectStore('products').index('tokens');
    await eachCursor(index.openCursor(IDBKeyRange.bound(prefix, `${prefix}\uffff`)), cursor => {
      const row = cursor.value as Row;
      if (row.product && tokens.every(token => row.tokens.some(word => word.startsWith(`${scope}\u0000${token}`)))) {
        found.set(row.id, { ...catalogIdentity(row.product), catalogSyncedAt: row.savedAt });
      }
      return found.size < 20;
    });
    return [...found.values()];
  }
  async browse(scope: string, after: CatalogBrowseCursor | null = null, limit = 50): Promise<CatalogBrowsePage> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid cache page size');
    const index = (await this.open()).transaction('products').objectStore('products').index('title');
    const rows: Row[] = [];
    const range = IDBKeyRange.bound([scope, after?.title ?? ''], [scope, '\uffff']);
    await new Promise<void>((resolve, reject) => {
      const request = index.openCursor(range);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) { resolve(); return; }
        const row = cursor.value as Row;
        // The title index orders ties by the [scope,id] primary key. Jump over
        // previously viewed ties without walking an entire catalog in JS.
        if (after && row.title === after.title && row.id < after.id) {
          cursor.continuePrimaryKey([scope, after.title], [scope, after.id]); return;
        }
        if (row.product && !(after && row.title === after.title && row.id <= after.id)) rows.push(row);
        if (rows.length > limit) { resolve(); return; }
        cursor.continue();
      };
    });
    const page = rows.slice(0, limit), last = page.at(-1);
    return { products: page.map(row => ({ ...catalogIdentity(row.product!), catalogSyncedAt: row.savedAt })),
      next: rows.length > limit && last ? { title: last.title, id: last.id } : null };
  }
  private async replace(tx: IDBTransaction, scope: string, id: string, version: string, product: CatalogProduct | null, savedAt: number) {
    const existing = await request<Row | undefined>(tx.objectStore('products').get([scope, id]));
    if (existing && JSON.stringify(existing.product) === JSON.stringify(product)) {
      tx.objectStore('products').put({ ...existing, version, savedAt });
      return;
    }
    const aliases = tx.objectStore('aliases');
    await eachCursor(aliases.index('product').openCursor([scope, id]), cursor => { cursor.delete(); });
    tx.objectStore('products').put({ scope, id, version, product, savedAt,
      title: product?.title.trim().toLowerCase() || '', tokens: product ? [...new Set(words([product.title, product.barcode, product.caseBarcode, ...(product.packagingConfigurations ?? []).map(row => row.caseBarcode)].join(' ')))].map(word => `${scope}\u0000${word}`) : [] } satisfies Row);
    if (product) for (const barcode of catalogBarcodes(product)) aliases.put({ scope, barcode, productId: id });
  }
  apply(scope: string, expectedCursor: string, page: CatalogPage) {
    assertCatalogPage(page, expectedCursor);
    return this.write(async tx => {
      if ((await request(tx.objectStore('cursors').get(scope)) ?? '0') !== expectedCursor) throw new Error('Catalog cursor changed');
      const visibilityKey = `${scope}\u0000visibility`;
      const saved = await request(tx.objectStore('cursors').get(visibilityKey));
      if (saved && page.visibility && saved !== page.visibility) throw Object.assign(new Error('Catalog visibility changed'), { code: 'CATALOG_RESET_REQUIRED' });
      for (const change of page.changes) {
        const old = await request<Row | undefined>(tx.objectStore('products').get([scope, change.productId]));
        if (old && BigInt(old.version) >= BigInt(change.version)) continue;
        await this.replace(tx, scope, change.productId, change.version, change.deleted ? null : catalogIdentity(change.product!), Date.now());
      }
      tx.objectStore('cursors').put(page.nextCursor, scope);
      if (page.visibility) tx.objectStore('cursors').put(page.visibility, visibilityKey);
      if (!page.hasMore) tx.objectStore('cursors').put(page.nextCursor, `${scope}\u0000complete`);
    });
  }
  reset(scope: string) {
    return this.write(async tx => {
      const range = IDBKeyRange.bound([scope, ''], [scope, '\uffff']);
      await eachCursor(tx.objectStore('products').openCursor(range), cursor => { cursor.delete(); });
      await eachCursor(tx.objectStore('aliases').openCursor(IDBKeyRange.bound([scope, '', ''], [scope, '\uffff', '\uffff'])), cursor => { cursor.delete(); });
      tx.objectStore('cursors').delete(scope);
      tx.objectStore('cursors').delete(`${scope}\u0000visibility`);
      tx.objectStore('cursors').delete(`${scope}\u0000complete`);
    });
  }
  saveRemote(scope: string, input: CatalogProduct, startedAt: number) {
    const product = catalogIdentity(input);
    return this.write(async tx => {
      const old = await request<Row | undefined>(tx.objectStore('products').get([scope, product.id]));
      if (old && (old.version !== '0' || old.savedAt > startedAt)) return old.product;
      await this.replace(tx, scope, product.id, '0', product, startedAt);
      return product;
    });
  }
  markUsed(scope: string, ids: string[], at: number) {
    return this.write(async tx => {
      const usage = tx.objectStore('usage');
      for (const productId of new Set(ids)) {
        const old = await request<{ usedAt: number } | undefined>(usage.get([scope, productId]));
        usage.put({ scope, productId, usedAt: Math.max(at, old?.usedAt ?? 0) });
      }
    });
  }
  async usage(scope: string) {
    return request<{ productId: string; usedAt: number }[]>((await this.open()).transaction('usage').objectStore('usage').index('scope').getAll(scope, 500));
  }
  acknowledgeUsage(scope: string, entries: { productId: string; usedAt: number }[]) {
    return this.write(async tx => {
      const usage = tx.objectStore('usage');
      for (const entry of entries) {
        const current = await request<{ usedAt: number } | undefined>(usage.get([scope, entry.productId]));
        if (current && current.usedAt <= entry.usedAt) usage.delete([scope, entry.productId]);
      }
    });
  }
  async stats(scope?: string) {
    let products = 0, tombstones = 0;
    const range = scope === undefined ? undefined : IDBKeyRange.bound([scope, ''], [scope, '\uffff']);
    await eachCursor((await this.open()).transaction('products').objectStore('products').openCursor(range), cursor => {
      if ((cursor.value as Row).product) products++; else tombstones++;
    });
    return { products, tombstones };
  }
}
const store = new IndexedDbCatalogStore();
export async function openCatalog(): Promise<CatalogStore> { return store; }
