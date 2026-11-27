import * as SQLite from 'expo-sqlite';

import { SqliteProductCacheStore, createRecoveringCacheStore } from './cache-store';

// Dedicated disposable database; never point this at an app/business database.
const DATABASE_NAME = 'paymi.product-identities.v1.db';
export const productCacheStore = createRecoveringCacheStore(async () => {
  const db = await SQLite.openDatabaseAsync(DATABASE_NAME, { useNewConnection: true });
  try {
    const store = new SqliteProductCacheStore(db);
    await store.initialize();
    return { store, close: () => db.closeAsync() };
  } catch (error) {
    await db.closeAsync().catch(() => {});
    throw error;
  }
}, () => SQLite.deleteDatabaseAsync(DATABASE_NAME));
