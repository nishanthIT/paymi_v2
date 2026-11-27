/** Disposable product identity storage. No shopping lists, prices or pending writes belong here. */
export interface CacheRecord {
  scope: string;
  barcode: string;
  productId: string;
  payload: string;
  lastAccessedAt: number;
  scanCount: number;
  syncedAt: number;
  schemaVersion: number;
  dataVersion: string | null;
  sizeBytes: number;
}

export interface CacheBudget {
  targetBytes: number;
  softBytes: number;
  hardBytes: number;
  maxRecords: number;
}

export interface CacheStats { sizeBytes: number; records: number }

export interface ProductCacheStore {
  get(scope: string, barcode: string): Promise<CacheRecord | null>;
  put(record: CacheRecord): Promise<void>;
  touch(scope: string, barcode: string, at: number, count?: number): Promise<void>;
  remove(scope: string, barcode: string): Promise<void>;
  clearScope(scope: string): Promise<void>;
  maintain(): Promise<void>;
  stats?(): Promise<CacheStats>;
}

const MIB = 1024 * 1024;
export const DEFAULT_CACHE_BUDGET: Readonly<CacheBudget> = Object.freeze({
  targetBytes: 25 * MIB, softBytes: 40 * MIB, hardBytes: 50 * MIB, maxRecords: 20_000,
});
export const MAX_CACHE_RECORD_BYTES = 16 * 1024;
export const CACHE_DATABASE_VERSION = 1;

type SqlValue = string | number | null;
/** Small Expo SQLite-compatible surface, also usable by the real SQLite integration tests. */
export interface CacheSqlDatabase {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, ...params: SqlValue[]): Promise<unknown>;
  getFirstAsync<T>(sql: string, ...params: SqlValue[]): Promise<T | null>;
  getAllAsync<T>(sql: string, ...params: SqlValue[]): Promise<T[]>;
}

export function validateCacheBudget(budget: CacheBudget): void {
  if (![budget.targetBytes, budget.softBytes, budget.hardBytes, budget.maxRecords].every(
    (value) => Number.isSafeInteger(value) && value > 0,
  ) || budget.targetBytes > budget.softBytes || budget.softBytes > budget.hardBytes) {
    throw new Error('Invalid product cache budget');
  }
}

/** UTF-8 bytes without relying on a TextEncoder polyfill in Hermes. */
export function utf8Bytes(value: string): number {
  let bytes = 0;
  for (const char of value) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

export function cachedRecordSize(record: CacheRecord): number {
  // Fixed headroom covers numeric columns and typical SQLite/IndexedDB index cells.
  return 256 + utf8Bytes(record.payload) + utf8Bytes(record.scope) + utf8Bytes(record.barcode)
    + utf8Bytes(record.productId) + utf8Bytes(record.dataVersion ?? '');
}

export function prepareCacheRecord(record: CacheRecord): CacheRecord {
  if (!record.scope || !record.barcode || !record.productId || typeof record.payload !== 'string'
    || ![record.syncedAt, record.lastAccessedAt, record.scanCount, record.schemaVersion].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    )) throw new Error('Invalid product cache record');
  const sizeBytes = cachedRecordSize(record);
  if (sizeBytes > MAX_CACHE_RECORD_BYTES) throw new Error('Product cache record too large');
  return { ...record, sizeBytes };
}

/** Frequency provides at most seven days of protection; old popular items still age out. */
export function retentionScore(at: number, scans: number): number {
  return at + Math.min(28, scans) * 6 * 60 * 60 * 1000;
}

const COLUMNS = `scope, barcode, product_id AS productId, payload,
  last_accessed_at AS lastAccessedAt, scan_count AS scanCount, synced_at AS syncedAt,
  schema_version AS schemaVersion, data_version AS dataVersion, size_bytes AS sizeBytes`;

/**
 * One lazy connection, serialized writes, indexed reads and constant-time storage counters.
 * Reads never enqueue cleanup. Every transaction is bounded to keep the WAL small.
 */
export class SqliteProductCacheStore implements ProductCacheStore {
  private ready: Promise<void> | null = null;
  private writes: Promise<unknown> = Promise.resolve();
  private writesSinceCheckpoint = 0;

