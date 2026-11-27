import { useMutation, useQuery } from '@tanstack/react-query';
import * as listApi from '../api';
import { refreshLocalListsFromServer } from '../local/runtime';
import { listKeys } from '../keys';
import type { Product } from '../types';
export function useListDetails(listId: string) {
  const query = useQuery({ queryKey: listKeys.detail(listId), queryFn: () => listApi.fetchListDetails(listId), enabled: !!listId, networkMode: 'always' });
  return { ...query, refetch: async (...args: Parameters<typeof query.refetch>) => { await refreshLocalListsFromServer(listId).catch(() => {}); return query.refetch(...args); } };
}
export interface AddProductInput { listId: string; product: Product; quantity: number; isUrgent?: boolean; inHandStock?: number }
export function useAddProduct() {
  return useMutation({ mutationKey: ['lists', 'add-product'], networkMode: 'always', retry: false,
    mutationFn: ({ listId, product, quantity, isUrgent, inHandStock }: AddProductInput) => listApi.addProductToList({ listId, productId: product.id, product, quantity, isUrgent, inHandStock }) });
}
export function useRemoveProduct(listId: string) {
  return useMutation({ mutationKey: ['lists', 'remove-product', listId], networkMode: 'always', retry: false,
    mutationFn: (input: string | { productId: string; listProductId: string }) => listApi.removeProductFromList({ listId, ...(typeof input === 'string' ? { productId: input } : input) }) });
}
export function useUpdateQuantity(listId: string) {
  return useMutation({ mutationKey: ['lists', 'update-quantity', listId], networkMode: 'always', retry: false,
    mutationFn: (input: { listProductId: string; quantity: number }) => listApi.updateProductQuantity({ listId, ...input }) });
}
export function useTogglePurchased(listId: string) {
  return useMutation({ mutationKey: ['lists', 'toggle-purchased', listId], networkMode: 'always', retry: false,
    mutationFn: (listProductId: string) => listApi.togglePurchased({ listId, listProductId }) });
}
export function useToggleUrgent(listId: string) {
  return useMutation({ mutationKey: ['lists', 'toggle-urgent', listId], networkMode: 'always', retry: false,
    mutationFn: (listProductId: string) => listApi.toggleUrgent({ listId, listProductId }) });
}
export function useChangeShop(listId: string) {
  return useMutation({ mutationKey: ['lists', 'change-shop', listId], networkMode: 'always', retry: false,
    mutationFn: (input: { listProductId: string; productAtShopId: string }) => listApi.changeProductShop({ listId, ...input }) });
}
export function useMoveToList(listId: string) {
  return useMutation({ mutationKey: ['lists', 'move-to-list', listId], networkMode: 'always', retry: false,
    mutationFn: (input: { listProductId: string; targetListId: string }) => listApi.moveProductToList({ listId, ...input }) });
}
export function useMarkOutOfStock(listId: string) {
  return useMutation({ mutationKey: ['lists', 'mark-out-of-stock', listId], networkMode: 'always', retry: false,
    mutationFn: (input: { listProductId: string }) => listApi.markProductOutOfStock({ listId, ...input }) });
}
