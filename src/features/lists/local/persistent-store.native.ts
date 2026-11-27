import * as SQLite from 'expo-sqlite';
import { SqliteListReplicaStore } from './sqlite-store';
let store: Promise<SqliteListReplicaStore> | undefined;
export function getListReplicaStore() {
  return store ||= SQLite.openDatabaseAsync('paymi.shopping-lists.v1.db', { useNewConnection: true }).then(async db => {
    const result = new SqliteListReplicaStore(db); await result.initialize(); return result;
  }).catch(error => { store = undefined; throw error; });
}
