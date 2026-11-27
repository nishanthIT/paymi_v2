import { Ionicons } from '@expo/vector-icons';
import React, { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';

import { ProductImage } from '@/components/ui/product-image';
import { BottomSheet } from '@/components/ui/bottom-sheet';
import { PrimaryButton } from '@/components/ui/primary-button';
import { SizeBadge } from '@/components/ui/size-badge';
import { BorderRadius, Colors, Spacing, Typography } from '@/constants/theme';
import { formatSizeLabel } from '@/utils/pack-size';
import { formatProductPrice, positivePrice } from '@/utils/price';

import { usePackOptions, usePriceTiers } from '../hooks/use-smart-add';
import type { PackOption, PriceTier, Product } from '../types';
import { QuantityStepper } from './quantity-stepper';

interface ProductSheetProps {
  product: Product | null;
  visible: boolean;
  onClose: () => void;
  /** Called with the chosen quantity. Sheet closes immediately (optimistic). */
  onAdd: (
    product: Product,
    quantity: number,
    options?: { isUrgent?: boolean; inHandStock?: number },
  ) => void;
  /** True when this product is already in the target list. */
  inList?: boolean;
}

/** Product details bottom sheet with quantity selection (default 1, min 1). */
export function ProductSheet({ product, visible, onClose, onAdd, inList }: ProductSheetProps) {
  const [quantity, setQuantity] = useState(1);
  const [selectedOptionId, setSelectedOptionId] = useState<string | null>(null);
  const [isUrgent, setIsUrgent] = useState(false);
  const [trackStock, setTrackStock] = useState(false);
  const [stockText, setStockText] = useState('');
  const [packOptionsFor, setPackOptionsFor] = useState<string | null>(null);
  const packOptionsOpen = visible && !!product && packOptionsFor === product.id;

  // Identity is enough to add. Fetch supplier/pack pricing only when the user
  // explicitly opens these options, never as a side effect of scanning.
  const packQuery = usePackOptions(packOptionsOpen ? product?.id : null);
  const packData = packOptionsOpen ? packQuery.data : undefined;
  const packOptions = useMemo(
    () => {
      const options = (packData?.hasOptions ? packData.options : []).map(option => ({ ...option,
        price: positivePrice(option.price), unitPrice: positivePrice(option.price) === null ? null : positivePrice(option.unitPrice) }));
      const prices = options.flatMap(option => option.unitPrice === null ? [] : [option.unitPrice]);
      const best = prices.length ? Math.min(...prices) : null;
      return options.map(option => ({ ...option, isBestValue: option.unitPrice !== null && option.unitPrice === best }))
        .sort((a, b) => (a.unitPrice ?? Infinity) - (b.unitPrice ?? Infinity));
    },
    [packData],
  );

  const tierQuery = usePriceTiers(packOptionsOpen ? product?.id : null);
  const tierData = packOptionsOpen ? tierQuery.data : undefined;
  const priceTiers = useMemo(
    () => (tierData?.hasTiers ? tierData.tiers : []).filter(tier => positivePrice(tier.price) !== null && positivePrice(tier.unitPrice) !== null),
    [tierData],
  );

  const resetKey = `${visible}:${product?.id}`;
  const [previousResetKey, setPreviousResetKey] = useState(resetKey);
  if (previousResetKey !== resetKey) {
    setPreviousResetKey(resetKey);
    setPackOptionsFor(null);
    if (visible) {
      setQuantity(1);
      setSelectedOptionId(null);
      setIsUrgent(false);
      setTrackStock(false);
      setStockText('');
    }
  }

  if (!product) return null;

  const sizeLabel = formatSizeLabel(product);

  const selectedOption =
    packOptions.find((o) => o.productId === (selectedOptionId ?? product.id)) ?? null;

  const stockQuantity = Number(stockText);
  const stockValid =
    !trackStock || (stockText.trim() !== '' && Number.isInteger(stockQuantity) && stockQuantity >= 0);

  const handleAdd = () => {
    const options = {
      isUrgent: isUrgent || undefined,
      inHandStock: trackStock && stockValid ? stockQuantity : undefined,
    };
    // When a different pack size was chosen, add that variant instead.
    if (selectedOption && !selectedOption.isCurrent) {
      onAdd(
        {
          id: selectedOption.productId,
          title: selectedOption.title,
          barcode: selectedOption.barcode,
          img: selectedOption.img,
          packetSize: selectedOption.packetSize,
          retailSize: selectedOption.retailSize,
          caseSize: selectedOption.caseSize,
          category: selectedOption.category,
          availableInShops: selectedOption.availableInShops,
          lowestPrice: selectedOption.price,
        },
        quantity,
        options,
      );
    } else {
      onAdd(product, quantity, options);
    }
  };

  const displayPrice = selectedOption && !selectedOption.isCurrent ? positivePrice(selectedOption.price)
    : positivePrice(selectedOption?.price) ?? positivePrice(tierData?.basePrice);
  const cachedPriceAt = packData?.cachedAt || tierData?.cachedAt;
  // Tiers only apply to the scanned product, not a swapped pack variant.
  const tiersApply = !selectedOption || selectedOption.isCurrent;
  const activeTier = tiersApply
    ? priceTiers.find((t) => t.quantity === quantity) ?? null
    : null;

  const singlePrice = positivePrice(tierData?.basePrice) ?? displayPrice;
  // Best value = lowest unit price among the packs that actually beat singles.
  const bestValueQuantity = priceTiers.reduce<PriceTier | null>((best, t) => {
    if (singlePrice != null && t.unitPrice >= singlePrice) return best;
    return !best || t.unitPrice < best.unitPrice ? t : best;
  }, null)?.quantity;

  return (
    <BottomSheet visible={visible} onClose={onClose} keyboardAware scrollable>
      <View style={styles.imageWrapper}>
        <ProductImage img={product.img} barcode={product.barcode} style={styles.image} />
      </View>

      <View style={styles.titleRow}>
        <Text style={styles.title}>{product.title}</Text>
        {!!sizeLabel && <SizeBadge label={sizeLabel} />}
      </View>

      <View style={styles.metaGrid}>
        {!!product.barcode && (
          <View style={styles.metaItem}>
            <Ionicons name="barcode-outline" size={16} color={Colors.light.textSecondary} />
            <Text style={styles.metaText}>{product.barcode}</Text>
          </View>
        )}
        {!!product.category && (
          <View style={styles.metaItem}>
            <Ionicons name="pricetag-outline" size={16} color={Colors.light.textSecondary} />
            <Text style={styles.metaText}>{product.category}</Text>
          </View>
        )}
      </View>

      {!packOptionsOpen && <Pressable accessibilityRole="button" accessibilityLabel="Pack options"
        style={styles.packOptionsButton} onPress={() => setPackOptionsFor(product.id)}>
        <Ionicons name="cube-outline" size={17} color={Colors.light.primary} />
        <Text style={styles.packOptionsButtonText}>Pack options</Text>
      </Pressable>}
      {packOptionsOpen && (packQuery.isFetching || tierQuery.isFetching) && !packData && !tierData && (
        <Text style={styles.packUnit}>Loading pack options…</Text>
      )}
      {packOptionsOpen && (packQuery.isError || tierQuery.isError) && (
        <Text style={styles.packUnit}>Couldn’t load all pack options. You can still add this product.</Text>
      )}
      {packOptionsOpen && packData && tierData && packOptions.length < 2 && !priceTiers.length && (
        <Text style={styles.packUnit}>No other pack options.</Text>
      )}

      {packOptions.length > 1 && (
        <View style={styles.packSection}>
          <Text style={styles.packTitle}>Pack sizes — best unit price wins</Text>
          {packOptions.map((option) => (
            <PackOptionRow
              key={option.productId}
              option={option}
              selected={(selectedOptionId ?? product.id) === option.productId}
              onSelect={() => setSelectedOptionId(option.productId)}
            />
          ))}
        </View>
      )}

      {tiersApply && priceTiers.length > 0 && (
        <View style={styles.packSection}>
          <Text style={styles.packTitle}>Pick your pack — buy more, pay less</Text>
          {singlePrice != null && (
            <TierRow
              label="Single"
              price={singlePrice}
              unitPrice={singlePrice}
              selected={!priceTiers.some((t) => t.quantity === quantity)}
              onSelect={() => setQuantity(1)}
            />
          )}
          {priceTiers.map((tier) => (
            <TierRow
              key={tier.quantity}
              label={`Pack of ${tier.quantity}`}
              price={tier.price}
              unitPrice={tier.unitPrice}
              savingsPerItem={
                singlePrice != null && singlePrice > tier.unitPrice
                  ? singlePrice - tier.unitPrice
                  : null
              }
              isBestValue={tier.quantity === bestValueQuantity}
              selected={quantity === tier.quantity}
              onSelect={() => setQuantity(tier.quantity)}
            />
          ))}
        </View>
      )}

      {!!cachedPriceAt && <Text style={{ color: Colors.light.textSecondary, fontSize: 12 }}>Saved prices · {new Date(cachedPriceAt).toLocaleTimeString()}</Text>}

      {activeTier ? (
        <View style={styles.priceRow}>
          <Text style={styles.priceLabel}>Deal price × {activeTier.quantity}</Text>
          <View style={styles.dealPriceCol}>
            <Text style={styles.price}>{formatProductPrice(activeTier.price)}</Text>
            {activeTier.savings != null && activeTier.savings > 0 && (
              <Text style={styles.dealSavings}>Save £{activeTier.savings.toFixed(2)}</Text>
            )}
          </View>
        </View>
      ) : displayPrice !== null ? (
        <View style={styles.priceRow}>
          <Text style={styles.priceLabel}>Best price</Text>
          <Text style={styles.price}>{formatProductPrice(displayPrice)}</Text>
        </View>
      ) : null}

      <View style={styles.quantityRow}>
        <Text style={styles.quantityLabel}>Quantity</Text>
        <QuantityStepper value={quantity} onChange={setQuantity} />
      </View>

      <View style={styles.toggleRow}>
        <View style={styles.toggleLabelWrap}>
          <Ionicons
            name={isUrgent ? 'alert-circle' : 'alert-circle-outline'}
            size={18}
            color={isUrgent ? Colors.light.error : Colors.light.textSecondary}
          />
          <Text style={styles.toggleLabel}>Is Urgent</Text>
        </View>
        <Switch
          value={isUrgent}
          onValueChange={setIsUrgent}
          trackColor={{ true: Colors.light.error }}
        />
      </View>

      <View style={styles.toggleRow}>
        <View style={styles.toggleLabelWrap}>
          <Ionicons name="file-tray-stacked-outline" size={18} color={Colors.light.textSecondary} />
          <Text style={styles.toggleLabel}>In-Hand Stock</Text>
        </View>
        <Switch
          value={trackStock}
          onValueChange={setTrackStock}
          trackColor={{ true: Colors.light.primary }}
        />
      </View>
      {trackStock && (
        <TextInput
          value={stockText}
          onChangeText={(text) => setStockText(text.replace(/[^0-9]/g, ''))}
          placeholder="Available quantity, e.g. 24"
          placeholderTextColor={Colors.light.textLight}
          style={styles.stockInput}
          keyboardType="number-pad"
          returnKeyType="done"
          autoFocus
        />
      )}

      {inList && (
        <View style={styles.inListNote}>
          <Ionicons name="information-circle" size={16} color={Colors.light.primary} />
          <Text style={styles.inListText}>Already in this list — quantity will be increased.</Text>
        </View>
      )}

      <View style={styles.actions}>
        <PrimaryButton
          title={inList ? 'Increase Quantity' : 'Add to List'}
          onPress={handleAdd}
          disabled={!stockValid}
        />
        <PrimaryButton title="Cancel" variant="ghost" onPress={onClose} />
      </View>
    </BottomSheet>
  );
}

function PackOptionRow({
  option,
  selected,
  onSelect,
}: {
  option: PackOption;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <Pressable
      onPress={onSelect}
      style={({ pressed }) => [
        styles.packRow,
        selected && styles.packRowSelected,
        pressed && { opacity: 0.9 },
      ]}
    >
      <Ionicons
        name={selected ? 'radio-button-on' : 'radio-button-off'}
        size={18}
        color={selected ? Colors.light.primary : Colors.light.textLight}
      />
      <View style={styles.packInfo}>
        <View style={styles.packLabelRow}>
          <Text style={styles.packLabel} numberOfLines={1}>
            {option.sizeLabel ?? option.title}
          </Text>
          {option.isBestValue && positivePrice(option.price) !== null && positivePrice(option.unitPrice) !== null && (
            <View style={styles.bestValuePill}>
              <Ionicons name="star" size={9} color="#FFFFFF" />
              <Text style={styles.bestValueText}>Best value</Text>
            </View>
          )}
        </View>
        {positivePrice(option.unitPrice) !== null && (
          <Text style={styles.packUnit}>{formatProductPrice(option.unitPrice)} each</Text>
        )}
      </View>
      <Text style={styles.packPrice}>
        {formatProductPrice(option.price)}
      </Text>
    </Pressable>
  );
}

function TierRow({
  label,
  price,
  unitPrice,
  savingsPerItem,
  isBestValue,
  selected,
  onSelect,
}: {
  label: string;
  price: number;
  unitPrice: number;
  savingsPerItem?: number | null;
  isBestValue?: boolean;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <Pressable
      onPress={onSelect}
      style={({ pressed }) => [
        styles.packRow,
        selected && styles.packRowSelected,
        pressed && { opacity: 0.9 },
      ]}
    >
      <Ionicons
        name={selected ? 'radio-button-on' : 'radio-button-off'}
        size={18}
        color={selected ? Colors.light.primary : Colors.light.textLight}
      />
      <View style={styles.packInfo}>
        <View style={styles.packLabelRow}>
          <Text style={styles.packLabel}>{label}</Text>
          {isBestValue && (
            <View style={styles.bestValuePill}>
              <Ionicons name="star" size={9} color="#FFFFFF" />
              <Text style={styles.bestValueText}>Best value</Text>
            </View>
          )}
        </View>
        <Text style={styles.packUnit}>£{unitPrice.toFixed(2)} each</Text>
        {savingsPerItem != null && savingsPerItem > 0.004 && (
          <Text style={styles.tierSavings}>
            Save £{savingsPerItem.toFixed(2)} per item
          </Text>
        )}
      </View>
      <Text style={styles.packPrice}>£{price.toFixed(2)}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  packOptionsButton: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, alignSelf: 'flex-start' },
  packOptionsButtonText: { color: Colors.light.primary, fontSize: 13, fontWeight: '600' },
  imageWrapper: {
    alignSelf: 'center',
    width: 140,
    height: 140,
    borderRadius: BorderRadius.lg,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: Colors.light.border,
    overflow: 'hidden',
    marginBottom: Spacing.md,
  },
  image: {
    width: '100%',
    height: '100%',
  },
  titleRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    marginBottom: Spacing.md,
  },
  title: {
    ...Typography.h4,
    color: Colors.light.text,
    textAlign: 'center',
    flexShrink: 1,
  },
  packSection: {
    gap: Spacing.xs,
    marginBottom: Spacing.md,
  },
  packTitle: {
    ...Typography.caption,
    fontWeight: '800',
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    color: Colors.light.textLight,
    marginBottom: 2,
  },
  packRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    borderWidth: 1,
    borderColor: Colors.light.border,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.sm,
    paddingVertical: Spacing.xs + 2,
    backgroundColor: Colors.light.backgroundCard,
  },
  packRowSelected: {
    borderColor: Colors.light.primary,
    backgroundColor: Colors.light.primaryLight,
  },
  packInfo: {
    flex: 1,
    gap: 1,
  },
  packLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  packLabel: {
    ...Typography.bodySmall,
    fontWeight: '700',
    color: Colors.light.text,
    flexShrink: 1,
  },
  bestValuePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: Colors.light.success,
    borderRadius: BorderRadius.full,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  bestValueText: {
    fontSize: 9,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  packUnit: {
    ...Typography.caption,
    color: Colors.light.textSecondary,
  },
  tierSavings: {
    ...Typography.caption,
    fontWeight: '700',
    color: Colors.light.success,
  },
  packPrice: {
    ...Typography.bodySmall,
    fontWeight: '800',
    color: Colors.light.primary,
  },
  metaGrid: {
    gap: Spacing.xs,
    marginBottom: Spacing.md,
  },
  metaItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
  },
  metaText: {
    ...Typography.bodySmall,
    color: Colors.light.textSecondary,
  },
  priceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: Colors.light.primaryLight,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    marginBottom: Spacing.md,
  },
  priceLabel: {
    ...Typography.bodySmall,
    color: Colors.light.textSecondary,
    fontWeight: '600',
  },
  price: {
    ...Typography.h4,
    color: Colors.light.primary,
  },
  dealPriceCol: {
    alignItems: 'flex-end',
  },
  dealSavings: {
    ...Typography.caption,
    fontWeight: '700',
    color: Colors.light.success,
  },
  quantityRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: Spacing.sm,
  },
  quantityLabel: {
    ...Typography.bodyBold,
    color: Colors.light.text,
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: Spacing.sm,
  },
  toggleLabelWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
  },
  toggleLabel: {
    ...Typography.bodyBold,
    color: Colors.light.text,
  },
  stockInput: {
    ...Typography.body,
    color: Colors.light.text,
    backgroundColor: Colors.light.backgroundCard,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.light.border,
    paddingHorizontal: Spacing.md,
    paddingVertical: 10,
    marginBottom: Spacing.sm,
  },
  inListNote: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: Spacing.xs,
  },
  inListText: {
    ...Typography.caption,
    color: Colors.light.primary,
    flexShrink: 1,
  },
  actions: {
    marginTop: Spacing.sm,
    gap: Spacing.xs,
  },
});
