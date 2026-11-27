import {
  DEFAULT_CACHE_BUDGET, prepareCacheRecord, retentionScore, validateCacheBudget,
  type CacheBudget, type CacheRecord, type CacheStats, type ProductCacheStore,
} from './cache-store';

type StoredRecord = CacheRecord & { retentionScore: number };
const EMPTY_STATS = { sizeBytes: 0, records: 0 };

function request<T>(operation: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error ?? new Error('Product cache request failed'));
  });
}

function complete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('Product cache transaction aborted'));
    transaction.onerror = () => { /* onabort reports the final transaction failure. */ };
  });
}

/** IndexedDB avoids requiring SQLite WASM/SharedArrayBuffer headers in the existing web app. */
export class IndexedDbProductCacheStore implements ProductCacheStore {
  private connection: Promise<IDBDatabase> | null = null;

  constructor(readonly budget: CacheBudget = DEFAULT_CACHE_BUDGET) { validateCacheBudget(budget); }

  private open(): Promise<IDBDatabase> {
    if (!this.connection) {
      this.connection = new Promise<IDBDatabase>((resolve, reject) => {
        if (typeof indexedDB === 'undefined') { reject(new Error('IndexedDB is unavailable')); return; }
        const opening = indexedDB.open('paymi.product-identities', 1);
        opening.onupgradeneeded = () => {
          const db = opening.result;
          const entries = db.createObjectStore('entries', { keyPath: ['scope', 'barcode'] });
          entries.createIndex('scope', 'scope');
          entries.createIndex('eviction', ['retentionScore', 'lastAccessedAt']);
          const stats = db.createObjectStore('stats');
          stats.put(EMPTY_STATS, 'total');
        };
        opening.onsuccess = () => {
          const db = opening.result;
          db.onversionchange = () => { db.close(); this.connection = null; };
          resolve(db);
        };
        opening.onerror = () => reject(opening.error ?? new Error('Cannot open product cache'));
        opening.onblocked = () => reject(new Error('Product cache upgrade is blocked'));
      }).catch((error) => { this.connection = null; throw error; });
    }
    return this.connection;
  }

  async get(scope: string, barcode: string): Promise<CacheRecord | null> {
    const db = await this.open();
    const result = await request<StoredRecord | undefined>(db.transaction('entries', 'readonly').objectStore('entries').get([scope, barcode]));
    if (!result) return null;
    const { retentionScore: _score, ...record } = result;
    return record;
  }

  async stats(): Promise<CacheStats> {
    const db = await this.open();
    return await request<CacheStats | undefined>(db.transaction('stats', 'readonly').objectStore('stats').get('total')) ?? { ...EMPTY_STATS };
  }

  private async write(operation: (transaction: IDBTransaction) => Promise<void>): Promise<void> {
    const db = await this.open();
    const transaction = db.transaction(['entries', 'stats'], 'readwrite');
    const done = complete(transaction);
    // Install a rejection observer immediately: quota failures can abort before awaits finish.
    void done.catch(() => {});
    try { await operation(transaction); }
    catch (error) {
      try { transaction.abort(); } catch { /* Already aborted. */ }
      await done.catch(() => {});
      throw error;
    }
    await done;
  }

