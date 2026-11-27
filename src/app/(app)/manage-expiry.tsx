import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { Ionicons } from '@expo/vector-icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import React, { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  AppState,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { ProductImage } from '@/components/ui/product-image';
import { BottomSheet } from '@/components/ui/bottom-sheet';
import { PrimaryButton } from '@/components/ui/primary-button';
import { TextField } from '@/components/ui/text-field';
import { useToast } from '@/components/ui/toast';
import { BorderRadius, Colors, Spacing, Typography } from '@/constants/theme';
import { usePullToRefresh } from '@/hooks/use-query-refresh';
import {
  addExpiryProduct,
  createExpiryCategory,
  deleteExpiryCategory,
  deleteExpiryProduct,
  expiryKeys,
  fetchExpiryCategories,
  fetchExpiryNotifications,
  fetchExpiryProducts,
  searchExpiryProducts,
  updateExpiryCategory,
  updateExpiryProduct,
  type ExpiryCategory,
  type ExpiryProduct,
  type ExpirySearchProduct,
  type ExpiryStatus,
} from '@/features/expiry/api';
import { subscribeExpiryScan } from '@/features/expiry/scan-bridge';
import { ExpiryFiltersBar } from '@/features/expiry/components/expiry-filters';
import {
  DEFAULT_EXPIRY_FILTERS,
  filterExpiryProducts,
  getExpiryCounts,
  getExpiryFacets,
  getExpiryStatus,
  getLocalDay,
  indexExpiryProducts,
  type ExpiryFilters,
  type ExpiryScope,
} from '@/features/expiry/filters';
import { DateTimeField } from '@/features/shop-tools/components/date-time-field';
import { EmptyState } from '@/features/shop-tools/components/empty-state';
import { Fab, RecordCard, StatusPill } from '@/features/shop-tools/components/primitives';
import { SegmentedTabs } from '@/features/shop-tools/components/segmented-tabs';
import { ListSkeleton } from '@/features/shop-tools/components/stat-card';
import { ToolScreen } from '@/features/shop-tools/components/tool-screen';
import { formatDate, toDateParam } from '@/features/shop-tools/format';

type Tab = 'all' | 'expiring-soon' | 'expired' | 'disposed' | 'categories';

/** Covers the sheet close (180ms) and native modal dismiss animations. */
const MODAL_SWAP_DELAY_MS = 450;

const statusColor: Record<ExpiryStatus, string> = {
  OK: Colors.light.success,
  NOTICE: Colors.light.primary,
  WARNING: Colors.light.warning,
  CRITICAL: Colors.light.error,
  EXPIRED: Colors.light.error,
  DISPOSED: Colors.light.textLight,
};