  constructor(private readonly db: CacheSqlDatabase, readonly budget: CacheBudget = DEFAULT_CACHE_BUDGET) {
    validateCacheBudget(budget);
  }

  initialize(): Promise<void> {
    if (!this.ready) this.ready = this.initializeDatabase();
    return this.ready;
  }

  private async initializeDatabase(): Promise<void> {
    const version = await this.db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
    if ((version?.user_version ?? 0) > CACHE_DATABASE_VERSION) {
      // A downgraded app must not destroy a newer cache schema.
      throw new Error('Unsupported newer product cache database');
    }
    await this.db.execAsync(`PRAGMA auto_vacuum = INCREMENTAL;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 2000;
      PRAGMA wal_autocheckpoint = 128;
      PRAGMA journal_size_limit = 1048576;`);
    const page = await this.db.getFirstAsync<{ page_size: number }>('PRAGMA page_size');
    // Reserve 12% (at least 2 MiB) for the WAL/SHM. Small injected test budgets
    // constrain logical storage, leaving enough physical pages for the schema.
    const physicalBytes = Math.max(128 * 1024, this.budget.hardBytes - Math.max(2 * MIB, Math.ceil(this.budget.hardBytes * 0.12)));
    await this.db.execAsync(`PRAGMA max_page_count = ${Math.floor(physicalBytes / (page?.page_size ?? 4096))};`);
    await this.db.execAsync(`
      CREATE TABLE IF NOT EXISTS product_cache (
        scope TEXT NOT NULL, barcode TEXT NOT NULL, product_id TEXT NOT NULL, payload TEXT NOT NULL,
        last_accessed_at INTEGER NOT NULL, scan_count INTEGER NOT NULL,
        synced_at INTEGER NOT NULL, schema_version INTEGER NOT NULL,
        data_version TEXT, size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0),
        retention_score INTEGER NOT NULL,
        PRIMARY KEY (scope, barcode)
      );
      CREATE INDEX IF NOT EXISTS product_cache_eviction ON product_cache(retention_score, last_accessed_at);
      CREATE TABLE IF NOT EXISTS product_cache_stats (
        id INTEGER PRIMARY KEY CHECK(id = 1), size_bytes INTEGER NOT NULL, records INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO product_cache_stats VALUES (1, 0, 0);
      CREATE TRIGGER IF NOT EXISTS product_cache_insert AFTER INSERT ON product_cache BEGIN
        UPDATE product_cache_stats SET size_bytes = size_bytes + NEW.size_bytes, records = records + 1 WHERE id = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS product_cache_delete AFTER DELETE ON product_cache BEGIN
        UPDATE product_cache_stats SET size_bytes = size_bytes - OLD.size_bytes, records = records - 1 WHERE id = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS product_cache_update AFTER UPDATE OF size_bytes ON product_cache BEGIN
        UPDATE product_cache_stats SET size_bytes = size_bytes + NEW.size_bytes - OLD.size_bytes WHERE id = 1;
      END;
      PRAGMA user_version = ${CACHE_DATABASE_VERSION};
    `);
  }

