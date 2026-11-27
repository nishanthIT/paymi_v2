import { parsePackSize } from '../../../utils/pack-size';
import type { CatalogProduct } from '../../products/catalog-model';
import type { PackOptionsResult, PriceTiersResult } from '../types';

const money = (number: number) => Math.round(number * 100) / 100;
const pricedShops = (product: CatalogProduct) => product.shops?.filter(shop => !shop.outOfStock && shop.price != null && Number.isFinite(Number(shop.price))) || [];
const units = (shop: Record<string, unknown>) => Number(shop.unitsPerPack) || 1;
const bestShop = (product: CatalogProduct) => pricedShops(product).sort((a, b) => Number(a.price) / units(a) - Number(b.price) / units(b))[0];
const UNIT_FACTORS: Record<string, { family: string; factor: number }> = {
  ml: { family: 'vol', factor: 1 }, cl: { family: 'vol', factor: 10 }, l: { family: 'vol', factor: 1000 },
  ltr: { family: 'vol', factor: 1000 }, litre: { family: 'vol', factor: 1000 }, litres: { family: 'vol', factor: 1000 },
  g: { family: 'wt', factor: 1 }, gm: { family: 'wt', factor: 1 }, kg: { family: 'wt', factor: 1000 }, oz: { family: 'wt', factor: 28.35 },
};
/** Catalog feed prices are already evaluated for expiry by presentLocalProduct. */
export function localPriceTiers(product: CatalogProduct): PriceTiersResult | null {
  if (!Array.isArray(product.shops)) return null;
  const shop = bestShop(product);
  if (!shop) return { productId: product.id, shopName: null, basePrice: null, tiers: [], hasTiers: false };
  if (!Array.isArray(shop.priceTiers)) return null;
  const basePrice = Number(shop.price);
  const tiers = (shop.priceTiers as Record<string, any>[]).map(tier => {
    const price = money(Number(tier.price));
    const unitsIncluded = tier.packagingId || tier.quantityBasis === 'RETAIL_UNITS' ? Number(tier.quantity) : Number(tier.quantity) * units(shop);
    return { ...tier, quantity: Number(tier.quantity), price, unitsIncluded,
      unitPrice: money(price / unitsIncluded), savings: basePrice > 0 ? Math.max(0, money(basePrice / units(shop) * unitsIncluded - price)) : null };
  }).sort((a,b) => a.quantity - b.quantity);
  return { productId: product.id, shopName: typeof shop.name === 'string' ? shop.name : null, basePrice: money(basePrice), tiers, hasTiers: !!tiers.length };
}
export function localPackOptions(product: CatalogProduct, siblings: CatalogProduct[]): PackOptionsResult | null {
  if (!Array.isArray(product.shops)) return null;
  const options = [...new Map([product, ...siblings].filter(row => row.title.trim().toLowerCase() === product.title.trim().toLowerCase()).map(row => [row.id, row])).values()].map(variant => {
    const best = bestShop(variant);
    const pack = parsePackSize(variant);
    const count = pack.count * (best ? units(best) : 1);
    const measure = pack.sizeText?.match(/^(\d+(?:\.\d+)?)(ml|cl|ltr|l|litre|litres|g|gm|kg|oz)$/i);
    const factor = measure ? UNIT_FACTORS[measure[2].toLowerCase()] : null;
    const normalized = measure && factor ? Number(measure[1]) * factor.factor : 1;
    return { productId: variant.id, title: variant.title, barcode: variant.barcode, img: variant.img,
      packetSize: variant.packetSize, retailSize: variant.retailSize, caseSize: variant.caseSize, category: variant.category,
      availableInShops: pricedShops(variant).length, price: best ? Number(best.price) : null,
      originalPrice: best?.originalPrice == null ? null : Number(best.originalPrice), hasActiveOffer: !!best?.hasActiveOffer,
      packCount: count, sizeText: pack.sizeText, sizeLabel: pack.sizeText ? `${count} × ${pack.sizeText}` : null,
      unitPrice: best ? Number(best.price) / count : null, isCurrent: variant.id === product.id, isBestValue: false,
      family: factor?.family || null, normalizedCost: best ? Number(best.price) / (count * normalized) : null };
  }).filter(option => option.price != null || option.isCurrent);
  const current = options.find(option => option.isCurrent);
  const comparable = options.filter(option => option.normalizedCost != null && (!current || current.family === option.family));
  if (comparable.length > 1) comparable.reduce((best, item) => item.normalizedCost! < best.normalizedCost! ? item : best).isBestValue = true;
  return { productId: product.id, options: options.map(({ family: _family, normalizedCost: _cost, ...option }) => option).sort((a,b) => a.packCount - b.packCount), hasOptions: options.length > 1 };
}
