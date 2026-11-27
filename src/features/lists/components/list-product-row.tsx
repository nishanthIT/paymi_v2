import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { ProductImage } from '@/components/ui/product-image';
import { BorderRadius, Colors, Spacing, Typography } from '@/constants/theme';
import { SizeBadge } from '@/components/ui/size-badge';
import { formatSizeLabel } from '@/utils/pack-size';
import { formatProductPrice, positivePrice } from '@/utils/price';

import type { ListProduct } from '../types';
import { listPriceLabel } from '../pricing-state';
import { QuantityStepper } from './quantity-stepper';

interface ListProductRowProps {
  item: ListProduct;
  onQuantityChange?: (quantity: number) => void;
  onRemove?: () => void;
  onToggleUrgent?: () => void;
  onOpenDetails: () => void;
  onPreviewImage: (uri: string) => void;
}

/** Product row inside a list: image, price, quantity, remove — collected status is only tracked in Collect Mode. */
export const ListProductRow = React.memo(function ListProductRow({
  item,
  onQuantityChange,
  onRemove,
  onToggleUrgent,
  onOpenDetails,
  onPreviewImage,
}: ListProductRowProps) {
  const price = (item.hasActiveOffer ? positivePrice(item.offerPrice) : null) ?? positivePrice(item.lowestPrice);
  const originalPrice = positivePrice(item.originalPrice);
  const priceLabel = listPriceLabel(item);
  const isPending = item.id.startsWith('optimistic-');
  const shopName = item.shopName && item.shopName !== 'Unknown Shop' ? item.shopName : null;
  const sizeLabel = formatSizeLabel({
    title: item.productName,
    packetSize: item.packetSize,
    retailSize: item.retailSize,
  });

  return (
    <View style={[styles.card, isPending && styles.cardPending]}>
      <View style={styles.imageWrapper}>
        <ProductImage
          img={item.img}
          barcode={item.barcode}
          style={styles.image}
          onPreview={onPreviewImage}
          accessibilityLabel={`Preview image of ${item.productName}`}
        />
      </View>
      <View style={styles.body}>
        <Pressable
          onPress={onOpenDetails}
          disabled={isPending}
          accessibilityRole="button"
          accessibilityLabel={`View details for ${item.productName}`}
          style={({ pressed }) => [styles.productInfo, pressed && { opacity: 0.7 }]}
        >
          <Text style={styles.name} numberOfLines={2}>
            {item.productName}
          </Text>
          {(sizeLabel || priceLabel !== null || shopName || item.isFreeItem || item.bundlePromotionId || item.isUrgent) && (
            <View style={styles.badgeRow}>
              <SizeBadge label={sizeLabel} style={styles.sizeBadge} />
              {(priceLabel !== null || !!shopName) && (
                <Text style={styles.priceLine} numberOfLines={1}>
                  {priceLabel !== null && <Text style={styles.price}>{priceLabel}</Text>}
                  {!item.isFreeItem && item.hasActiveOffer && positivePrice(item.offerPrice) !== null && price !== null && originalPrice !== null && originalPrice > price && (
                    <Text style={styles.originalPrice}>{' '}{formatProductPrice(originalPrice)}</Text>
                  )}
                  {!!shopName && <Text style={styles.shop}>{priceLabel !== null ? ' · ' : ''}{shopName}</Text>}
                </Text>
              )}
              {item.isUrgent && (
                <View style={styles.urgentPill}>
                  <Ionicons name="alert-circle" size={10} color="#FFFFFF" />
                  <Text style={styles.urgentPillText}>URGENT</Text>
                </View>
              )}
              {item.isFreeItem ? (
                <View style={[styles.bundlePill, styles.freePill]}>
                  <Ionicons name="gift" size={10} color="#FFFFFF" />
                  <Text style={styles.bundlePillText}>FREE · Bundle</Text>
                </View>
              ) : item.bundlePromotionId ? (
                <View style={styles.bundlePill}>
                  <Ionicons name="gift-outline" size={10} color={Colors.light.primary} />
                  <Text style={[styles.bundlePillText, styles.bundlePillTextPrimary]}>
                    Bundle Offer{item.freeQuantity ? ` · +${item.freeQuantity} FREE` : ''}
                  </Text>
                </View>
              ) : null}
            </View>
          )}
        </Pressable>
        <View style={[styles.controls, !onQuantityChange && !onToggleUrgent && !onRemove && styles.readOnlyControls]}>
          {onQuantityChange && !isPending ? <QuantityStepper
            value={item.quantity}
            onChange={onQuantityChange}
            compact
          /> : <Text style={styles.shop}>Qty {item.quantity}</Text>}
          {onToggleUrgent && (
            <Pressable
              onPress={onToggleUrgent}
              disabled={isPending}
              accessibilityRole="button"
              accessibilityLabel={`${item.isUrgent ? 'Remove urgent flag from' : 'Mark urgent:'} ${item.productName}`}
              accessibilityState={{ disabled: isPending }}
              style={({ pressed }) => [styles.urgentButton, pressed && styles.removePressed]}
            >
              <Ionicons
                name={item.isUrgent ? 'alert-circle' : 'alert-circle-outline'}
                size={18}
                color={item.isUrgent ? Colors.light.error : Colors.light.textLight}
              />
            </Pressable>
          )}
          {onRemove && <Pressable
            onPress={onRemove}
            disabled={isPending}
            accessibilityRole="button"
            accessibilityLabel={`Remove ${item.productName}`}
            accessibilityState={{ disabled: isPending }}
            style={({ pressed }) => [styles.removeButton, pressed && styles.removePressed]}
          >
            <Ionicons name="trash-outline" size={16} color={Colors.light.textLight} />
          </Pressable>}
        </View>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: Spacing.sm,
    backgroundColor: Colors.light.backgroundCard,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.light.border,
    padding: Spacing.sm,
  },
  cardPending: {
    opacity: 0.6,
  },
  body: {
    flex: 1,
    minWidth: 0,
  },
  imageWrapper: {
    width: 64,
    height: 64,
    alignSelf: 'center',
    borderRadius: BorderRadius.md,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: Colors.light.border,
    overflow: 'hidden',
  },
  image: {
    width: '100%',
    height: '100%',
  },
  productInfo: {
    minWidth: 0,
    minHeight: 44,
    justifyContent: 'center',
    gap: 3,
  },
  name: {
    ...Typography.bodySmall,
    fontSize: 15,
    fontWeight: '600',
    color: Colors.light.text,
    flexShrink: 1,
  },
  sizeBadge: {
    maxWidth: '100%',
  },
  badgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexWrap: 'wrap',
    rowGap: 3,
  },
  bundlePill: {
    maxWidth: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    borderWidth: 1,
    borderColor: Colors.light.primary,
    borderRadius: BorderRadius.full,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  freePill: {
    backgroundColor: Colors.light.success,
    borderColor: Colors.light.success,
  },
  bundlePillText: {
    flexShrink: 1,
    fontSize: 9,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  bundlePillTextPrimary: {
    color: Colors.light.primary,
  },
  urgentPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: Colors.light.error,
    borderRadius: BorderRadius.full,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  urgentPillText: {
    fontSize: 9,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  priceLine: {
    flex: 1,
    minWidth: 120,
    ...Typography.bodySmall,
  },
  price: {
    ...Typography.bodySmall,
    fontWeight: '800',
    color: Colors.light.primary,
  },
  originalPrice: {
    ...Typography.caption,
    color: Colors.light.textLight,
    textDecorationLine: 'line-through',
  },
  shop: {
    ...Typography.caption,
    color: Colors.light.textLight,
    flexShrink: 1,
  },
  controls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    minHeight: 44,
  },
  readOnlyControls: {
    minHeight: 20,
  },
  removeButton: {
    width: 44,
    height: 44,
    borderRadius: BorderRadius.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  urgentButton: {
    width: 44,
    height: 44,
    borderRadius: BorderRadius.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  removePressed: {
    backgroundColor: Colors.light.backgroundSecondary,
  },
});
