import type { ListOperation, ListReplicaStore } from './model';
export interface ListSqliteDatabase {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, ...parameters: any[]): Promise<unknown>;
  getFirstAsync<T>(sql: string, ...parameters: any[]): Promise<T | null>;
  getAllAsync<T>(sql: string, ...parameters: any[]): Promise<T[]>;
}
/** Business data is never evicted or recreated on an error. Outbox and snapshots commit atomically. */
export class SqliteListReplicaStore implements ListReplicaStore {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private db: ListSqliteDatabase) {}
  async initialize() {
    await this.db.execAsync(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS list_documents(scope TEXT NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(scope,key));
      CREATE TABLE IF NOT EXISTS list_items(scope TEXT NOT NULL,list_id TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,list_id,id));
      CREATE TABLE IF NOT EXISTS list_outbox(scope TEXT NOT NULL,id TEXT NOT NULL,created_at INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,id));
      CREATE INDEX IF NOT EXISTS list_outbox_order ON list_outbox(scope,created_at,id);`);
  }
  async read(scope: string, key: string) {
    await this.tail;
    const row = await this.db.getFirstAsync<{ payload: string }>('SELECT payload FROM list_documents WHERE scope=? AND key=?', scope, key);
    if (!row) return null;
    const value = JSON.parse(row.payload);
    if (key.startsWith('detail:') && value) value.products = (await this.db.getAllAsync<{ payload: string }>('SELECT payload FROM list_items WHERE scope=? AND list_id=? ORDER BY id', scope, key.slice(7))).map(item => JSON.parse(item.payload));
    return value;
  }
  async operations(scope: string) {
    await this.tail;
    return (await this.db.getAllAsync<{ payload: string }>('SELECT payload FROM list_outbox WHERE scope=? ORDER BY created_at,id', scope)).map(row => JSON.parse(row.payload) as ListOperation);
  }
  commit(scope: string, change: Parameters<ListReplicaStore['commit']>[1]): Promise<void> {
    const work = this.tail.catch(() => {}).then(async () => {
      await this.db.execAsync('BEGIN IMMEDIATE');
      try {
        for (const document of change.documents || []) {
          let value = document.value;
          if (document.key.startsWith('detail:')) {
            const id = document.key.slice(7);
            await this.db.runAsync('DELETE FROM list_items WHERE scope=? AND list_id=?', scope, id);
            if (value) {
              for (const item of value.products || []) await this.db.runAsync('INSERT INTO list_items(scope,list_id,id,payload) VALUES (?,?,?,?)', scope, id, item.id, JSON.stringify(item));
              const { products: _products, ...metadata } = value; value = metadata;
            }
          }
          if (value === null) await this.db.runAsync('DELETE FROM list_documents WHERE scope=? AND key=?', scope, document.key);
          else await this.db.runAsync('INSERT OR REPLACE INTO list_documents(scope,key,payload) VALUES (?,?,?)', scope, document.key, JSON.stringify(value));
        }
        if (change.put) await this.db.runAsync('INSERT OR REPLACE INTO list_outbox(scope,id,created_at,payload) VALUES (?,?,?,?)', scope, change.put.operationId, change.put.createdAt, JSON.stringify(change.put));
        if (change.remove) await this.db.runAsync('DELETE FROM list_outbox WHERE scope=? AND id=?', scope, change.remove);
        await this.db.execAsync('COMMIT');
      } catch (error) { await this.db.execAsync('ROLLBACK'); throw error; }
    });
    this.tail = work.catch(() => {});
    return work;
  }
}
