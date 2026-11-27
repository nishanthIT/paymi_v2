import { requestProduct } from '../products/product-request';
import type { CompareResponse } from './types';
import { catalogContext, localCatalogProduct, recordProductUse } from '../products/catalog-runtime';
import { productIdentity } from '../products/cache-policy';
import { getActiveListReplica } from '../lists/local/runtime';
import { isProductNetworkAvailable } from '../products/product-cache';
import { positivePrice } from '../../utils/price';

export const MAX_SAVED_COMPARISON_AGE_MS = 15 * 60 * 1000;
function apiError(error: any, fallback: string): Error {
  if (error?.silent) return error;
  return new Error(error?.response?.data?.error || fallback);
}
function safeImage(img: unknown) { return productIdentity({ id: 'image', title: 'Image', img }).img ?? null; }
/** Pricing snapshots are saved only after an explicit pricing request, outside the identity catalog. */
function savedComparison(response: CompareResponse, cachedAt = Date.now()): CompareResponse {
  return { success: true, product: { ...productIdentity(response.product), barcode: response.product.barcode ?? null,
    category: response.product.category ?? null, packetSize: response.product.packetSize ?? null,
    retailSize: response.product.retailSize ?? null, img: safeImage(response.product.img), rrp: response.product.rrp ?? null },
    shops: response.shops.map(shop => ({
      productAtShopId: shop.productAtShopId, shopId: shop.shopId, shopName: shop.shopName, shopAddress: shop.shopAddress,
      shopMobile: shop.shopMobile, price: shop.price, offerPrice: shop.offerPrice, effectivePrice: shop.effectivePrice,
      offerExpiryDate: shop.offerExpiryDate, hasActiveOffer: shop.hasActiveOffer, unitsPerPack: shop.unitsPerPack,
      packagingId: shop.packagingId, pricedUnitSize: shop.pricedUnitSize, priceObservedAt: shop.priceObservedAt,
      isSupplierCurrentPrice: shop.isSupplierCurrentPrice, priceTiers: (shop.priceTiers || []).map(tier => ({ ...tier })),
    })), bundles: response.bundles.map(bundle => ({ ...bundle,
      buyItems: bundle.buyItems.map(item => ({ ...item, productImage: safeImage(item.productImage) })),
      getItems: bundle.getItems.map(item => ({ ...item, productImage: safeImage(item.productImage) })),
    })), cachedAt };
}
function presentSavedComparison(saved: CompareResponse): CompareResponse {
  const now = Date.now();
  return { ...saved,
    shops: saved.shops.map(shop => {
      const expired = !!shop.offerExpiryDate && Date.parse(shop.offerExpiryDate) <= now;
      const regular = positivePrice(shop.price);
      const effectivePrice = expired ? regular : positivePrice(shop.effectivePrice) ?? regular;
      const offerPrice = expired ? null : positivePrice(shop.offerPrice);
      return { ...shop, price: regular, effectivePrice, offerPrice,
        hasActiveOffer: !expired && shop.hasActiveOffer && offerPrice !== null,
        isSupplierCurrentPrice: !expired && shop.isSupplierCurrentPrice,
        priceTiers: shop.priceTiers.filter(tier => positivePrice(tier.price) !== null) };
    }),
    bundles: saved.bundles.filter(bundle => (!bundle.startDate || Date.parse(bundle.startDate) <= now)
      && (!bundle.endDate || Date.parse(bundle.endDate) >= now)),
  };
}

/** Compare is an explicit pricing consumer: online prices always come from the existing pricing API. */
export async function fetchProductComparison(productId: string): Promise<CompareResponse> {
  const replica = await getActiveListReplica();
  const context = catalogContext();
  const key = `product-extra:comparison:${productId}`;
  const assertCurrent = async () => {
    const active = catalogContext();
    if (await getActiveListReplica() !== replica || !context || active?.scope !== context.scope
      || active.generation !== context.generation || active.expiresAt <= Date.now()) throw new Error('Account or shop changed');
  };
  const checkDeletion = async () => {
    const entry = await localCatalogProduct(productId).catch(() => null);
    await assertCurrent();
    if (entry && !entry.product) {
      await replica.store.commit(replica.scope, { documents: [{ key, value: null }] }).catch(() => {});
      throw new Error('This product has been removed from the catalog.');
    }
  };
  await checkDeletion();
  const fallback = async () => {
    const saved = await replica.store.read(replica.scope, key).catch(() => null) as CompareResponse | null;
    await assertCurrent();
    if (saved?.product?.id === productId && Array.isArray(saved.shops) && Array.isArray(saved.bundles)
      && typeof saved.cachedAt === 'number' && Date.now() - saved.cachedAt >= 0 && Date.now() - saved.cachedAt <= MAX_SAVED_COMPARISON_AGE_MS) return presentSavedComparison(saved);
    return null;
  };
  if (!isProductNetworkAvailable()) {
    const saved = await fallback();
    if (saved) { recordProductUse(productId); return saved; }
    throw new Error('Connect to load current prices. No recent comparison is saved on this device.');
  }
  let response: CompareResponse;
  try { response = await requestProduct<CompareResponse>(`/products/${encodeURIComponent(productId)}/compare`); }
  catch (error: any) {
    await assertCurrent();
    const status = error?.response?.status || error?.status;
    if (!error?.silent && (!status || status >= 500 || [408, 429].includes(status))) {
      const saved = await fallback();
      if (saved) return saved;
    }
    throw apiError(error, 'Failed to load comparison');
  }
  await checkDeletion();
  if (response?.product?.id !== productId || !Array.isArray(response.shops) || !Array.isArray(response.bundles)) throw new Error('Invalid comparison response');
  const value = savedComparison(response);
  await replica.store.commit(replica.scope, { documents: [{ key, value }] }).catch(() => {});
  await assertCurrent();
  recordProductUse(productId);
  // Fresh responses are not labelled as an offline snapshot.
  return { ...presentSavedComparison(value), cachedAt: undefined };
}
