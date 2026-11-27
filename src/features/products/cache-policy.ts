import type { Product } from '../lists/types';
import { DEFAULT_CACHE_BUDGET, MAX_CACHE_RECORD_BYTES } from './cache-store';
export { utf8Bytes } from './cache-store';

export const PRODUCT_CACHE_SCHEMA = 1;
export const PRODUCT_CACHE_CONFIG = {
  memoryEntries: 128,
  maxRecordBytes: MAX_CACHE_RECORD_BYTES,
  identityFreshMs: 24 * 60 * 60 * 1000,
  refreshRetryMs: 60 * 1000,
  ...DEFAULT_CACHE_BUDGET,
} as const;

const textFields = ['barcode', 'caseBarcode', 'retailSize', 'caseSize', 'packetSize', 'category'] as const;
/** Explicit allowlist: no supplier prices, RRP, inventory, tokens or private shop data. */
export function productIdentity(product: Product): Product {
  if (typeof product?.id !== 'string' || !product.id || typeof product.title !== 'string' || !product.title) {
    throw new Error('Invalid product identity');
  }
  const identity: Product = { id: product.id, title: product.title };
  for (const field of textFields) {
    const value = product[field];
    if (typeof value === 'string' || value === null) identity[field] = value;
  }
  // Preserve supported URL/filename metadata, never binary/base64 photos or credentials.
  let img = product.img;
  if (typeof img === 'string' && img.trim().startsWith('{')) {
    try { img = JSON.parse(img); } catch { img = null; }
  }
  const safeImageText = (value: unknown): value is string => typeof value === 'string'
    && value.length <= 2048 && !/^(?:data:|blob:|file:|content:|ph:)/i.test(value.trim())
    && !/[?&](?:token|access_token|authorization|signature|x-amz-signature)=/i.test(value)
    && !/^https?:\/\/[^/]*@/i.test(value);
  if (safeImageText(img)) identity.img = img;
  else if (img && typeof img === 'object' && !Array.isArray(img)) {
    const image: Record<string, string> = {};
    for (const field of ['url', 'uri', 'ean', 'filename']) {
      const value = (img as Record<string, unknown>)[field];
      if (safeImageText(value)) image[field] = value;
    }
    if (Object.keys(image).length) identity.img = image;
  }
  return identity;
}

