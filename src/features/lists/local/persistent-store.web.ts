import type { ListOperation, ListReplicaStore } from './model';
const request = <T>(value: IDBRequest<T>) => new Promise<T>((resolve, reject) => { value.onsuccess = () => resolve(value.result); value.onerror = () => reject(value.error); });
class IndexedListReplicaStore implements ListReplicaStore {
  private connection = new Promise<IDBDatabase>((resolve, reject) => {
    const opening = indexedDB.open('paymi.shopping-lists.v1', 1);
    opening.onupgradeneeded = () => {
      opening.result.createObjectStore('documents', { keyPath: ['scope', 'key'] });
      const operations = opening.result.createObjectStore('operations', { keyPath: ['scope', 'id'] });
      operations.createIndex('scope', 'scope');
    };
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error);
  });
  async read(scope: string, key: string) {
    const db = await this.connection;
    return (await request<any>(db.transaction('documents').objectStore('documents').get([scope, key])))?.value ?? null;
  }
  async operations(scope: string): Promise<ListOperation[]> {
    const db = await this.connection;
    const rows = await request<any[]>(db.transaction('operations').objectStore('operations').index('scope').getAll(scope));
    return rows.map(row => row.value).sort((a, b) => a.createdAt - b.createdAt || a.operationId.localeCompare(b.operationId));
  }
  async commit(scope: string, change: Parameters<ListReplicaStore['commit']>[1]) {
    const db = await this.connection;
    const tx = db.transaction(['documents', 'operations'], 'readwrite');
    const complete = new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); tx.onerror = () => {}; });
    for (const document of change.documents || []) {
      if (document.value === null) tx.objectStore('documents').delete([scope, document.key]);
      else tx.objectStore('documents').put({ scope, key: document.key, value: document.value });
    }
    if (change.put) tx.objectStore('operations').put({ scope, id: change.put.operationId, value: change.put });
    if (change.remove) tx.objectStore('operations').delete([scope, change.remove]);
    await complete;
  }
}
let store: ListReplicaStore | undefined;
export async function getListReplicaStore(): Promise<ListReplicaStore> { return store ||= new IndexedListReplicaStore(); }