  async put(input: CacheRecord): Promise<void> {
    const record = prepareCacheRecord(input);
    if (record.sizeBytes > this.budget.hardBytes) return;
    await this.write(async (transaction) => {
      const entries = transaction.objectStore('entries');
      const totals = transaction.objectStore('stats');
      const [previous, savedStats] = await Promise.all([
        request<StoredRecord | undefined>(entries.get([record.scope, record.barcode])),
        request<CacheStats | undefined>(totals.get('total')),
      ]);
      if (previous && previous.syncedAt > record.syncedAt) return;
      const stats = savedStats ?? { ...EMPTY_STATS };
      if (previous) {
        entries.delete([record.scope, record.barcode]);
        stats.sizeBytes -= previous.sizeBytes; stats.records -= 1;
      }
      if (stats.sizeBytes + record.sizeBytes > this.budget.softBytes || stats.records + 1 > this.budget.maxRecords) {
        await this.evict(entries, stats, Math.max(0, this.budget.targetBytes - record.sizeBytes), Math.max(0, this.budget.maxRecords - 1));
      }
      const lastAccessedAt = Math.max(previous?.lastAccessedAt ?? 0, record.lastAccessedAt);
      const scanCount = Math.max(previous?.scanCount ?? 0, record.scanCount);
      entries.put({ ...record, lastAccessedAt, scanCount, retentionScore: retentionScore(lastAccessedAt, scanCount) } satisfies StoredRecord);
      stats.sizeBytes += record.sizeBytes; stats.records += 1;
      totals.put(stats, 'total');
    });
  }

  async touch(scope: string, barcode: string, at: number, count = 1): Promise<void> {
    await this.write(async (transaction) => {
      const entries = transaction.objectStore('entries');
      const record = await request<StoredRecord | undefined>(entries.get([scope, barcode]));
      if (!record) return;
      record.lastAccessedAt = Math.max(record.lastAccessedAt, at);
      record.scanCount = Math.min(record.scanCount + count, 2147483647);
      record.retentionScore = retentionScore(record.lastAccessedAt, record.scanCount);
      entries.put(record);
    });
  }

  async remove(scope: string, barcode: string): Promise<void> {
    await this.write(async (transaction) => {
      const entries = transaction.objectStore('entries');
      const totals = transaction.objectStore('stats');
      const [record, stats] = await Promise.all([
        request<StoredRecord | undefined>(entries.get([scope, barcode])),
        request<CacheStats | undefined>(totals.get('total')),
      ]);
      if (!record) return;
      entries.delete([scope, barcode]);
      totals.put({ sizeBytes: (stats?.sizeBytes ?? 0) - record.sizeBytes, records: (stats?.records ?? 0) - 1 }, 'total');
    });
  }

  async clearScope(scope: string): Promise<void> {
    await this.write(async (transaction) => {
      const entries = transaction.objectStore('entries');
      const totals = transaction.objectStore('stats');
      const stats = await request<CacheStats | undefined>(totals.get('total')) ?? { ...EMPTY_STATS };
      await new Promise<void>((resolve, reject) => {
        const cursor = entries.index('scope').openCursor(IDBKeyRange.only(scope));
        cursor.onerror = () => reject(cursor.error);
        cursor.onsuccess = () => {
          const row = cursor.result;
          if (!row) { resolve(); return; }
          const record = row.value as StoredRecord;
          stats.sizeBytes -= record.sizeBytes; stats.records -= 1;
          row.delete(); row.continue();
        };
      });
      totals.put(stats, 'total');
    });
  }

  private evict(entries: IDBObjectStore, stats: CacheStats, targetBytes: number, targetRecords: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const cursor = entries.index('eviction').openCursor();
      cursor.onerror = () => reject(cursor.error);
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row || (stats.sizeBytes <= targetBytes && stats.records <= targetRecords)) { resolve(); return; }
        const record = row.value as StoredRecord;
        stats.sizeBytes -= record.sizeBytes; stats.records -= 1;
        row.delete(); row.continue();
      };
    });
  }

  async maintain(): Promise<void> {
    await this.write(async (transaction) => {
      const totals = transaction.objectStore('stats');
      const stats = await request<CacheStats | undefined>(totals.get('total')) ?? { ...EMPTY_STATS };
      if (stats.sizeBytes > this.budget.softBytes || stats.records > this.budget.maxRecords) {
        await this.evict(transaction.objectStore('entries'), stats, this.budget.targetBytes, this.budget.maxRecords);
        totals.put(stats, 'total');
      }
    });
  }
}

export const productCacheStore: ProductCacheStore = new IndexedDbProductCacheStore();
