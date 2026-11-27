import type { ListDetails, ListProduct, Product, ShoppingList } from '../types';
import { positivePrice } from '../../../utils/price';

export type ListOperationKind = 'create' | 'delete' | 'rename' | 'track' | 'untrack' | 'add-product' | 'remove-product' | 'update-quantity' | 'toggle-purchased' | 'toggle-urgent' | 'change-shop' | 'move-to-list' | 'mark-out-of-stock' | 'claim-bundle';
export interface ListOperation {
  operationId: string;
  kind: ListOperationKind;
  input: Record<string, any>;
  createdAt: number;
  status: 'pending' | 'conflict';
  error?: string;
  attempts: number;
}
export interface LocalDocument { key: string; value: any }
export interface ListReplicaStore {
  read(scope: string, key: string): Promise<any | null>;
  operations(scope: string): Promise<ListOperation[]>;
  commit(scope: string, change: { documents?: LocalDocument[]; put?: ListOperation; remove?: string }): Promise<void>;
}
export interface ListSyncResult {
  operationId: string;
  data: any;
  mappings: Record<string, string>;
  snapshots: { overview: ShoppingList[]; details: Record<string, ListDetails | null> };
}
export const detailKey = (id: string) => `detail:${id}`;
export const localId = () => `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
export const isLocalId = (id: string) => id.startsWith('local-');
export function resolveAlias(id: string, mappings: Record<string, string>) {
  const seen = new Set<string>();
  while (mappings[id] && mappings[id] !== id && !seen.has(id)) { seen.add(id); id = mappings[id]; }
  return id;
}
export const remapInput = (input: Record<string, any>, mappings: Record<string, string>) => {
  const result = { ...input };
  for (const key of ['listId', 'targetListId', 'listProductId']) if (mappings[result[key]]) result[key] = resolveAlias(result[key], mappings);
  return result;
};
export function productRow(product: Product, id: string, input: Record<string, any>): ListProduct {
  return { id, productId: product.id, productAtShopId: '', productName: product.title,
    barcode: product.barcode || '', category: product.category || 'Uncategorized',
    retailSize: product.retailSize || '', caseBarcode: product.caseBarcode || '',
    lowestPrice: positivePrice(product.lowestPrice), originalPrice: positivePrice(product.lowestPrice),
    offerPrice: null, hasActiveOffer: false, shopName: '', shopId: '', img: typeof product.img === 'string' ? product.img : null,
    quantity: input.quantity || 1, isPurchased: false, isUrgent: !!input.isUrgent, inHandStock: input.inHandStock ?? null };
}
export function projectDetail(id: string, snapshot: ListDetails | null, operations: ListOperation[], mappings: Record<string, string> = {}): ListDetails | null {
  const resolved = resolveAlias(id, mappings);
  let value = snapshot ? { ...snapshot, products: [...(snapshot.products || [])] } : resolved === 'out-of-stock' && operations.some(op => op.input.listId === resolved || op.kind === 'mark-out-of-stock') ? { id: resolved, name: 'Out of Stock', description: '', createdAt: '', updatedAt: '', products: [], isOutOfStockCollection: true } as ListDetails : null;
  for (const operation of operations) {
    const input = remapInput(operation.input, mappings);
    if (operation.kind === 'create' && resolveAlias(input.localId, mappings) === resolved) value ||= {
      id: resolved, name: input.name, description: input.description || '', createdAt: new Date(operation.createdAt).toISOString(), updatedAt: new Date(operation.createdAt).toISOString(), products: [], canEdit: true,
    };
    if (input.listId === resolved || input.listId === 'out-of-stock' && resolved !== 'out-of-stock' && value?.products.some(row => row.id === input.listProductId)) {
      if (['delete', 'untrack'].includes(operation.kind)) value = null;
      if (!value) continue;
      if (operation.kind === 'rename') value.name = input.name;
      if (operation.kind === 'add-product' && input.product) {
        const match = resolved !== 'out-of-stock' && value.products.find(row => row.productId === input.productId && !row.outOfStockSourceListId);
        value.products = match ? value.products.map(row => row.id === match.id ? { ...row, quantity: row.quantity + input.quantity, isUrgent: row.isUrgent || input.isUrgent } : row)
          : [...value.products, productRow(input.product, resolveAlias(input.localItemId, mappings), input)];
      }
      if (operation.kind === 'remove-product') value.products = value.products.filter(row => input.listProductId ? row.id !== input.listProductId : row.productId !== input.productId);
      if (['move-to-list', 'mark-out-of-stock'].includes(operation.kind)) value.products = value.products.filter(row => row.id !== input.listProductId);
      if (operation.kind === 'update-quantity') value.products = value.products.flatMap(row => row.id !== input.listProductId ? [row] : input.quantity ? [{ ...row, quantity: input.quantity }] : []);
      if (operation.kind === 'toggle-purchased') value.products = value.products.map(row => row.id === input.listProductId ? { ...row, isPurchased: input.isPurchased } : row);
      if (operation.kind === 'toggle-urgent') value.products = value.products.map(row => row.id === input.listProductId ? { ...row, isUrgent: input.isUrgent } : row);
      if (operation.kind === 'change-shop') value.products = value.products.map(row => row.id === input.listProductId ? { ...row, productAtShopId: input.productAtShopId } : row);
      if (operation.kind === 'claim-bundle' && input.preview) {
        const { product, offer, check } = input.preview;
        const bundles = Math.floor(input.quantity / offer.buyQuantityRequired);
        const mainFree = offer.freeItems.filter((item: any) => item.productId === product.id).reduce((total: number, item: any) => total + item.freeQuantity * bundles, 0);
        const main = value.products.find(row => row.productAtShopId === input.productAtShopId);
        const update = { ...(main || productRow(product, operation.operationId, input)), productAtShopId: input.productAtShopId,
          shopId: check.shopId, shopName: check.shopName, quantity: input.quantity, freeQuantity: mainFree, isFreeItem: false, bundlePromotionId: input.bundlePromotionId };
        value.products = main ? value.products.map(row => row.id === main.id ? update : row) : [...value.products, update];
        for (const free of offer.freeItems) {
          if (free.productId === product.id) continue;
          const existing = value.products.find(row => row.productId === free.productId && row.shopId === check.shopId);
          const count = free.freeQuantity * bundles;
          if (existing) value.products = value.products.map(row => row.id === existing.id ? { ...row, quantity: row.quantity + count, freeQuantity: (row.freeQuantity || 0) + count, isFreeItem: true, bundlePromotionId: input.bundlePromotionId } : row);
          else value.products.push({ ...productRow({ id: free.productId, title: free.productName, img: free.productImage }, `${operation.operationId}-${free.productId}`, { quantity: count }), shopId: check.shopId, shopName: check.shopName, isFreeItem: true, freeQuantity: count, bundlePromotionId: input.bundlePromotionId });
        }
      }
    }
    if (value && ((operation.kind === 'move-to-list' && input.targetListId === resolved) || (operation.kind === 'mark-out-of-stock' && resolved === 'out-of-stock')) && input.movedRow) {
      const match = value.products.find(row => row.productAtShopId === input.movedRow.productAtShopId && (resolved !== 'out-of-stock' || row.outOfStockSourceListId === input.listId));
      value.products = match ? value.products.map(row => row.id === match.id ? { ...row, quantity: row.quantity + input.movedRow.quantity } : row) : [...value.products, { ...input.movedRow, isPurchased: false, ...(resolved === 'out-of-stock' ? { listId: input.listId, sourceListName: value.name } : {}) }];
    }
  }
  return value;
}
export function projectOverview(snapshot: ShoppingList[] | null, operations: ListOperation[], mappings: Record<string, string> = {}): ShoppingList[] | null {
  if (!snapshot && !operations.some(op => op.kind === 'create')) return null;
  let rows = [...(snapshot || [])];
  for (const operation of operations) {
    const input = remapInput(operation.input, mappings);
    if (operation.kind === 'create') {
      const id = resolveAlias(input.localId, mappings);
      if (!rows.some(row => row.id === id)) rows.unshift({ id, name: input.name, description: input.description || '', itemCount: 0, createdAt: new Date(operation.createdAt).toISOString(), updatedAt: new Date(operation.createdAt).toISOString() });
    }
    if (['delete', 'untrack'].includes(operation.kind)) rows = rows.filter(row => row.id !== input.listId);
    if (operation.kind === 'rename') rows = rows.map(row => row.id === input.listId ? { ...row, name: input.name } : row);
    if (operation.kind === 'track' && input.trackedList && !rows.some(row => row.id === input.listId)) rows.unshift({ ...input.trackedList, isShared: true });
    const delta = operation.kind === 'add-product' && !input.alreadyExists ? 1 : ['remove-product', 'move-to-list', 'mark-out-of-stock'].includes(operation.kind) ? -1 : 0;
    if (delta) rows = rows.map(row => row.id === input.listId ? { ...row, itemCount: Math.max(0, row.itemCount + delta) } : row);
    if (operation.kind === 'move-to-list') rows = rows.map(row => row.id === input.targetListId ? { ...row, itemCount: row.itemCount + 1 } : row);
  }
  return rows;
}