  private write<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writes.then(async () => { await this.initialize(); return operation(); });
    this.writes = result.catch(() => {});
    return result;
  }

  private async transaction(operation: () => Promise<void>): Promise<void> {
    await this.db.execAsync('BEGIN IMMEDIATE');
    try {
      await operation();
      await this.db.execAsync('COMMIT');
    } catch (error) {
      await this.db.execAsync('ROLLBACK').catch(() => {});
      throw error;
    }
  }

  async get(scope: string, barcode: string): Promise<CacheRecord | null> {
    await this.initialize();
    return this.db.getFirstAsync<CacheRecord>(`SELECT ${COLUMNS} FROM product_cache WHERE scope = ? AND barcode = ?`, scope, barcode);
  }

  async stats(): Promise<CacheStats> {
    await this.initialize();
    return (await this.db.getFirstAsync<CacheStats>('SELECT size_bytes AS sizeBytes, records FROM product_cache_stats WHERE id = 1'))
      ?? { sizeBytes: 0, records: 0 };
  }

  put(input: CacheRecord): Promise<void> {
    const record = prepareCacheRecord(input);
    return this.write(async () => {
      if (record.sizeBytes > this.budget.hardBytes) return;
      const previous = await this.get(record.scope, record.barcode);
      if (previous && previous.syncedAt > record.syncedAt) return;
      const stats = await this.stats();
      const projectedBytes = stats.sizeBytes - (previous?.sizeBytes ?? 0) + record.sizeBytes;
      if (projectedBytes > this.budget.softBytes || stats.records + (previous ? 0 : 1) > this.budget.maxRecords) {
        await this.evictTo(Math.max(0, this.budget.targetBytes - record.sizeBytes), Math.max(0, this.budget.maxRecords - 1));
      }
      const nextStats = await this.stats();
      const retained = await this.get(record.scope, record.barcode);
      if (nextStats.sizeBytes - (retained?.sizeBytes ?? 0) + record.sizeBytes > this.budget.hardBytes) return;
      const at = Math.max(previous?.lastAccessedAt ?? 0, record.lastAccessedAt);
      const scans = Math.max(previous?.scanCount ?? 0, record.scanCount);
      const save = () => this.db.runAsync(`INSERT INTO product_cache
        (scope, barcode, product_id, payload, last_accessed_at, scan_count, synced_at,
         schema_version, data_version, size_bytes, retention_score)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope, barcode) DO UPDATE SET
          product_id = excluded.product_id, payload = excluded.payload,
          last_accessed_at = MAX(product_cache.last_accessed_at, excluded.last_accessed_at),
          scan_count = MAX(product_cache.scan_count, excluded.scan_count), synced_at = excluded.synced_at,
          schema_version = excluded.schema_version, data_version = excluded.data_version,
          size_bytes = excluded.size_bytes, retention_score = excluded.retention_score
        WHERE excluded.synced_at >= product_cache.synced_at`,
      record.scope, record.barcode, record.productId, record.payload, at, scans, record.syncedAt,
      record.schemaVersion, record.dataVersion, record.sizeBytes, retentionScore(at, scans));
      try { await save(); }
      catch (error) {
        // Page/index overhead or external disk pressure can reach the physical
        // cap before estimated payload bytes reach the soft limit.
        if (!/SQLITE_FULL|database or disk is full/i.test(error instanceof Error ? error.message : String(error))) throw error;
        const current = await this.stats();
        await this.evictTo(Math.min(this.budget.targetBytes, Math.floor(current.sizeBytes / 2)), this.budget.maxRecords - 1);
        await this.reclaim();
        await save();
      }
      await this.periodicCheckpoint();
    });
  }

  touch(scope: string, barcode: string, at: number, count = 1): Promise<void> {
    return this.write(async () => {
      await this.db.runAsync(`UPDATE product_cache SET last_accessed_at = MAX(last_accessed_at, ?),
        scan_count = MIN(scan_count + ?, 2147483647),
        retention_score = MAX(last_accessed_at, ?) + MIN(28, scan_count + ?) * 21600000
        WHERE scope = ? AND barcode = ?`, at, count, at, count, scope, barcode);
      await this.periodicCheckpoint();
    });
  }

  remove(scope: string, barcode: string): Promise<void> {
    return this.write(async () => {
      await this.db.runAsync('DELETE FROM product_cache WHERE scope = ? AND barcode = ?', scope, barcode);
      await this.periodicCheckpoint();
    });
  }

  clearScope(scope: string): Promise<void> {
    return this.write(async () => {
      for (;;) {
        const rows = await this.db.getAllAsync<{ rowid: number }>('SELECT rowid FROM product_cache WHERE scope = ? LIMIT 32', scope);
        if (!rows.length) break;
        await this.db.runAsync(`DELETE FROM product_cache WHERE rowid IN (${rows.map(() => '?').join(',')})`, ...rows.map((row) => row.rowid));
        await this.checkpoint();
      }
      await this.reclaim();
    });
  }

  private async evictTo(bytes: number, records: number): Promise<void> {
    for (;;) {
      const stats = await this.stats();
      if (stats.sizeBytes <= bytes && stats.records <= records) return;
      const candidates = await this.db.getAllAsync<{ rowid: number; sizeBytes: number }>(
        'SELECT rowid, size_bytes AS sizeBytes FROM product_cache ORDER BY retention_score, last_accessed_at LIMIT 32',
      );
      if (!candidates.length) return;
      const ids: number[] = [];
      let remainingBytes = stats.sizeBytes;
      let remainingRecords = stats.records;
      for (const row of candidates) {
        ids.push(row.rowid); remainingBytes -= row.sizeBytes; remainingRecords -= 1;
        if (remainingBytes <= bytes && remainingRecords <= records) break;
      }
      await this.transaction(async () => {
        await this.db.runAsync(`DELETE FROM product_cache WHERE rowid IN (${ids.map(() => '?').join(',')})`, ...ids);
      });
      // Checkpoint between bounded batches instead of accumulating one giant WAL.
      await this.checkpoint();
    }
  }

  maintain(): Promise<void> {
    return this.write(async () => {
      const stats = await this.stats();
      if (stats.sizeBytes > this.budget.softBytes || stats.records > this.budget.maxRecords) {
        await this.evictTo(this.budget.targetBytes, this.budget.maxRecords);
      }
      await this.reclaim();
    });
  }

  private async periodicCheckpoint(): Promise<void> {
    this.writesSinceCheckpoint += 1;
    if (this.writesSinceCheckpoint >= 64) await this.checkpoint();
  }

  private async reclaim(): Promise<void> {
    // Limit each vacuum transaction as well: reclaiming thousands of pages in
    // one statement could otherwise briefly grow the WAL past its reserve.
    for (let batch = 0; batch < 8; batch += 1) {
      const free = await this.db.getFirstAsync<{ freelist_count: number }>('PRAGMA freelist_count');
      if (!free?.freelist_count) break;
      await this.db.execAsync('PRAGMA incremental_vacuum(64)');
      await this.checkpoint();
    }
    await this.checkpoint();
  }

  private async checkpoint(): Promise<void> {
    await this.db.execAsync('PRAGMA wal_checkpoint(TRUNCATE)');
    this.writesSinceCheckpoint = 0;
  }

  /** Used before deleting only this disposable database after confirmed corruption. */
  async drain(): Promise<void> { await this.writes; }
}