/** Expiry date tracking with reminder categories and dispose flow. */
export default function ManageExpiryScreen() {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const router = useRouter();

  const [tab, setTab] = useState<Tab>('all');
  const [filters, setFilters] = useState<ExpiryFilters>(DEFAULT_EXPIRY_FILTERS);
  const deferredSearch = useDeferredValue(filters.search);
  const [today, setToday] = useState(() => getLocalDay());
  const [showAdd, setShowAdd] = useState(false);
  const [scanned, setScanned] = useState<ExpirySearchProduct | null>(null);
  const [editing, setEditing] = useState<ExpiryProduct | null>(null);
  const [showNotifications, setShowNotifications] = useState(false);

  // Keep calendar-day filters correct across midnight and when resuming the app.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const refreshDay = () => {
      clearTimeout(timer);
      setToday(getLocalDay());
      const midnight = new Date();
      midnight.setHours(24, 0, 0, 0);
      timer = setTimeout(refreshDay, midnight.getTime() - Date.now() + 50);
    };
    refreshDay();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') refreshDay();
    });
    return () => {
      clearTimeout(timer);
      subscription.remove();
    };
  }, []);

  // Reopen the add sheet with the scanned product once the scanner hands it back.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeExpiryScan((product) => {
      setScanned(product);
      // iOS can't present the sheet while the scanner modal is still dismissing.
      timer = setTimeout(() => setShowAdd(true), MODAL_SWAP_DELAY_MS);
    });
    return () => {
      unsubscribe();
      clearTimeout(timer);
    };
  }, []);

  const scope: ExpiryScope = tab === 'categories' || tab === 'all' ? 'active' : tab;
  const list = useQuery({
    queryKey: expiryKeys.list('all'),
    queryFn: () => fetchExpiryProducts('all'),
    staleTime: 30_000,
  });
  const notifications = useQuery({
    queryKey: expiryKeys.notifications,
    queryFn: fetchExpiryNotifications,
    staleTime: 60_000,
  });
  const categories = useQuery({
    queryKey: expiryKeys.categories,
    queryFn: fetchExpiryCategories,
    staleTime: 60_000,
  });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['expiry'] });
  };
  const { refetch: refetchList } = list;
  const { refetch: refetchNotifications } = notifications;
  const refetchListAndAlerts = useCallback(
    () => Promise.all([refetchList(), refetchNotifications()]),
    [refetchList, refetchNotifications],
  );
  const listRefresh = usePullToRefresh(
    refetchListAndAlerts,
    list.fetchStatus === 'paused' || notifications.fetchStatus === 'paused' ? 'paused' : 'idle',
  );
  const update = useMutation({
    mutationFn: ({ id, input }: { id: string; input: Parameters<typeof updateExpiryProduct>[1] }) =>
      updateExpiryProduct(id, input),
    onSettled: invalidate,
  });
  const remove = useMutation({ mutationFn: deleteExpiryProduct, onSettled: invalidate });

  const indexed = useMemo(() => indexExpiryProducts(list.data?.products ?? []), [list.data?.products]);
  const counts = useMemo(() => getExpiryCounts(indexed, today), [indexed, today]);
  const facets = useMemo(
    () => getExpiryFacets(indexed, scope, today),
    [indexed, scope, today],
  );
  const { category, datePreset, startDate, endDate, sort } = filters;
  const visible = useMemo(
    () => filterExpiryProducts(indexed, {
      search: deferredSearch, category, datePreset, startDate, endDate, sort,
    }, scope, today),
    [indexed, deferredSearch, category, datePreset, startDate, endDate, sort, scope, today],
  );
  const totalCount = scope === 'disposed' ? counts.disposed
    : scope === 'expired' ? counts.expired
      : scope === 'expiring-soon' ? counts.expiringSoon : counts.all;
  const hasFilters = filters.search.trim().length > 0
    || filters.category !== null || filters.datePreset !== 'all' || filters.sort !== 'nearest'
    || tab !== 'all';

  const clearFilters = () => {
    setFilters(DEFAULT_EXPIRY_FILTERS);
    setTab('all');
  };
  const changeFilters = (next: ExpiryFilters) => {
    // A selected date range replaces the narrower Expiring/Expired shortcut.
    if (next.datePreset !== filters.datePreset && scope !== 'disposed') {
      setTab('all');
    }
    setFilters(next);
  };
  const changeTab = (next: Tab) => {
    setTab(next);
    if (next !== 'categories') {
      setFilters((current) => ({ ...current, datePreset: 'all' }));
    }
  };

  const { mutate: updateProduct } = update;
  const { mutate: removeProduct } = remove;
  const toggleDisposed = useCallback((product: ExpiryProduct) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    updateProduct(
      { id: product.id, input: { isDisposed: !product.isDisposed } },
      {
        onSuccess: () =>
          showToast(product.isDisposed ? 'Restored to tracking' : 'Marked as disposed', 'success'),
        onError: (error: any) => showToast(error?.message ?? 'Could not update', 'error'),
      },
    );
  }, [updateProduct, showToast]);

  const handleDelete = useCallback((product: ExpiryProduct) => {
    Alert.alert('Remove from tracking', `Stop tracking ${product.productName}?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: () =>
          removeProduct(product.id, {
            onSuccess: () => showToast('Removed from tracking', 'success'),
            onError: (error: any) => showToast(error?.message ?? 'Could not remove', 'error'),
          }),
      },
    ]);
  }, [removeProduct, showToast]);

  const renderProduct = useCallback(({ item }: { item: ExpiryProduct }) => (
    <ExpiryRow
      product={item}
      today={today}
      onEdit={setEditing}
      onToggleDisposed={toggleDisposed}
      onDelete={handleDelete}
    />
  ), [today, toggleDisposed, handleDelete]);

  const notificationCount = notifications.data?.length ?? 0;

  return (
    <ToolScreen
      title="Manage Expiry"
      subtitle="Track dates before they cost you"
      rightIcon={notificationCount > 0 ? 'notifications' : 'notifications-outline'}
      onRightPress={() => setShowNotifications(true)}
    >
      <View style={styles.tabs}>
        <SegmentedTabs<Tab>
          options={[
            { value: 'all', label: 'Active', count: counts?.all },
            { value: 'expiring-soon', label: 'Expiring', count: counts?.expiringSoon },
            { value: 'expired', label: 'Expired', count: counts?.expired },
            { value: 'disposed', label: 'Disposed', count: counts?.disposed },
            { value: 'categories', label: 'Reminders' },
          ]}
          value={tab}
          onChange={changeTab}
        />
      </View>

      {tab === 'categories' ? (
        <CategoriesTab categories={categories} />
      ) : (
        <>
          <ExpiryFiltersBar
            filters={filters}
            onChange={changeFilters}
            onReset={clearFilters}
            facets={facets}
            resultCount={visible.length}
            totalCount={totalCount}
            loading={list.isLoading || deferredSearch !== filters.search}
            hasFilters={hasFilters}
          />
          {list.isLoading ? (
            <ListSkeleton rows={6} height={88} />
          ) : (
            <FlatList
              data={visible}
              keyExtractor={(item) => item.id}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="on-drag"
              initialNumToRender={12}
              maxToRenderPerBatch={12}
              windowSize={7}
              contentContainerStyle={styles.listContent}
              refreshControl={
                <RefreshControl
                  refreshing={listRefresh.refreshing}
                  onRefresh={listRefresh.onRefresh}
                  tintColor={Colors.light.primary}
                />
              }
              renderItem={renderProduct}
              ListEmptyComponent={
                <EmptyState
                  icon="calendar-outline"
                  title={list.isError ? 'Could not load products' : hasFilters ? 'No matching products' : 'Nothing here'}
                  subtitle={list.isError ? 'Pull down to try again.' : hasFilters
                    ? 'Try another search or clear your filters to see more products.'
                    : 'Add products with their expiry dates to get reminders before they expire.'}
                />
              }
            />
          )}
          <Fab label="Track Product" onPress={() => setShowAdd(true)} />
        </>
      )}

      <AddExpirySheet
        visible={showAdd}
        onClose={() => {
          setShowAdd(false);
          setScanned(null);
        }}
        categories={categories.data ?? []}
        initialProduct={scanned}
        onScan={() => {
          // The sheet modal must be fully gone before the scanner modal can present; the bridge reopens it.
          setShowAdd(false);
          setScanned(null);
          setTimeout(
            () => router.push({ pathname: '/(app)/scanner', params: { intent: 'expiry' } }),
            MODAL_SWAP_DELAY_MS,
          );
        }}
        onSaved={() => {
          setShowAdd(false);
          setScanned(null);
          invalidate();
        }}
      />

      <EditExpirySheet
        product={editing}
        onClose={() => setEditing(null)}
        saving={update.isPending}
        onSave={(input) => {
          if (!editing) return;
          update.mutate(
            { id: editing.id, input },
            {
              onSuccess: () => {
                setEditing(null);
                showToast('Updated', 'success');
              },
              onError: (error: any) => showToast(error?.message ?? 'Could not update', 'error'),
            },
          );
        }}
      />

      <BottomSheet visible={showNotifications} onClose={() => setShowNotifications(false)}>
        <View style={styles.sheetContent}>
          <Text style={styles.sheetTitle}>Expiry Alerts</Text>
          {notificationCount === 0 ? (
            <Text style={styles.emptyNote}>No alerts right now — you&apos;re all caught up.</Text>
          ) : (
            <ScrollView style={styles.notifScroll}>
              {(notifications.data ?? []).map((n) => (
                <View key={n.id} style={styles.notifRow}>
                  <View
                    style={[
                      styles.notifDot,
                      {
                        backgroundColor:
                          n.priority === 'critical'
                            ? Colors.light.error
                            : n.priority === 'high'
                              ? Colors.light.warning
                              : Colors.light.primary,
                      },
                    ]}
                  />
                  <View style={styles.flex1}>
                    <Text style={styles.notifMessage}>{n.message}</Text>
                    <Text style={styles.notifMeta}>
                      Qty {n.quantity} · Expires {formatDate(n.expiryDate)}
                    </Text>
                  </View>
                </View>
              ))}
            </ScrollView>
          )}
        </View>
      </BottomSheet>
    </ToolScreen>
  );
}

const ExpiryRow = React.memo(function ExpiryRow({
  product,
  today,
  onEdit,
  onToggleDisposed,
  onDelete,
}: {
  product: ExpiryProduct;
  today: number;
  onEdit: (product: ExpiryProduct) => void;
  onToggleDisposed: (product: ExpiryProduct) => void;
  onDelete: (product: ExpiryProduct) => void;
}) {
  const { daysUntilExpiry, status } = getExpiryStatus(product, today);
  const daysLabel = product.isDisposed
    ? 'Disposed'
    : daysUntilExpiry == null
      ? 'Date unavailable'
      : daysUntilExpiry < 0
        ? `Expired ${Math.abs(daysUntilExpiry)}d ago`
        : daysUntilExpiry === 0
          ? 'Expires today'
          : `${daysUntilExpiry}d left`;
  // Expiry is a calendar date, not a timestamp: display without a UTC/local shift.
  const expiryLabel = daysUntilExpiry == null ? 'Date unavailable'
    : formatDate(new Date(`${product.expiryDate.slice(0, 10)}T12:00:00`));

  return (
    <RecordCard onPress={() => onEdit(product)} onLongPress={() => onDelete(product)}>
      <View style={styles.expiryRow}>
        <ProductImage img={product.productImage} barcode={product.productBarcode} style={styles.productThumb} />
        <View style={styles.flex1}>
          <Text style={styles.recordTitle} numberOfLines={2}>
            {product.productName}
          </Text>
          <Text style={styles.recordMeta}>
            Qty {product.quantity} · {expiryLabel}
            {product.batchNumber ? ` · Batch ${product.batchNumber}` : ''}
          </Text>
          {!!product.productBarcode && <Text style={styles.recordMeta}>{product.productBarcode}</Text>}
          {!!(product.productCategory || product.categoryName) && (
            <Text style={styles.categoryTag} numberOfLines={1}>
              {[product.productCategory, product.categoryName].filter(Boolean).join(' · ')}
            </Text>
          )}
          {product.isDisposed && !!product.disposedAt && (
            <Text style={styles.recordMeta}>Disposed {formatDate(product.disposedAt)}</Text>
          )}
        </View>
      </View>
      <View style={styles.expiryRight}>
        <StatusPill label={daysLabel} color={daysUntilExpiry == null ? Colors.light.textLight : statusColor[status]} />
        <Pressable
          onPress={(event) => { event.stopPropagation(); onToggleDisposed(product); }}
          accessibilityRole="button"
          accessibilityLabel={`${product.isDisposed ? 'Restore' : 'Dispose'} ${product.productName}`}
          style={styles.disposeButton}
        >
          <Ionicons
            name={product.isDisposed ? 'refresh-outline' : 'trash-outline'}
            size={18}
            color={product.isDisposed ? Colors.light.primary : Colors.light.error}
          />
          <Text
            style={[
              styles.disposeText,
              { color: product.isDisposed ? Colors.light.primary : Colors.light.error },
            ]}
          >
            {product.isDisposed ? 'Restore' : 'Dispose'}
          </Text>
        </Pressable>
      </View>
    </RecordCard>
  );
});

function AddExpirySheet({
  visible,
  onClose,
  categories,
  initialProduct,
  onScan,
  onSaved,
}: {
  visible: boolean;
  onClose: () => void;
  categories: ExpiryCategory[];
  initialProduct?: ExpirySearchProduct | null;
  onScan: () => void;
  onSaved: () => void;
}) {
  const { showToast } = useToast();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<ExpirySearchProduct | null>(null);
  const [expiryDate, setExpiryDate] = useState<Date | null>(null);
  const [quantityText, setQuantityText] = useState('1');
  const [batchNumber, setBatchNumber] = useState('');
  const [notes, setNotes] = useState('');
  const [categoryId, setCategoryId] = useState<string | undefined>(undefined);
  const [askDate, setAskDate] = useState(false);

  const create = useMutation({ mutationFn: addExpiryProduct });

  const [wasVisible, setWasVisible] = useState(false);
  if (visible !== wasVisible) {
    setWasVisible(visible);
    if (visible) {
      setQuery('');
      setSelected(initialProduct ?? null);
      setAskDate(!!initialProduct);
      setExpiryDate(null);
      setQuantityText('1');
      setBatchNumber('');
      setNotes('');
      setCategoryId(undefined);
    }
  }

  const searchTerm = useDebouncedValue(query.trim(), 350);
  const searchEnabled = visible && !selected && searchTerm.length >= 2 && searchTerm === query.trim();
  const search = useQuery({
    queryKey: ['expiry-product-lookup', searchTerm],
    queryFn: () => searchExpiryProducts({ query: searchTerm }),
    enabled: searchEnabled,
  });
  const hits = searchEnabled ? search.data ?? [] : [];
  const searching = searchEnabled && search.isFetching;

  const quantity = Number(quantityText);
  const valid = selected != null && expiryDate != null && Number.isFinite(quantity) && quantity > 0;

  return (
    <BottomSheet visible={visible} onClose={onClose} keyboardAware scrollable>
      <View style={styles.sheetContent}>
        <Text style={styles.sheetTitle}>Track a Product</Text>
        {!selected ? (
          <>
            <TextField
              label="Find product"
              value={query}
              onChangeText={setQuery}
              placeholder="Type a name or scan/type a barcode"
            />
            <Pressable
              onPress={onScan}
              style={({ pressed }) => [styles.scanButton, pressed && { opacity: 0.8 }]}
            >
              <Ionicons name="scan" size={16} color={Colors.light.primary} />
              <Text style={styles.scanButtonText}>Scan & Add Product</Text>
            </Pressable>
            {searching && <Text style={styles.emptyNote}>Searching…</Text>}
            <ScrollView style={styles.hitsScroll} keyboardShouldPersistTaps="handled">
              {hits.map((hit) => (
                <Pressable key={hit.id} style={styles.hitRow} onPress={() => setSelected(hit)}>
                  <ProductImage img={hit.img} barcode={hit.barcode} style={styles.hitThumb} />
                  <View style={styles.flex1}>
                    <Text style={styles.hitTitle} numberOfLines={1}>
                      {hit.title}
                    </Text>
                    {!!hit.barcode && <Text style={styles.hitMeta}>{hit.barcode}</Text>}
                  </View>
                  <Ionicons name="chevron-forward" size={16} color={Colors.light.textLight} />
                </Pressable>
              ))}
            </ScrollView>
          </>
        ) : (
          <>
            <Pressable
              style={styles.selectedRow}
              onPress={() => {
                setSelected(null);
                setAskDate(false);
              }}
            >
              <Text style={styles.hitTitle} numberOfLines={1}>
                {selected.title}
              </Text>
              <Text style={styles.changeLink}>Change</Text>
            </Pressable>
            <DateTimeField
              label="Expiry date"
              mode="date"
              value={expiryDate}
              onChange={setExpiryDate}
              placeholder="Select date"
              minimumDate={new Date()}
              autoOpen={askDate}
            />
            <View style={styles.pairRow}>
              <View style={styles.flex1}>
                <TextField label="Quantity" value={quantityText} onChangeText={setQuantityText} keyboardType="number-pad" />
              </View>
              <View style={styles.flex1}>
                <TextField label="Batch (optional)" value={batchNumber} onChangeText={setBatchNumber} placeholder="e.g. B123" />
              </View>
            </View>
            {categories.length > 0 && (
              <View>
                <Text style={styles.fieldLabel}>Reminder category (optional)</Text>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipScroll}>
                  {categories.map((cat) => (
                    <Pressable
                      key={cat.id}
                      onPress={() => setCategoryId(categoryId === cat.id ? undefined : cat.id)}
                      style={[styles.catChip, categoryId === cat.id && styles.catChipActive]}
                    >
                      <Text style={[styles.catChipText, categoryId === cat.id && styles.catChipTextActive]}>
                        {cat.name}
                      </Text>
                    </Pressable>
                  ))}
                </ScrollView>
              </View>
            )}
            <TextField label="Notes (optional)" value={notes} onChangeText={setNotes} placeholder="Shelf location, supplier..." />
            <PrimaryButton
              title="Start Tracking"
              loading={create.isPending}
              disabled={!valid}
              onPress={() =>
                valid &&
                create
                  .mutateAsync({
                    productId: selected.id,
                    expiryDate: toDateParam(expiryDate!),
                    quantity,
                    batchNumber: batchNumber.trim() || undefined,
                    notes: notes.trim() || undefined,
                    categoryId,
                  })
                  .then(() => {
                    showToast('Product tracked', 'success');
                    onSaved();
                  })
                  .catch((error: any) => showToast(error?.message ?? 'Could not add', 'error'))
              }
            />
          </>
        )}
      </View>
    </BottomSheet>
  );
}

function EditExpirySheet({
  product,
  onClose,
  onSave,
  saving,
}: {
  product: ExpiryProduct | null;
  onClose: () => void;
  onSave: (input: { expiryDate?: string; quantity?: number; batchNumber?: string; notes?: string }) => void;
  saving: boolean;
}) {
  const [expiryDate, setExpiryDate] = useState<Date | null>(null);
  const [quantityText, setQuantityText] = useState('1');
  const [batchNumber, setBatchNumber] = useState('');
  const [notes, setNotes] = useState('');

  const [lastKey, setLastKey] = useState<string | null>(null);
  const key = product?.id ?? null;
  if (key !== lastKey) {
    setLastKey(key);
    if (product) {
      setExpiryDate(new Date(`${product.expiryDate.slice(0, 10)}T12:00:00`));
      setQuantityText(String(product.quantity));
      setBatchNumber(product.batchNumber ?? '');
      setNotes(product.notes ?? '');
    }
  }

  const quantity = Number(quantityText);
  const valid = expiryDate != null && Number.isFinite(quantity) && quantity > 0;

  return (
    <BottomSheet visible={product != null} onClose={onClose} keyboardAware scrollable>
      <View style={styles.sheetContent}>
        <Text style={styles.sheetTitle} numberOfLines={1}>
          {product?.productName ?? ''}
        </Text>
        <DateTimeField label="Expiry date" mode="date" value={expiryDate} onChange={setExpiryDate} />
        <View style={styles.pairRow}>
          <View style={styles.flex1}>
            <TextField label="Quantity" value={quantityText} onChangeText={setQuantityText} keyboardType="number-pad" />
          </View>
          <View style={styles.flex1}>
            <TextField label="Batch" value={batchNumber} onChangeText={setBatchNumber} placeholder="Optional" />
          </View>
        </View>
        <TextField label="Notes" value={notes} onChangeText={setNotes} placeholder="Optional" />
        <PrimaryButton
          title="Save Changes"
          loading={saving}
          disabled={!valid}
          onPress={() =>
            valid &&
            onSave({
              expiryDate: toDateParam(expiryDate!),
              quantity,
              batchNumber: batchNumber.trim(),
              notes: notes.trim(),
            })
          }
        />
      </View>
    </BottomSheet>
  );
}

function CategoriesTab({
  categories,
}: {
  categories: ReturnType<typeof useQuery<ExpiryCategory[]>>;
}) {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<ExpiryCategory | null>(null);
  const [showForm, setShowForm] = useState(false);

  // Reminder changes also update list badges, category names and filter options.
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['expiry'] });
  const create = useMutation({ mutationFn: createExpiryCategory, onSettled: invalidate });
  const update = useMutation({
    mutationFn: ({ id, input }: { id: string; input: Parameters<typeof updateExpiryCategory>[1] }) =>
      updateExpiryCategory(id, input),
    onSettled: invalidate,
  });
  const remove = useMutation({ mutationFn: deleteExpiryCategory, onSettled: invalidate });
  const categoriesRefresh = usePullToRefresh(categories.refetch, categories.fetchStatus);

  return (
    <>
      {categories.isLoading ? (
        <ListSkeleton rows={4} height={72} />
      ) : (
        <FlatList
          data={categories.data ?? []}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.listContent}
          refreshControl={
            <RefreshControl
              refreshing={categoriesRefresh.refreshing}
              onRefresh={categoriesRefresh.onRefresh}
              tintColor={Colors.light.primary}
            />
          }
          renderItem={({ item }) => (
            <RecordCard
              onPress={() => {
                setEditing(item);
                setShowForm(true);
              }}
              onLongPress={() =>
                Alert.alert('Delete category', `Delete "${item.name}"? Products keep tracking without it.`, [
                  { text: 'Cancel', style: 'cancel' },
                  {
                    text: 'Delete',
                    style: 'destructive',
                    onPress: () =>
                      remove.mutate(item.id, {
                        onSuccess: () => showToast('Category deleted', 'success'),
                        onError: (error: any) => showToast(error?.message ?? 'Could not delete', 'error'),
                      }),
                  },
                ])
              }
            >
              <View style={styles.flex1}>
                <View style={styles.catHead}>
                  <Text style={styles.recordTitle}>{item.name}</Text>
                  {!item.isActive && <StatusPill label="Paused" color={Colors.light.textLight} />}
                </View>
                <Text style={styles.recordMeta}>
                  Remind at {[...item.reminderDays].sort((a, b) => b - a).join(', ')} days ·{' '}
                  {item.productCount ?? 0} product(s)
                </Text>
                {!!item.description && <Text style={styles.recordMeta}>{item.description}</Text>}
              </View>
            </RecordCard>
          )}
          ListEmptyComponent={
            <EmptyState
              icon="alarm-outline"
              title="No reminder rules"
              subtitle="Create categories like 'Dairy' or 'Bakery' with their own reminder days."
            />
          }
        />
      )}
      <Fab
        label="New Rule"
        onPress={() => {
          setEditing(null);
          setShowForm(true);
        }}
      />
      <CategoryForm
        visible={showForm}
        category={editing}
        saving={create.isPending || update.isPending}
        onClose={() => setShowForm(false)}
        onSave={(input) => {
          const mutation = editing
            ? update.mutateAsync({ id: editing.id, input })
            : create.mutateAsync(input);
          mutation
            .then(() => {
              setShowForm(false);
              showToast(editing ? 'Category updated' : 'Category created', 'success');
            })
            .catch((error: any) => showToast(error?.message ?? 'Could not save', 'error'));
        }}
      />
    </>
  );
}

function CategoryForm({
  visible,
  category,
  onClose,
  onSave,
  saving,
}: {
  visible: boolean;
  category: ExpiryCategory | null;
  onClose: () => void;
  onSave: (input: { name: string; description?: string; reminderDays: number[] }) => void;
  saving: boolean;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [daysText, setDaysText] = useState('10, 7, 3');

  const [lastKey, setLastKey] = useState<string | null>(null);
  const key = visible ? (category?.id ?? 'new') : null;
  if (key !== lastKey) {
    setLastKey(key);
    if (key) {
      setName(category?.name ?? '');
      setDescription(category?.description ?? '');
      setDaysText(category ? [...category.reminderDays].sort((a, b) => b - a).join(', ') : '10, 7, 3');
    }
  }

  const reminderDays = daysText
    .split(/[,\s]+/)
    .map((token) => Number(token))
    .filter((n) => Number.isInteger(n) && n >= 0);
  const valid = name.trim().length > 0 && reminderDays.length > 0;

  return (
    <BottomSheet visible={visible} onClose={onClose} keyboardAware scrollable>
      <View style={styles.sheetContent}>
        <Text style={styles.sheetTitle}>{category ? 'Edit Reminder Rule' : 'New Reminder Rule'}</Text>
        <TextField label="Name" value={name} onChangeText={setName} placeholder="e.g. Dairy" />
        <TextField
          label="Remind me at (days before expiry)"
          value={daysText}
          onChangeText={setDaysText}
          placeholder="e.g. 10, 7, 3"
          keyboardType="numbers-and-punctuation"
        />
        <TextField label="Description (optional)" value={description} onChangeText={setDescription} placeholder="Milk, cheese, yoghurt..." />
        <PrimaryButton
          title={category ? 'Save Changes' : 'Create Rule'}
          loading={saving}
          disabled={!valid}
          onPress={() =>
            valid &&
            onSave({
              name: name.trim(),
              description: description.trim() || undefined,
              reminderDays,
            })
          }
        />
      </View>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  tabs: {
    flexShrink: 0,
    minHeight: 56,
  },
  listContent: {
    flexGrow: 1,
    paddingHorizontal: Spacing.lg,
    paddingBottom: 120,
    gap: Spacing.sm,
    paddingTop: Spacing.xs,
  },
  expiryRow: {
    flexDirection: 'row',
    gap: Spacing.sm,
    alignItems: 'center',
  },
  productThumb: {
    width: 48,
    height: 48,
    borderRadius: BorderRadius.md,
    backgroundColor: '#FFF',
  },
  thumbPlaceholder: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: Colors.light.backgroundSecondary,
  },
  recordTitle: {
    ...Typography.bodyBold,
    color: Colors.light.text,
  },
  recordMeta: {
    ...Typography.caption,
    color: Colors.light.textSecondary,
  },
  categoryTag: {
    ...Typography.caption,
    color: Colors.light.primary,
    fontWeight: '600',
  },
  expiryRight: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.sm,
    marginTop: Spacing.xs,
  },
  disposeButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 44,
    paddingHorizontal: Spacing.sm,
  },
  disposeText: {
    ...Typography.caption,
    fontWeight: '700',
  },
  sheetContent: {
    gap: Spacing.md,
    paddingBottom: Spacing.md,
  },
  sheetTitle: {
    ...Typography.h4,
    color: Colors.light.text,
    marginBottom: Spacing.xs,
  },
  emptyNote: {
    ...Typography.bodySmall,
    color: Colors.light.textSecondary,
    textAlign: 'center',
    paddingVertical: Spacing.md,
  },
  hitsScroll: {
    maxHeight: 280,
  },
  hitRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Colors.light.border,
  },
  hitThumb: {
    width: 36,
    height: 36,
    borderRadius: BorderRadius.sm,
    backgroundColor: '#FFF',
  },
  hitTitle: {
    ...Typography.bodySmall,
    fontWeight: '600',
    color: Colors.light.text,
  },
  hitMeta: {
    ...Typography.caption,
    color: Colors.light.textLight,
  },
  selectedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.sm,
    backgroundColor: Colors.light.primaryLight,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
  },
  changeLink: {
    ...Typography.caption,
    fontWeight: '700',
    color: Colors.light.primary,
  },
  scanButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderWidth: 1,
    borderColor: Colors.light.primary,
    borderRadius: BorderRadius.md,
    paddingVertical: 10,
  },
  scanButtonText: {
    ...Typography.bodySmall,
    fontWeight: '700',
    color: Colors.light.primary,
  },
  pairRow: {
    flexDirection: 'row',
    gap: Spacing.sm,
  },
  fieldLabel: {
    ...Typography.label,
    color: Colors.light.textSecondary,
    marginBottom: Spacing.xs,
  },
  chipScroll: {
    gap: Spacing.sm,
  },
  catChip: {
    paddingHorizontal: Spacing.md,
    paddingVertical: 6,
    borderRadius: BorderRadius.full,
    borderWidth: 1,
    borderColor: Colors.light.border,
    backgroundColor: Colors.light.backgroundCard,
  },
  catChipActive: {
    backgroundColor: Colors.light.primary,
    borderColor: Colors.light.primary,
  },
  catChipText: {
    ...Typography.caption,
    fontWeight: '600',
    color: Colors.light.textSecondary,
  },
  catChipTextActive: {
    color: '#FFF',
  },
  catHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  notifScroll: {
    maxHeight: 380,
  },
  notifRow: {
    flexDirection: 'row',
    gap: Spacing.sm,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Colors.light.border,
    alignItems: 'flex-start',
  },
  notifDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    marginTop: 5,
  },
  notifMessage: {
    ...Typography.bodySmall,
    fontWeight: '600',
    color: Colors.light.text,
  },
  notifMeta: {
    ...Typography.caption,
    color: Colors.light.textSecondary,
  },
});
