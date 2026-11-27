import { positivePrice, formatProductPrice } from '@/utils/price';
import { awaitingShop, listPriceLabel, collectionShopName } from '@/features/lists/pricing-state';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import React, { memo, useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import Animated, {
  FadeIn,
  FadeOut,
  ZoomIn,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';

import { ProductImage } from '@/components/ui/product-image';
import { BorderRadius, Colors, Spacing, Typography } from '@/constants/theme';
import { SizeBadge } from '@/components/ui/size-badge';
import type { ListProduct } from '@/features/lists/types';
import { formatMoneyTyping } from '@/features/shop-tools/format';
import { formatSizeLabel } from '@/utils/pack-size';

import { collectionCategory } from '../model';

interface CollectProductCardProps {
  product: ListProduct;
  readOnly?: boolean;
  onToggle: (product: ListProduct) => void;
  onOpenDetails: (product: ListProduct) => void;
  onPreviewImage: (uri: string) => void;
  /** Resolves when the wrong-price report was accepted. */
  onSubmitPrice: (product: ListProduct, reportedPrice: number) => Promise<void>;
}

/** Compact collection row with on-demand details and price reporting. */
export const CollectProductCard = memo(function CollectProductCard({
  product,
  readOnly: requestedReadOnly = false,
  onToggle,
  onOpenDetails,
  onPreviewImage,
  onSubmitPrice,
}: CollectProductCardProps) {
  const readOnly = requestedReadOnly || product.id.startsWith('optimistic-');
  const [priceOpen, setPriceOpen] = useState(false);
  const [priceValue, setPriceValue] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [reported, setReported] = useState(false);

  const checkScale = useSharedValue(1);
  const checkStyle = useAnimatedStyle(() => ({
    transform: [{ scale: checkScale.get() }],
  }));

  const handleToggle = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    checkScale.set(withSpring(1.25, { damping: 12, stiffness: 300 }, () => {
      'worklet';
      checkScale.set(withTiming(1, { duration: 120 }));
    }));
    onToggle(product);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onToggle, product]);

  const handleSubmitPrice = useCallback(async () => {
    const parsed = Number(priceValue.replace(',', '.'));
    if (!parsed || parsed <= 0) return;
    setSubmitting(true);
    try {
      await onSubmitPrice(product, parsed);
      setReported(true);
      setPriceOpen(false);
      setPriceValue('');
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      setTimeout(() => setReported(false), 2600);
    } catch {
      // Errors surface via toast from the screen.
    } finally {
      setSubmitting(false);
    }
  }, [onSubmitPrice, priceValue, product]);

  const purchased = product.isPurchased;
  const amount = (product.hasActiveOffer ? positivePrice(product.offerPrice) : null) ?? positivePrice(product.lowestPrice);
  const price = listPriceLabel(product);
  const originalPrice =
    !product.isFreeItem && product.hasActiveOffer && amount !== null && (positivePrice(product.originalPrice) ?? 0) > amount ? formatProductPrice(product.originalPrice) : null;
  const aisle = product.aielNumber || product.locationCode;
  const category = collectionCategory(product.category);
  const sizeLabel = formatSizeLabel({
    title: product.productName,
    packetSize: product.packetSize,
    retailSize: product.retailSize,
  });
  const hasMetadata = !!(sizeLabel || category || aisle || product.isUrgent || product.isFreeItem);

  return (
    <Animated.View style={[styles.card, purchased && styles.cardPurchased]}>
      <View style={styles.body}>
        <View style={styles.imageWrap}>
          <ProductImage
            img={product.img}
            barcode={product.barcode}
            style={styles.image}
            onPreview={onPreviewImage}
            accessibilityLabel={`Preview image of ${product.productName}`}
          />
          {product.quantity > 1 && (
            <View style={styles.qtyBadge}>
              <Text style={styles.qtyBadgeText}>×{product.quantity}</Text>
            </View>
          )}
        </View>

        <Pressable
          style={({ pressed }) => [styles.info, pressed && { opacity: 0.7 }]}
          onPress={() => onOpenDetails(product)}
          disabled={product.id.startsWith('optimistic-')}
          accessibilityRole="button"
          accessibilityLabel={`View details for ${product.productName}`}
        >
          <Text
            style={[styles.name, purchased && styles.nameCollected]}
            numberOfLines={2}
          >
            {product.productName}
          </Text>
          {hasMetadata && <View style={styles.metaRow}>
            <SizeBadge label={sizeLabel} style={styles.sizeBadge} />
            {product.isUrgent && (
              <View style={styles.urgentPill}>
                <Ionicons name="alert-circle" size={10} color="#FFFFFF" />
                <Text style={styles.urgentPillText}>URGENT</Text>
              </View>
            )}
            {product.isFreeItem && (
              <View style={styles.freePill}>
                <Ionicons name="gift" size={10} color="#FFFFFF" />
                <Text style={styles.freePillText}>FREE</Text>
              </View>
            )}
            {!!aisle && (
              <View style={[styles.metaPill, styles.aislePill]}>
                <Ionicons name="location" size={11} color={Colors.light.primary} />
                <Text style={[styles.metaText, styles.aisleText]} numberOfLines={1}>Aisle {aisle}</Text>
              </View>
            )}
            {!!category && <Text style={[styles.metaText, styles.category]} numberOfLines={1}>{category}</Text>}
          </View>}
          {(price !== null || !!product.shopName) && <View style={styles.priceRow}>
            {!!price && <Text style={styles.price}>{price}</Text>}
            {!!originalPrice && <Text style={styles.priceOriginal}>{originalPrice}</Text>}
            {!!product.shopName && (
              <Text style={styles.shopName} numberOfLines={1}>
                · {collectionShopName(product)}
              </Text>
            )}
          </View>}
        </Pressable>

        <View style={styles.actions}>
          <Pressable onPress={handleToggle} disabled={readOnly} accessibilityRole="checkbox"
            accessibilityLabel={`Collected ${product.productName}`} accessibilityState={{ checked: purchased, disabled: readOnly }} style={styles.checkTouch}>
            <Animated.View
              style={[styles.checkbox, purchased && styles.checkboxChecked, checkStyle]}
            >
              {purchased && <Ionicons name="checkmark" size={18} color="#FFFFFF" />}
            </Animated.View>
          </Pressable>
          {!product.id.startsWith('optimistic-') && !awaitingShop(product) && !purchased && !priceOpen && !reported && (
            <Pressable
              style={({ pressed }) => [styles.reportTouch, pressed && styles.reportPressed]}
              onPress={() => setPriceOpen(true)}
              accessibilityRole="button"
              accessibilityLabel={`Report price for ${product.productName}`}
              accessibilityHint="Opens the price correction form"
            >
              <Ionicons name="create-outline" size={19} color={Colors.light.textSecondary} />
            </Pressable>
          )}
        </View>
      </View>

      {reported && (
        <Animated.View entering={ZoomIn.duration(250)} exiting={FadeOut} style={styles.reportedRow}>
          <Ionicons name="checkmark-circle" size={15} color={Colors.light.success} />
          <Text style={styles.reportedText}>Price reported — thanks for helping!</Text>
        </Animated.View>
      )}

      {priceOpen && (
        <Animated.View entering={FadeIn.duration(180)} style={styles.priceForm}>
          <View style={styles.priceInputWrap}>
            <Text style={styles.currency}>£</Text>
            <TextInput
              style={styles.priceInput}
              value={priceValue}
              onChangeText={(text) => setPriceValue(formatMoneyTyping(text))}
              placeholder="Correct price"
              placeholderTextColor={Colors.light.textLight}
              keyboardType="decimal-pad"
              autoFocus
              maxLength={8}
            />
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Submit price report"
            style={[styles.priceSubmit, (!priceValue || submitting) && styles.priceSubmitDisabled]}
            disabled={!priceValue || submitting}
            onPress={handleSubmitPrice}
          >
            {submitting ? (
              <ActivityIndicator size="small" color="#FFFFFF" />
            ) : (
              <Text style={styles.priceSubmitText}>Report</Text>
            )}
          </Pressable>
          <Pressable
            style={styles.reportTouch}
            accessibilityRole="button"
            accessibilityLabel="Cancel price report"
            onPress={() => {
              setPriceOpen(false);
              setPriceValue('');
            }}
          >
            <Ionicons name="close" size={18} color={Colors.light.textSecondary} />
          </Pressable>
        </Animated.View>
      )}
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  card: {
    backgroundColor: Colors.light.backgroundCard,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.light.border,
    marginHorizontal: Spacing.md,
    marginBottom: Spacing.xs + 2,
    overflow: 'hidden',
  },
  cardPurchased: {
    opacity: 0.55,
  },
  body: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    padding: Spacing.sm + 2,
  },
  imageWrap: {
    width: 48,
    height: 48,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.light.backgroundSecondary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  image: {
    width: 44,
    height: 44,
  },
  qtyBadge: {
    position: 'absolute',
    top: -6,
    right: -6,
    backgroundColor: Colors.light.primary,
    borderRadius: BorderRadius.full,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  qtyBadgeText: {
    ...Typography.caption,
    fontSize: 11,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  info: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  name: {
    ...Typography.bodyBold,
    fontSize: 15,
    lineHeight: 20,
    color: Colors.light.text,
  },
  nameCollected: {
    textDecorationLine: 'line-through',
    color: Colors.light.textSecondary,
  },
  metaRow: {
    flexDirection: 'row',
    gap: 6,
    flexWrap: 'wrap',
    alignItems: 'center',
    rowGap: 3,
  },
  sizeBadge: {
    maxWidth: '100%',
  },
  category: {
    flexShrink: 1,
    maxWidth: '100%',
  },
  freePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: Colors.light.success,
    borderRadius: BorderRadius.full,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  freePillText: {
    fontSize: 9,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  urgentPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: Colors.light.error,
    borderRadius: BorderRadius.full,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  urgentPillText: {
    fontSize: 9,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  metaPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: Colors.light.backgroundSecondary,
    borderRadius: BorderRadius.full,
    paddingHorizontal: 8,
    paddingVertical: 2,
    maxWidth: 160,
    flexShrink: 1,
  },
  aislePill: {
    backgroundColor: Colors.light.primaryLight,
  },
  metaText: {
    ...Typography.caption,
    fontSize: 11,
    flexShrink: 1,
    color: Colors.light.textSecondary,
  },
  aisleText: {
    color: Colors.light.primary,
    fontWeight: '700',
  },
  priceRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    rowGap: 0,
  },
  price: {
    ...Typography.bodyBold,
    fontSize: 15,
    lineHeight: 20,
    color: Colors.light.primary,
  },
  priceOriginal: {
    ...Typography.bodySmall,
    color: Colors.light.textLight,
    textDecorationLine: 'line-through',
  },
  shopName: {
    ...Typography.caption,
    color: Colors.light.textLight,
    flexShrink: 1,
  },
  actions: {
    alignItems: 'center',
    justifyContent: 'center',
    width: 44,
  },
  checkTouch: {
    width: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkbox: {
    width: 28,
    height: 28,
    borderRadius: BorderRadius.full,
    borderWidth: 2,
    borderColor: Colors.light.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: Colors.light.background,
  },
  checkboxChecked: {
    backgroundColor: Colors.light.success,
    borderColor: Colors.light.success,
  },
  reportTouch: {
    width: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: BorderRadius.sm,
  },
  reportPressed: {
    backgroundColor: Colors.light.backgroundSecondary,
  },
  reportedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: Spacing.md,
    paddingBottom: Spacing.sm + 2,
  },
  reportedText: {
    ...Typography.caption,
    color: Colors.light.success,
    fontWeight: '600',
  },
  priceForm: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    paddingHorizontal: Spacing.md,
    paddingBottom: Spacing.md,
  },
  priceInputWrap: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: Colors.light.backgroundSecondary,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.light.border,
    paddingHorizontal: Spacing.sm + 2,
  },
  currency: {
    ...Typography.bodyBold,
    color: Colors.light.textSecondary,
  },
  priceInput: {
    flex: 1,
    paddingVertical: 8,
    ...Typography.body,
    color: Colors.light.text,
  },
  priceSubmit: {
    backgroundColor: Colors.light.primary,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    minHeight: 44,
    minWidth: 76,
    alignItems: 'center',
    justifyContent: 'center',
  },
  priceSubmitDisabled: {
    opacity: 0.5,
  },
  priceSubmitText: {
    ...Typography.bodyBold,
    fontSize: 14,
    color: '#FFFFFF',
  },
});
