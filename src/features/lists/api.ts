import api from '@/services/api';
import { requestProduct } from '@/features/products/product-request';
import { boundedLocal } from '@/features/products/local-deadline';
import { isProductNetworkAvailable, lookupCachedProduct, searchCachedProducts } from '@/features/products/product-cache';
import { queueListOperation, readLocalList, readLocalLists, getActiveListReplica } from './local/runtime';
import { localCatalogProduct, catalogContext, cacheCatalogProduct } from '@/features/products/catalog-runtime';
import type { LookupOptions } from '@/features/products/lookup-engine';

import type {
  AddProductResult,
  BundleCheckResult,
  ListProduct,
  PackOptionsResult,
  PriceTiersResult,
  Product,
  ShoppingList,
} from './types';

/**
 * Local-first list and catalog access. Existing backend shapes are preserved;
 * only absent data falls back to a server request and is saved on this device.
 */

function apiError(error: any, fallback: string): Error {
  if (error?.silent) return error; // 401 auto-logout in flight
  return new Error(error?.response?.data?.error || error?.message || fallback);
}

/** Local durable reads and writes; the sync worker owns all server mutation requests. */
export const fetchLists = readLocalLists;
export const fetchListDetails = readLocalList;
export const createList = (input: { name: string; description?: string }): Promise<ShoppingList> => queueListOperation('create', input);
export const deleteList = (listId: string): Promise<void> => queueListOperation('delete', { listId });
export const renameList = (input: { listId: string; name: string }): Promise<void> => queueListOperation('rename', input);
export const trackList = (listId: string): Promise<void> => queueListOperation('track', { listId });
export const untrackList = (listId: string): Promise<void> => queueListOperation('untrack', { listId });
export const addProductToList = (input: { listId: string; productId: string; product?: Product; quantity?: number; isUrgent?: boolean; inHandStock?: number }): Promise<AddProductResult> => queueListOperation('add-product', input);
export const removeProductFromList = (input: { listId: string; productId: string; listProductId?: string }): Promise<void> => queueListOperation('remove-product', input);
export const updateProductQuantity = (input: { listId: string; listProductId: string; quantity: number }): Promise<void> => queueListOperation('update-quantity', input);
export const togglePurchased = (input: { listId: string; listProductId: string }): Promise<void> => queueListOperation('toggle-purchased', input);
export const toggleUrgent = (input: { listId: string; listProductId: string }): Promise<void> => queueListOperation('toggle-urgent', input);
export const changeProductShop = (input: { listId: string; listProductId: string; productAtShopId: string }): Promise<{ message: string }> => queueListOperation('change-shop', input);
export interface MoveToListResult { message: string; targetListId: string; targetListName: string; merged: boolean; created?: boolean }
export const moveProductToList = (input: { listId: string; listProductId: string; targetListId: string }): Promise<MoveToListResult> => queueListOperation('move-to-list', input);
export const markProductOutOfStock = (input: { listId: string; listProductId: string }): Promise<MoveToListResult> => queueListOperation('mark-out-of-stock', input);

export async function searchProducts(query: string): Promise<Product[]> {
  const term = query.trim();
  if (term.length < 2) return [];
  try {
    return await searchCachedProducts(term, async () => {
      const response = await requestProduct<{ data: Product[] }>('/products/search', { q: term, limit: 20, projection: 'identity' });
      return response.data || [];
    });
  } catch (error: any) {
    throw apiError(error, 'Search failed');
  }
}

/** Returns null when the barcode is unknown (backend 404). */
export async function fetchProductByBarcode(barcode: string, options?: LookupOptions): Promise<Product | null> {
  try {
    return await lookupCachedProduct(barcode, options);
  } catch (error: any) {
    throw apiError(error, 'Barcode lookup failed');
  }
}

/** RRP belongs to labels/waste only, not the identity lookup needed to open a list prompt. */
export async function fetchProductPricing(product: Product): Promise<Product> {
  if (!isProductNetworkAvailable()) return product;
  const context = catalogContext();
  try {
    const response = await requestProduct<{ data: Product }>(`/products/${encodeURIComponent(product.id)}`);
    const current = catalogContext();
    if (!context || current?.scope !== context.scope || current.generation !== context.generation) throw new Error('Account or shop changed');
    return { ...product, rrp: response.data?.rrp ?? null };
  } catch (error: any) {
    if (error?.message === 'Account or shop changed' || error?.silent) throw error;
    return product;
  }
}

/**
 * All known category names: the managed Category table merged with the
 * distinct categories already used on products, deduped case-insensitively.
 */
