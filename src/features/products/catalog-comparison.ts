import type { CompareResponse, CompareShop, CompareBundle } from '../compare/types';
import type { CatalogProduct } from './catalog-model';
import { presentLocalProduct } from './catalog-pricing';

export function localComparison(input: CatalogProduct, now = Date.now()): CompareResponse | null {
  if (!Array.isArray(input.shops) || !Array.isArray(input.bundles)) return null;
  const product = presentLocalProduct(input, undefined, now);
  const shops = product.shops!.filter(row => !row.outOfStock && row.effectivePrice != null && Number(row.effectivePrice) > 0).map(row => ({
    ...row, productAtShopId: String(row.productAtShopId), shopId: String(row.shopId), shopName: String(row.name ?? row.shopName ?? ''),
    shopAddress: row.location ?? row.shopAddress ?? null, shopMobile: row.shopMobile ?? null,
    price: row.originalPrice ?? null, effectivePrice: Number(row.effectivePrice),
    priceTiers: row.priceTiers ?? [],
  })) as CompareShop[];
  const bundles = input.bundles.filter(row => row.isActive !== false
    && (!row.startDate || Date.parse(String(row.startDate)) <= now) && (!row.endDate || Date.parse(String(row.endDate)) >= now))
    .map(row => ({ ...row, shopName: shops.find(shop => shop.shopId === row.shopId)?.shopName ?? '',
      buyItems: row.buyItems ?? [], getItems: row.getItems ?? [] })) as unknown as CompareBundle[];
  return { success: true, product: { id: product.id, title: product.title, img: product.img, barcode: product.barcode ?? null,
    category: product.category ?? null, packetSize: product.packetSize ?? null, retailSize: product.retailSize ?? null, rrp: product.rrp ?? null }, shops, bundles,
    cachedAt: input.catalogSyncedAt };
}