export interface CacheConnection { store: SqliteProductCacheStore; close(): Promise<void> }

/** Retry confirmed corruption once, after all callers finish using the broken handle. */
export function createRecoveringCacheStore(
  openConnection: () => Promise<CacheConnection>,
  deleteDisposableDatabase: () => Promise<void>,
): ProductCacheStore {
  let connection: Promise<CacheConnection> | null = null;
  let recovering: Promise<void> | null = null;
  const active = new Set<Promise<unknown>>();
  const corrupt = (error: unknown) => /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database/i.test(
    error instanceof Error ? error.message : String(error),
  );
  const open = () => connection ?? (connection = openConnection());
  const recover = async () => {
    if (!recovering) {
      recovering = (async () => {
        await Promise.allSettled([...active]);
        const previous = await connection?.catch(() => null);
        if (previous) { await previous.store.drain(); await previous.close(); }
        connection = null;
        await deleteDisposableDatabase();
      })().finally(() => { recovering = null; });
    }
    await recovering;
  };
  async function run<T>(operation: (store: SqliteProductCacheStore) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await recovering;
        const { store } = await open();
        if (recovering) { await recovering; continue; }
        const task = operation(store);
        active.add(task);
        try { return await task; }
        finally { active.delete(task); }
      } catch (error) {
        if (attempt !== 0 || !corrupt(error)) throw error;
        await recover();
      }
    }
  }
  return {
    get: (scope, barcode) => run((store) => store.get(scope, barcode)),
    put: (record) => run((store) => store.put(record)),
    touch: (scope, barcode, at, count) => run((store) => store.touch(scope, barcode, at, count)),
    remove: (scope, barcode) => run((store) => store.remove(scope, barcode)),
    clearScope: (scope) => run((store) => store.clearScope(scope)),
    maintain: () => run((store) => store.maintain()),
    stats: () => run((store) => store.stats()),
  };
}
