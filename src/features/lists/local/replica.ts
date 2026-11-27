import {
  detailKey, localId, projectDetail, projectOverview, remapInput, resolveAlias,
  type ListOperation, type ListOperationKind, type ListReplicaStore, type ListSyncResult,
} from './model';
import { isOutOfStockList } from '../out-of-stock';
import type { ListDetails, ShoppingList } from '../types';
import { positivePrice } from '../../../utils/price';

export interface ListTransport {
  overview(): Promise<ShoppingList[]>;
  detail(id: string): Promise<ListDetails>;
  apply(operation: Pick<ListOperation, 'operationId' | 'kind' | 'input'>): Promise<ListSyncResult>;
}
export class ListReplica {
  private serial: Promise<unknown> = Promise.resolve();
  private flushing: Promise<void> | null = null;
  private revision = 0;
  private remoteReads = new Map<string, Promise<void>>();
  constructor(readonly scope: string, readonly store: ListReplicaStore, readonly transport: ListTransport,
    private changed: () => void = () => {}, private active: () => boolean = () => true) {}
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.serial.catch(() => {}).then(work);
    this.serial = result.catch(() => {});
    return result;
  }
  async mappings(): Promise<Record<string, string>> { return await this.store.read(this.scope, 'mappings') || {}; }
  async operations() { return this.store.operations(this.scope); }
  async overview() {
    const [snapshot, operations, mappings] = await Promise.all([this.store.read(this.scope, 'overview'), this.operations(), this.mappings()]);
    return projectOverview(snapshot, operations, mappings);
  }
  async detail(id: string) {
    const mappings = await this.mappings();
    const [saved, operations] = await Promise.all([this.store.read(this.scope, detailKey(resolveAlias(id, mappings))), this.operations()]);
    let snapshot = saved;
    if (id === 'out-of-stock') {
      const overview = await this.store.read(this.scope, 'overview') as ShoppingList[] | null;
      if (overview) {
        const sources = overview.filter(list => isOutOfStockList(list.name) && list.id !== 'out-of-stock');
        const details = await Promise.all(sources.map(async list => {
          const base = await this.store.read(this.scope, detailKey(list.id));
          return base ? projectDetail(list.id, base, operations, mappings) : null;
        }));
        if (details.every(Boolean)) snapshot = { id, name: 'Out of Stock', description: 'Unavailable products',
          createdAt: '', updatedAt: '', canEdit: true, isOutOfStockCollection: true,
          products: details.flatMap(detail => detail!.products.map(row => ({ ...row, listId: detail!.id, sourceListName: detail!.name }))) };
      }
    }
    return projectDetail(id, snapshot, operations, mappings);
  }
  async seed(documents: { key: string; value: any }[]) {
    await this.exclusive(async () => {
      const absent = [];
      for (const document of documents) if (await this.store.read(this.scope, document.key) === null) absent.push(document);
      if (absent.length) await this.store.commit(this.scope, { documents: absent });
    });
  }
  async enqueue(kind: ListOperationKind, original: Record<string, any>): Promise<any> {
    return this.exclusive(async () => {
      if (!this.active()) throw new Error('Your shop changed. Open the list again.');
      const mappings = await this.mappings();
      const input = remapInput(original, mappings);
      const before = input.listId ? await this.detail(input.listId) : null;
      const row = before?.products.find(item => item.id === input.listProductId);
      if (kind === 'create') input.localId ||= localId();
      if (kind === 'add-product') {
        input.quantity ??= 1;
        input.localItemId ||= localId();
        input.alreadyExists = input.listId !== 'out-of-stock' && !!before?.products.some(item => item.productId === input.productId);
      }
      if (kind === 'update-quantity') {
        if (!row) throw new Error('Load this item before changing its quantity.');
        input.baseQuantity = row.quantity;
      }
      if (kind === 'toggle-purchased' || kind === 'toggle-urgent') {
        if (!row) throw new Error('Load this item before changing it.');
        if (kind === 'toggle-purchased') input.isPurchased = !row.isPurchased;
        else input.isUrgent = !row.isUrgent;
      }
      if (kind === 'move-to-list' || kind === 'mark-out-of-stock') input.movedRow = row;
      if (kind === 'track') {
        const detail = await this.detail(input.listId);
        if (detail) input.trackedList = { ...detail, itemCount: detail.products.length, products: undefined };
      }
      const pending = await this.operations();
      const operation: ListOperation = { operationId: localId(), kind, input,
        createdAt: Math.max(Date.now(), (pending.at(-1)?.createdAt || 0) + 1), status: 'pending', attempts: 0 };
      await this.store.commit(this.scope, { put: operation });
      this.revision += 1;
      this.changed();
      if (kind === 'create') return (await this.overview())?.find(list => list.id === input.localId);
      if (kind === 'add-product') return { success: true, message: 'Saved on this device', alreadyExists: input.alreadyExists,
        data: { listProductId: input.localItemId, productAtShopId: '', quantity: input.quantity, productName: input.product?.title || '', lowestPrice: positivePrice(input.product?.lowestPrice), shopName: '', availableInShops: 0 } };
      if (kind === 'move-to-list' || kind === 'mark-out-of-stock') return { message: 'Saved on this device', targetListId: input.targetListId || 'out-of-stock', targetListName: kind === 'mark-out-of-stock' ? 'Out of Stock' : '', merged: false };
      if (kind === 'change-shop') return { message: 'Saved on this device' };
    });
  }
  refresh(id?: string): Promise<void> {
    const key = id ? detailKey(id) : 'overview';
    const current = this.remoteReads.get(key);
    if (current) return current;
    const started = this.revision;
    const work = (async () => {
      const mappings = await this.mappings();
      const resolved = id ? resolveAlias(id, mappings) : undefined;
      if (!this.active() || resolved?.startsWith('local-')) return;
      let value: any;
      try { value = resolved ? await this.transport.detail(resolved) : await this.transport.overview(); }
      catch (error: any) {
        if (resolved && [403, 404].includes(error?.response?.status)) {
          // Keep operations for explicit recovery, but do not continue displaying a revoked server snapshot.
          await this.exclusive(() => this.store.commit(this.scope, { documents: [{ key: detailKey(resolved), value: null }] }));
          this.changed();
        }
        throw error;
      }
      await this.exclusive(async () => {
        // A late GET must not overwrite a later acknowledged mutation.
        if (!this.active() || started !== this.revision) return;
        const documents = [{ key: resolved ? detailKey(resolved) : 'overview', value }];
        if (!resolved) {
          const previous = await this.store.read(this.scope, 'overview') as ShoppingList[] | null;
          const allowed = new Set((value as ShoppingList[]).map(list => list.id));
          for (const list of previous || []) if (!allowed.has(list.id)) documents.push({ key: detailKey(list.id), value: null });
        }
        await this.store.commit(this.scope, { documents });
        this.changed();
      });
    })().finally(() => this.remoteReads.delete(key));
    this.remoteReads.set(key, work);
    return work;
  }
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    return this.flushing = this.drain().finally(() => { this.flushing = null; });
  }
  private async drain() {
    while (this.active()) {
      const operation = (await this.operations())[0];
      if (!operation || operation.status === 'conflict') return;
      const mappings = await this.mappings();
      const input = remapInput(operation.input, mappings);
      // Presentation data never enters the request fingerprint or server authorization path.
      const { product: _product, alreadyExists: _alreadyExists, movedRow: _movedRow, trackedList: _trackedList, preview: _preview, ...payload } = input;
      try {
        const result = await this.transport.apply({ operationId: operation.operationId, kind: operation.kind, input: payload });
        if (result.operationId !== operation.operationId) throw new Error('The list sync response did not match the saved operation');
        await this.exclusive(async () => {
          const aliases = { ...await this.mappings(), ...result.mappings };
          const documents = [
            { key: 'mappings', value: aliases },
            { key: 'overview', value: result.snapshots.overview },
            ...Object.entries(result.snapshots.details).map(([id, value]) => ({ key: detailKey(id), value })),
          ];
          await this.store.commit(this.scope, { documents, remove: operation.operationId });
          this.revision += 1;
          this.changed();
        });
      } catch (error: any) {
        const status = error?.response?.status || error?.status;
        const terminal = status >= 400 && status < 500 && ![408, 425, 429].includes(status);
        await this.store.commit(this.scope, { put: { ...operation, attempts: operation.attempts + 1,
          status: terminal ? 'conflict' : 'pending', error: error?.response?.data?.error || error?.message || 'Waiting to reconnect' } });
        this.changed();
        return;
      }
    }
  }
  async retry(operationId: string) {
    await this.exclusive(async () => {
      const operation = (await this.operations()).find(item => item.operationId === operationId);
      if (!operation) return;
      // Retry keeps the exact request/ID. Conflict edits require reviewing and discarding before a new edit.
      await this.store.commit(this.scope, { put: { ...operation, status: 'pending', error: undefined } });
    });
    this.changed();
  }
  async discard(operationId: string) {
    await this.exclusive(async () => {
      const operations = await this.operations();
      const selected = operations.find(item => item.operationId === operationId);
      if (!selected || selected.status !== 'conflict') throw new Error('Only a rejected change can be discarded; a pending request may already have committed.');
      const dependentIds = [selected.input.localId, selected.input.localItemId].filter(Boolean);
      if (operations.some(item => item.operationId !== operationId && Object.values(item.input).some(value => dependentIds.includes(value)))) throw new Error('This change has dependent edits. Retry it after restoring access, or resolve dependent changes first.');
      await this.store.commit(this.scope, { remove: operationId });
      this.revision += 1;
    });
    this.changed();
  }
}
