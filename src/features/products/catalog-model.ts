import type { Product } from '../lists/types';
import { productIdentity } from './cache-policy';
import { normalizeBarcode } from './barcode';

/** Public account catalogue only. Images stay URLs; supplier operational data never enters this store. */
export interface CatalogProduct extends Product {
  packagingConfigurations?: { id?: string; caseBarcode?: string; caseGtin?: string; unitsPerCase?: number; packageSize?: string }[];
  shops?: Record<string, unknown>[];
  bundles?: Record<string, unknown>[];
  productUrl?: string | null;
  catalogSyncedAt?: number;
}
export interface CatalogChange { productId: string; version: string; deleted: boolean; product?: CatalogProduct }
export interface CatalogPage { changes: CatalogChange[]; nextCursor: string; hasMore: boolean; visibility?: string }
export interface CatalogEntry { product: CatalogProduct | null; version: string; savedAt: number }
export interface CatalogBrowseCursor { title: string; id: string }
export interface CatalogBrowsePage { products: CatalogProduct[]; next: CatalogBrowseCursor | null }
export interface CatalogStore {
  cursor(scope: string): Promise<string>;
  isComplete?(scope: string): Promise<boolean>;
  reset(scope: string): Promise<void>;
  apply(scope: string, expectedCursor: string, page: CatalogPage): Promise<void>;
  byBarcode(scope: string, barcode: string): Promise<CatalogProduct | null>;
  byId(scope: string, id: string): Promise<CatalogEntry | null>;
  search(scope: string, term: string): Promise<CatalogProduct[]>;
  browse(scope: string, after?: CatalogBrowseCursor | null, limit?: number): Promise<CatalogBrowsePage>;
  variants(scope: string, title: string): Promise<CatalogProduct[]>;
  saveRemote(scope: string, product: CatalogProduct, startedAt: number): Promise<CatalogProduct | null>;
  markUsed(scope: string, ids: string[], at: number): Promise<void>;
  usage(scope: string): Promise<{ productId: string; usedAt: number }[]>;
  acknowledgeUsage(scope: string, entries: { productId: string; usedAt: number }[]): Promise<void>;
  stats(scope?: string, includeBytes?: boolean): Promise<{ products: number; tombstones: number; bytes?: number }>;
}

const SAFE_NESTED_FIELDS = new Set([
  'id', 'productId', 'productAtShopId', 'shopId', 'shopName', 'shopAddress', 'shopMobile', 'name', 'address',
  'price', 'offerPrice', 'offerExpiryDate', 'hasActiveOffer', 'effectivePrice', 'originalPrice',
  'priceObservedAt', 'isSupplierCurrentPrice', 'currentPrice', 'regularPrice', 'supplierCurrentPrice',
  'supplierRegularPrice', 'supplierPriceObservedAt', 'supplierPromoEnd', 'supplierPromoStart', 'supplierPromoLabel',
  'outOfStock', 'packagingId', 'unitsPerPack', 'pricedUnitSize', 'priceTiers', 'quantity',
  'caseBarcode', 'caseGtin', 'unitsPerCase', 'packageSize', 'barcode', 'title', 'description',
  'startDate', 'endDate', 'promotionType', 'buyItems', 'getItems', 'productName', 'productImage', 'productBarcode',
  'img', 'url', 'uri', 'ean', 'filename', 'shop', 'isActive', 'minQuantity', 'maxQuantity', 'discount',
  'priceInput', 'current', 'offerPriceSource', 'validFrom', 'validUntil', 'promotionPrice', 'promotion',
  'unitPrice', 'quantityBasis', 'unitsIncluded', 'card_aiel_number', 'locationCode', 'location',
  'scannedPrice', 'basePrice', 'availableForScannedPackaging', 'type',
]);
function safePublicValue(value: unknown, depth = 0): unknown {
  if (depth > 7) return undefined;
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    return value.length <= 8192 && !/^(?:data:|blob:|file:|content:|ph:)/i.test(value.trim()) ? value : undefined;
  }
  if (Array.isArray(value)) return value.map(item => safePublicValue(item, depth + 1));
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => SAFE_NESTED_FIELDS.has(key)).map(([key, item]) => [key, safePublicValue(item, depth + 1)]));
  return undefined;
}
export function catalogProduct(input: CatalogProduct): CatalogProduct {
  const product: CatalogProduct = productIdentity(input);
  for (const field of ['rrp', 'lowestPrice', 'availableInShops'] as const) {
    const raw = input[field] as unknown;
    if (raw === null) product[field] = null as never;
    else if ((typeof raw === 'number' || typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw)) && Number.isFinite(Number(raw))) product[field] = Number(raw);
  }
  for (const field of ['shops', 'bundles', 'packagingConfigurations'] as const) {
    if (Array.isArray(input[field])) (product as any)[field] = safePublicValue(input[field]);
  }
  if (typeof input.productUrl === 'string' && /^https?:\/\//i.test(input.productUrl)) product.productUrl = input.productUrl;
  return product;
}
/** Bulk downloads and scan/search caching contain identity only; prices are requested on demand. */
export function catalogIdentity(input: CatalogProduct): CatalogProduct {
  const product: CatalogProduct = productIdentity(input);
  if (Array.isArray(input.packagingConfigurations)) product.packagingConfigurations = input.packagingConfigurations.map(row => ({
    id: row.id, caseBarcode: row.caseBarcode, caseGtin: row.caseGtin, unitsPerCase: row.unitsPerCase, packageSize: row.packageSize,
  }));
  return product;
}
export function catalogBarcodes(product: CatalogProduct): string[] {
  return [...new Set([product.barcode, product.caseBarcode, ...(product.packagingConfigurations ?? []).map(row => row.caseBarcode)]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0).map(normalizeBarcode))];
}
export function assertCatalogPage(page: CatalogPage, previous: string): void {
  const valid = (value: string) => typeof value === 'string' && /^\d+$/.test(value);
  if (!valid(previous) || !valid(page.nextCursor) || !Array.isArray(page.changes) || page.changes.length > 500
    || typeof page.hasMore !== 'boolean' || BigInt(page.nextCursor) < BigInt(previous)) throw new Error('Invalid catalog page');
  let version = BigInt(previous);
  for (const change of page.changes) {
    if (!change.productId || !valid(change.version) || BigInt(change.version) <= version
      || BigInt(change.version) > BigInt(page.nextCursor) || typeof change.deleted !== 'boolean'
      || (!change.deleted && change.product?.id !== change.productId)) throw new Error('Invalid catalog change');
    if (!change.deleted) catalogProduct(change.product!);
    version = BigInt(change.version);
  }
  if (page.hasMore && page.nextCursor === previous) throw new Error('Catalog cursor did not advance');
}
export function ambiguousBarcode(): Error {
  return Object.assign(new Error('Barcode matches multiple products; catalog review is required.'),
    { status: 409, code: 'AMBIGUOUS_BARCODE', response: { status: 409 } });
}
