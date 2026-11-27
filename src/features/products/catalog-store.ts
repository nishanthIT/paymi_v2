import type { CacheSqlDatabase } from './cache-store';
import { normalizeBarcode } from './barcode';
import { ambiguousBarcode, assertCatalogPage, catalogBarcodes, catalogIdentity,
  type CatalogBrowseCursor, type CatalogBrowsePage, type CatalogEntry, type CatalogPage, type CatalogProduct, type CatalogStore } from './catalog-model';

/** One product payload, indexed aliases, resumable cursor, retained deletion versions. No LRU eviction of the catalog. */
export class SqliteCatalogStore implements CatalogStore {
  private ready: Promise<void> | null = null;
  private writes: Promise<unknown> = Promise.resolve();
  constructor(private db: CacheSqlDatabase, private readDb: CacheSqlDatabase = db) {}
  initialize() { return this.ready ??= this.setup(); }
  private async setup() {
    const version = await this.db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
    if ((version?.user_version ?? 0) > 3) throw new Error('Newer catalog database requires an app update');
    const migration = (version?.user_version ?? 0) < 2 ? "UPDATE catalog_products SET payload=json_remove(payload,'$.rrp','$.lowestPrice','$.availableInShops','$.shops','$.bundles','$.productUrl') WHERE payload IS NOT NULL;" : '';
    // Expo iOS binds strings with sqlite3_bind_text(..., -1): NUL-delimited
    // metadata keys were truncated to the ordinary cursor key. Keep downloaded
    // products/tombstones and restart paging once to repair affected installs.
    const cursorRepair = (version?.user_version ?? 0) < 3 ? 'DELETE FROM catalog_cursors; DELETE FROM catalog_sync_state;' : '';
    await this.db.execAsync(`PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=2000;
      PRAGMA wal_autocheckpoint=256; PRAGMA journal_size_limit=2097152;
      CREATE TABLE IF NOT EXISTS catalog_products (
        scope TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, payload TEXT, title TEXT NOT NULL,
        saved_at INTEGER NOT NULL, PRIMARY KEY(scope,id));
      CREATE TABLE IF NOT EXISTS catalog_aliases (
        scope TEXT NOT NULL, barcode TEXT NOT NULL, product_id TEXT NOT NULL, PRIMARY KEY(scope,barcode,product_id));
      CREATE INDEX IF NOT EXISTS catalog_alias_product ON catalog_aliases(scope,product_id);
      CREATE INDEX IF NOT EXISTS catalog_title ON catalog_products(scope,title);
      CREATE INDEX IF NOT EXISTS catalog_browse ON catalog_products(scope,title,id) WHERE payload IS NOT NULL;
      CREATE TABLE IF NOT EXISTS catalog_cursors (scope TEXT PRIMARY KEY, cursor TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS catalog_sync_state (scope TEXT PRIMARY KEY, visibility TEXT, complete INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS catalog_usage (scope TEXT NOT NULL, product_id TEXT NOT NULL, used_at INTEGER NOT NULL,
        PRIMARY KEY(scope,product_id));
      CREATE VIRTUAL TABLE IF NOT EXISTS catalog_search USING fts5(scope UNINDEXED, id UNINDEXED, title,
        tokenize='unicode61 remove_diacritics 2');
      ${migration}
      ${cursorRepair}
      PRAGMA user_version=3;`);
  }
  private write<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.writes.then(async () => {
      await this.initialize();
      await this.db.execAsync('BEGIN IMMEDIATE');
      try { const result = await operation(); await this.db.execAsync('COMMIT'); return result; }
      catch (error) { await this.db.execAsync('ROLLBACK').catch(() => {}); throw error; }
    });
    this.writes = task.catch(() => {});
    return task;
  }
  async cursor(scope: string) {
    await this.initialize();
    return (await this.db.getFirstAsync<{ cursor: string }>('SELECT cursor FROM catalog_cursors WHERE scope=?', scope))?.cursor ?? '0';
  }
  async isComplete(scope: string) {
    await this.initialize();
    return !!await this.readDb.getFirstAsync('SELECT scope FROM catalog_sync_state WHERE scope=? AND complete=1', scope);
  }
  async byId(scope: string, id: string): Promise<CatalogEntry | null> {
    await this.initialize();
    return this.readEntry(this.readDb, scope, id);
  }
  private async readEntry(db: CacheSqlDatabase, scope: string, id: string): Promise<CatalogEntry | null> {
    const row = await db.getFirstAsync<{ payload: string | null; version: string; savedAt: number }>(
      'SELECT payload,version,saved_at AS savedAt FROM catalog_products WHERE scope=? AND id=?', scope, id);
    return row ? { product: row.payload ? { ...catalogIdentity(JSON.parse(row.payload)), catalogSyncedAt: row.savedAt } : null,
      version: row.version, savedAt: row.savedAt } : null;
  }
  async byBarcode(scope: string, barcode: string): Promise<CatalogProduct | null> {
    await this.initialize();
    const rows = await this.readDb.getAllAsync<{ payload: string; savedAt: number }>(`SELECT p.payload,p.saved_at AS savedAt
      FROM catalog_aliases a JOIN catalog_products p ON p.scope=a.scope AND p.id=a.product_id
      WHERE a.scope=? AND a.barcode=? AND p.payload IS NOT NULL LIMIT 2`, scope, normalizeBarcode(barcode));
    if (rows.length > 1) throw ambiguousBarcode();
    return rows[0] ? { ...catalogIdentity(JSON.parse(rows[0].payload)), catalogSyncedAt: rows[0].savedAt } : null;
  }
  async variants(scope: string, title: string): Promise<CatalogProduct[]> {
    await this.initialize();
    const rows = await this.readDb.getAllAsync<{ payload: string; savedAt: number }>(
      'SELECT payload,saved_at AS savedAt FROM catalog_products WHERE scope=? AND title=? AND payload IS NOT NULL LIMIT 25', scope, title.trim().toLowerCase());
    return rows.map(row => ({ ...catalogIdentity(JSON.parse(row.payload)), catalogSyncedAt: row.savedAt }));
  }
  async search(scope: string, term: string): Promise<CatalogProduct[]> {
    await this.initialize();
    const exact = await this.byBarcode(scope, term);
    if (exact) return [exact];
    // FTS token prefix matching is bounded and avoids materializing thousands of products in JS.
    const tokens = term.match(/[\p{L}\p{N}]+/gu)?.slice(0, 10) ?? [];
    if (!tokens.length) return [];
    const match = tokens.map(token => `"${token}"*`).join(' AND ');
    const rows = await this.readDb.getAllAsync<{ payload: string; savedAt: number }>(`SELECT p.payload,p.saved_at AS savedAt
      FROM catalog_search s JOIN catalog_products p ON p.rowid=s.rowid
      WHERE catalog_search MATCH ? AND s.scope=? AND p.payload IS NOT NULL ORDER BY rank LIMIT 20`, match, scope);
    return rows.map(row => ({ ...catalogIdentity(JSON.parse(row.payload)), catalogSyncedAt: row.savedAt }));
  }
  async browse(scope: string, after: CatalogBrowseCursor | null = null, limit = 50): Promise<CatalogBrowsePage> {
    await this.initialize();
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid cache page size');
    const rows = await this.readDb.getAllAsync<{ id: string; title: string; payload: string; savedAt: number }>(
      `SELECT id,title,payload,saved_at AS savedAt FROM catalog_products WHERE scope=? AND payload IS NOT NULL
      ${after ? 'AND (title,id)>(?,?)' : ''} ORDER BY title,id LIMIT ?`, scope, ...(after ? [after.title, after.id] : []), limit + 1);
    const page = rows.slice(0, limit), last = page.at(-1);
    return { products: page.map(row => ({ ...catalogIdentity(JSON.parse(row.payload)), catalogSyncedAt: row.savedAt })),
      next: rows.length > limit && last ? { title: last.title, id: last.id } : null };
  }
  private async replace(scope: string, id: string, version: string, product: CatalogProduct | null, savedAt: number) {
    const payload = product ? JSON.stringify(product) : null;
    const existing = await this.db.getFirstAsync<{ payload: string | null }>('SELECT payload FROM catalog_products WHERE scope=? AND id=?', scope, id);
    if (existing && existing.payload === payload) {
      await this.db.runAsync('UPDATE catalog_products SET version=?,saved_at=? WHERE scope=? AND id=?', version, savedAt, scope, id);
      return;
    }
    await this.db.runAsync('DELETE FROM catalog_aliases WHERE scope=? AND product_id=?', scope, id);
    const previous = await this.db.getFirstAsync<{ rowid: number }>('SELECT rowid FROM catalog_products WHERE scope=? AND id=?', scope, id);
    if (previous) await this.db.runAsync('DELETE FROM catalog_search WHERE rowid=?', previous.rowid);
    await this.db.runAsync(`INSERT INTO catalog_products(scope,id,version,payload,title,saved_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(scope,id) DO UPDATE SET version=excluded.version,payload=excluded.payload,title=excluded.title,saved_at=excluded.saved_at`,
    scope, id, version, product ? JSON.stringify(product) : null, product?.title.trim().toLowerCase() ?? '', savedAt);
    if (product) {
      for (const code of catalogBarcodes(product)) await this.db.runAsync('INSERT INTO catalog_aliases VALUES(?,?,?)', scope, code, id);
      const saved = await this.db.getFirstAsync<{ rowid: number }>('SELECT rowid FROM catalog_products WHERE scope=? AND id=?', scope, id);
      await this.db.runAsync('INSERT INTO catalog_search(rowid,scope,id,title) VALUES(?,?,?,?)', saved!.rowid, scope, id,
        [product.title, product.barcode, product.caseBarcode, ...(product.packagingConfigurations ?? []).map(row => row.caseBarcode)].filter(Boolean).join(' '));
    }
  }
  apply(scope: string, expectedCursor: string, page: CatalogPage): Promise<void> {
    assertCatalogPage(page, expectedCursor);
    return this.write(async () => {
      if (await this.cursor(scope) !== expectedCursor) throw new Error('Catalog cursor changed');
      const saved = await this.db.getFirstAsync<{ visibility: string | null }>('SELECT visibility FROM catalog_sync_state WHERE scope=?', scope);
      if (saved?.visibility && page.visibility && saved.visibility !== page.visibility) throw Object.assign(new Error('Catalog visibility changed'), { code: 'CATALOG_RESET_REQUIRED' });
      for (const change of page.changes) {
        const old = await this.readEntry(this.db, scope, change.productId);
        if (old && BigInt(old.version) >= BigInt(change.version)) continue;
        await this.replace(scope, change.productId, change.version, change.deleted ? null : catalogIdentity(change.product!), Date.now());
      }
      await this.db.runAsync('INSERT INTO catalog_cursors VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET cursor=excluded.cursor', scope, page.nextCursor);
      await this.db.runAsync(`INSERT INTO catalog_sync_state(scope,visibility,complete) VALUES(?,?,?)
        ON CONFLICT(scope) DO UPDATE SET visibility=COALESCE(excluded.visibility,catalog_sync_state.visibility),
        complete=MAX(catalog_sync_state.complete,excluded.complete)`, scope, page.visibility ?? null, page.hasMore ? 0 : 1);
    });
  }
  reset(scope: string) {
    return this.write(async () => {
      await this.db.runAsync('DELETE FROM catalog_aliases WHERE scope=?', scope);
      await this.db.runAsync('DELETE FROM catalog_search WHERE scope=?', scope);
      await this.db.runAsync('DELETE FROM catalog_products WHERE scope=?', scope);
      await this.db.runAsync('DELETE FROM catalog_cursors WHERE scope=?', scope);
      await this.db.runAsync('DELETE FROM catalog_sync_state WHERE scope=?', scope);
    });
  }
  saveRemote(scope: string, input: CatalogProduct, startedAt: number): Promise<CatalogProduct | null> {
    const product = catalogIdentity(input);
    return this.write(async () => {
      const old = await this.readEntry(this.db, scope, product.id);
      // A feed version (especially a tombstone) wins over an unversioned, possibly late API response.
      if (old && (old.version !== '0' || old.savedAt > startedAt)) return old.product;
      await this.replace(scope, product.id, '0', product, startedAt);
      return product;
    });
  }
  markUsed(scope: string, ids: string[], at: number) {
    return this.write(async () => {
      for (const id of new Set(ids)) await this.db.runAsync(`INSERT INTO catalog_usage VALUES(?,?,?)
        ON CONFLICT(scope,product_id) DO UPDATE SET used_at=MAX(used_at,excluded.used_at)`, scope, id, at);
    });
  }
  async usage(scope: string) {
    await this.initialize();
    return this.db.getAllAsync<{ productId: string; usedAt: number }>(
      'SELECT product_id AS productId,used_at AS usedAt FROM catalog_usage WHERE scope=? ORDER BY used_at LIMIT 500', scope);
  }
  acknowledgeUsage(scope: string, entries: { productId: string; usedAt: number }[]) {
    return this.write(async () => {
      for (const entry of entries) await this.db.runAsync('DELETE FROM catalog_usage WHERE scope=? AND product_id=? AND used_at<=?', scope, entry.productId, entry.usedAt);
    });
  }
  async stats(scope?: string, includeBytes = false) {
    await this.initialize();
    const totals = await this.readDb.getFirstAsync<{ products: number; tombstones: number }>(
      `SELECT COUNT(payload) AS products,COUNT(*)-COUNT(payload) AS tombstones FROM catalog_products${scope === undefined ? '' : ' WHERE scope=?'}`, ...(scope === undefined ? [] : [scope]));
    if (scope !== undefined && !includeBytes) return { products: totals?.products ?? 0, tombstones: totals?.tombstones ?? 0 };
    const pages = await this.readDb.getFirstAsync<{ page_count: number }>('PRAGMA page_count');
    const size = await this.readDb.getFirstAsync<{ page_size: number }>('PRAGMA page_size');
    return { products: totals?.products ?? 0, tombstones: totals?.tombstones ?? 0, bytes: (pages?.page_count ?? 0) * (size?.page_size ?? 0) };
  }
}
