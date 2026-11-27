import type { CatalogProduct } from '../../products/catalog-model';
import type { BundleCheckResult, ListDetails, Product } from '../types';

/** Same cheapest available supplier and date bounds as the existing check endpoint. */
export async function localBundleCheck(product: CatalogProduct, detail: ListDetails | null,
  findProduct: (id: string) => Promise<Product | null>, now = Date.now()): Promise<BundleCheckResult | null> {
  // An ad-hoc barcode response is not a complete catalog record.
  if (!Array.isArray(product.shops) || !Array.isArray(product.bundles)) return null;
  const shops = product.shops.filter(shop => !shop.outOfStock && Number(shop.effectivePrice ?? shop.price) > 0)
    .sort((a, b) => Number(a.effectivePrice ?? a.price) - Number(b.effectivePrice ?? b.price));
  const shop = shops[0];
  if (!shop) return null;
  const quantity = detail?.products.filter(row => row.productId === product.id).reduce((total, row) => total + row.quantity, 0) || 0;
  const offers = [];
  for (const raw of product.bundles) {
    const bundle = raw as any;
    if (!bundle.isActive || bundle.shopId !== shop.shopId || (bundle.startDate && Date.parse(bundle.startDate) > now) || (bundle.endDate && Date.parse(bundle.endDate) < now)) continue;
    const buy = bundle.buyItems?.find((item: any) => item.productId === product.id);
    if (!buy) continue;
    const freeItems = [];
    for (const item of bundle.getItems || []) {
      const free = item.product || await findProduct(item.productId);
      freeItems.push({ productId: item.productId, productName: free?.title || item.productName || 'Free product', productImage: free?.img, freeQuantity: item.quantity });
    }
    const additionalNeeded = Math.max(0, buy.quantity - quantity);
    offers.push({ bundlePromotionId: bundle.id, name: bundle.name, description: bundle.description,
      promotionType: bundle.promotionType, buyQuantityRequired: buy.quantity, currentQuantityInList: quantity,
      additionalNeeded, isEligible: additionalNeeded === 0, freeItems,
      offerMessage: `${additionalNeeded ? `Add ${additionalNeeded} more to get` : 'You qualify! Get'} ${freeItems.map(item => `${item.freeQuantity}x ${item.productName}`).join(', ')} FREE!` });
  }
  return { productId: product.id, productAtShopId: String(shop.productAtShopId), productName: product.title,
    productImage: product.img, productBarcode: product.barcode, shopId: String(shop.shopId), shopName: String(shop.name || ''),
    price: Number(shop.effectivePrice ?? shop.price), originalPrice: Number(shop.originalPrice ?? shop.price),
    offerPrice: shop.offerPrice == null ? null : Number(shop.offerPrice), hasActiveOffer: !!shop.hasActiveOffer,
    availableInShops: shops.length, offers, hasOffers: !!offers.length, currentQuantityInList: quantity };
}
