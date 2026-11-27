import * as SQLite from 'expo-sqlite';
import { SqliteCatalogStore } from './catalog-store';
import type { CatalogStore } from './catalog-model';
let connection: Promise<CatalogStore> | null = null;
export function openCatalog(): Promise<CatalogStore> {
  // Created empty in Expo SQLite's private persistent directory on the device.
  // The catalog is downloaded at runtime; no database asset ships in the app.
  return connection ??= SQLite.openDatabaseAsync('paymi.catalog.v1.db', { useNewConnection: true }).then(async db => {
    // A separate WAL reader sees the last committed page while background writes
    // continue; scanner reads never join a writer's partial transaction.
    const reader = await SQLite.openDatabaseAsync('paymi.catalog.v1.db', { useNewConnection: true })
      .catch(async error => { await db.closeAsync(); throw error; });
    const store = new SqliteCatalogStore(db, reader);
    try { await store.initialize(); return store; }
    catch (error) { await Promise.all([db.closeAsync(), reader.closeAsync()]); connection = null; throw error; }
  }).catch(error => { connection = null; throw error; });
}