export async function fetchCategories(): Promise<string[]> {
  try {
    const [managed, fromProducts] = await Promise.all([
      api.get('/categories').then((r) => r.data?.data ?? []).catch(() => []),
      api.get('/categories/product-categories').then((r) => r.data?.data ?? []).catch(() => []),
    ]);
    const seen = new Map<string, string>();
    for (const entry of [...managed.map((c: any) => c?.name), ...fromProducts]) {
      const name = typeof entry === 'string' ? entry.trim() : '';
      if (name && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
    }
    return Array.from(seen.values()).sort((a, b) => a.localeCompare(b));
  } catch (error: any) {
    throw apiError(error, 'Failed to load categories');
  }
}

/**
 * Submits an unknown scanned barcode via the existing quick-add endpoint.
 * The product lands in the backend's pending-submissions queue (category
 * USER_SUBMITTED_PENDING) for an admin to review and approve. It also has a
 * usable ProductAtShop row (Unknown Shop) so it can be added to a list right away.
 */
export async function submitNewProduct(input: {
  barcode: string;
  title: string;
  retailSize?: string;
  category?: string;
  inHandStock?: number;
}): Promise<Product> {
  const context = catalogContext();
  const startedAt = Date.now();
  try {
    const response = await api.post('/products/quick-add', {
      barcode: input.barcode,
      title: input.title,
      // retailSize is required server-side; fall back when left blank.
      retailSize: input.retailSize?.trim() || 'N/A',
      ...(input.category?.trim() ? { category: input.category.trim() } : {}),
      ...(input.inHandStock != null ? { inHandStock: input.inHandStock } : {}),
    });
    const product = response.data?.data;
    if (product?.id) await cacheCatalogProduct(product, startedAt, context).catch(() => null);
    return product;
  } catch (error: any) {
    if (error?.response?.status === 409) {
      throw new Error('This product already exists — try searching for it instead.');
    }
    throw apiError(error, 'Failed to submit product');
  }
}

/** Helper used by optimistic updates and Collect Mode groundwork. */
export function sortListProducts(products: ListProduct[]): ListProduct[] {
  return [...products].sort((a, b) => {
    if (a.isPurchased !== b.isPurchased) return a.isPurchased ? 1 : -1;
    return a.productName.localeCompare(b.productName);
  });
}

/**
 * Checks whether a product belongs to an active bundle offer BEFORE adding it
 * (existing backend endpoint). Never throws — a failed check (e.g. offline)
 * must never block the normal add flow, so it degrades to null.
 */
export async function checkBundleBeforeAdd(input: {
  productId: string;
  listId?: string;
}): Promise<BundleCheckResult | null> {
  const replica = await getActiveListReplica().catch(() => null);
  if (!replica) return null;
  try {
    const entry = await localCatalogProduct(input.productId);
    if (entry && !entry.product) return null;
  } catch { /* Identity lookup failure does not turn cached prices into authoritative pricing. */ }
  if (!isProductNetworkAvailable() || await getActiveListReplica().catch(() => null) !== replica) return null;
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await boundedLocal(api.post('/lists/check-bundle-before-add', input, { signal: controller.signal }), 1500, null);
    if (await getActiveListReplica() !== replica) return null;
    // This response depends on the current list and is intentionally not persisted as product metadata.
    return response?.data ?? null;
  } catch { return null; }
  finally { clearTimeout(deadline); }
}

/** Claims a bundle offer — the backend adds the buy quantity + free items to the list. */
export async function claimBundle(input: {
  listId: string; productAtShopId: string; bundlePromotionId: string; quantity: number;
  preview?: { product: Product; check: BundleCheckResult; offer: import('./types').BundleOffer };
}): Promise<void> {
  return queueListOperation('claim-bundle', input);
}

/**
 * Fetches other purchase formats (single / pack / case) of the same product
 * with unit prices. Degrades to null on failure — pack comparison is an
 * enhancement, never a blocker.
 */
const MAX_SAVED_EXTRA_AGE_MS = 5 * 60 * 1000;
async function pricingExtra<T>(kind: string, productId: string): Promise<T | null> {
  const replica = await getActiveListReplica();
  const key = `product-extra:${kind}:${productId}`;
  const current = async () => await getActiveListReplica().catch(() => null) === replica;
  const entry = await localCatalogProduct(productId).catch(() => null);
  if (!await current()) return null;
  if (entry && !entry.product) {
    await replica.store.commit(replica.scope, { documents: [{ key, value: null }] });
    return null;
  }
  const fallback = async (): Promise<T | null> => {
    const saved = await replica.store.read(replica.scope, key).catch(() => null);
    if (!await current() || !saved?.value || typeof saved.savedAt !== 'number'
      || Date.now() < saved.savedAt || Date.now() - saved.savedAt > MAX_SAVED_EXTRA_AGE_MS) return null;
    return { ...saved.value, cachedAt: saved.savedAt };
  };
  if (!isProductNetworkAvailable()) return fallback();
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 5000);
  try {
    const value = await requestProduct<T>(`/products/${encodeURIComponent(productId)}/${kind}`, undefined, 5000);
    if (!await current()) return null;
    const latest = await localCatalogProduct(productId).catch(() => null);
    if (!await current() || latest && !latest.product) return null;
    if (value) await replica.store.commit(replica.scope, { documents: [{ key, value: { savedAt: Date.now(), value } }] }).catch(() => {});
    return value;
  } catch (error: any) {
    if (!await current()) return null;
    const status = error?.response?.status || error?.status;
    return !error?.silent && (!status || status >= 500 || [408, 429].includes(status)) ? fallback() : null;
  } finally { clearTimeout(deadline); }
}
/** On-demand pricing; identity catalog data is never a substitute for current supplier prices. */
export function fetchPackOptions(productId: string): Promise<PackOptionsResult | null> {
  return pricingExtra<PackOptionsResult>('pack-options', productId);
}
export function fetchPriceTiers(productId: string): Promise<PriceTiersResult | null> {
  return pricingExtra<PriceTiersResult>('price-tiers', productId);
}
