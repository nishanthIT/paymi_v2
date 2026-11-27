import type { ListProduct } from './types';
import { formatProductPrice, positivePrice } from '../../utils/price';

/** An unassigned local addition has not received the backend's pricing decision. */
export function awaitingShop(product: Pick<ListProduct, 'productAtShopId' | 'shopId'>): boolean {
  return !product.productAtShopId && !product.shopId;
}
export function listPriceLabel(product: ListProduct): string | null {
  if (product.isFreeItem) return 'Free';
  if (awaitingShop(product)) return null;
  return formatProductPrice((product.hasActiveOffer ? positivePrice(product.offerPrice) : null) ?? positivePrice(product.lowestPrice));
}
export function collectionShopName(product: Pick<ListProduct, 'shopName'>): string {
  return !product.shopName || /^unknown shop$/i.test(product.shopName) ? 'Other items' : product.shopName;
}
