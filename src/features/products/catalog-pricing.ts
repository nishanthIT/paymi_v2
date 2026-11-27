import type { CatalogProduct } from './catalog-model';
import { normalizeBarcode } from './barcode';
import { positivePrice } from '../../utils/price';

/** Re-evaluate dated prices at read time so an offline cache cannot prolong an expired offer. */
export function presentLocalProduct(input: CatalogProduct, barcode?: string, now = Date.now()): CatalogProduct {
  let shops = input.shops?.map((shop): Record<string, unknown> => {
    const raw = shop.priceInput as Record<string, any> | undefined;
    if (!raw) {
      const price = positivePrice(shop.effectivePrice) ?? positivePrice(shop.price);
      return { ...shop, price, effectivePrice: price, originalPrice: positivePrice(shop.originalPrice),
        offerPrice: positivePrice(shop.offerPrice), hasActiveOffer: !!shop.hasActiveOffer && positivePrice(shop.offerPrice) !== null };
    }
    const current = raw.offerPriceSource === 'SUPPLIER_SYNC_CURRENT' ? raw.current : null;
    const active = current && (!current.validFrom || Date.parse(current.validFrom) <= now)
      && (!current.validUntil || Date.parse(current.validUntil) > now);
    const regular = current ? positivePrice(current.regularPrice) : positivePrice(raw.price);
    const dated = positivePrice(raw.offerPrice) !== null && raw.offerExpiryDate && Date.parse(raw.offerExpiryDate) > now;
    const imported = raw.offerPriceSource === 'DHAMECHA_CURRENT' && Number(raw.offerPrice) > 0;
    const price = current ? (active ? positivePrice(current.effectivePrice) ?? regular : regular) : (dated || imported ? Number(raw.offerPrice) : regular);
    const offerPrice = current ? (active && positivePrice(current.promotionPrice) !== null ? positivePrice(current.promotionPrice) : null)
      : (dated || imported ? Number(raw.offerPrice) : null);
    return { ...shop, price, effectivePrice: price, originalPrice: regular, offerPrice,
      hasActiveOffer: Boolean(current ? active && offerPrice != null && regular != null && price != null && price < regular : dated || imported && raw.promotion && price != null && regular != null && price < regular),
      isSupplierCurrentPrice: Boolean(current ? active : imported),
      unitPrice: price == null ? null : price / (Number(raw.unitsPerPack) || 1) };
  });
  const matched = barcode ? input.packagingConfigurations?.find(row => row.caseBarcode && normalizeBarcode(row.caseBarcode) === normalizeBarcode(barcode)) : undefined;
  if (matched) shops = shops?.map(shop => {
    const tier = (shop.priceTiers as Record<string, any>[] | undefined)?.find(row => row.packagingId === matched.id && positivePrice(row.price) !== null);
    const selected: Record<string, unknown> | null = shop.packagingId === matched.id ? { ...shop, type: 'base' }
      : tier ? { ...tier, unitsPerPack: tier.quantity, unitPrice: Number(tier.price) / Number(tier.quantity), type: 'case_tier' } : null;
    return { ...shop, scannedPrice: selected, basePrice: shop.price,
      price: selected?.price ?? null, effectivePrice: selected?.price ?? null,
      originalPrice: selected && Object.hasOwn(selected, 'originalPrice') ? selected.originalPrice : selected?.price ?? null,
      offerPrice: selected?.offerPrice ?? null, hasActiveOffer: selected?.hasActiveOffer ?? false,
      isSupplierCurrentPrice: selected?.isSupplierCurrentPrice ?? false, unitPrice: selected?.unitPrice ?? null,
      unitsPerPack: matched.unitsPerCase, pricedUnitSize: matched.packageSize, packagingId: matched.id,
      availableForScannedPackaging: selected !== null };
  });
  const prices = shops?.filter(shop => !shop.outOfStock && shop.effectivePrice != null && Number(shop.effectivePrice) > 0).map(shop => Number(shop.effectivePrice)) ?? [];
  const product = { ...input, ...(shops && { shops, availableInShops: prices.length, lowestPrice: prices.length ? Math.min(...prices) : null }) };
  // Preserve reviewed packaging selection on a case scan, matching the existing API.
  if (matched) Object.assign(product, { matchedPackaging: matched, barcodeMatchType: 'case',
    caseBarcode: matched.caseBarcode, caseSize: String(matched.unitsPerCase), packetSize: matched.packageSize });
  return product;
}
