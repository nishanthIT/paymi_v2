import { Ionicons } from '@expo/vector-icons';
import { useNetInfo } from '@react-native-community/netinfo';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useIsFocused, useRouter } from 'expo-router';
import React, { memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, AppState, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { TextField } from '@/components/ui/text-field';
import { Colors } from '@/constants/theme';
import { useAuth } from '@/contexts/AuthContext';
import type { CatalogBrowseCursor, CatalogProduct } from '@/features/products/catalog-model';
import {
  catalogContext, catalogDiagnostics, getCatalogDownload, localCatalogBrowse,
  runCatalogSync, subscribeCatalogChanges, subscribeCatalogDownload,
} from '@/features/products/catalog-runtime';
import { requestProduct } from '@/features/products/product-request';
import { useDebouncedValue } from '@/hooks/use-debounced-value';

const c = Colors.light;
const count = (value: number) => value.toLocaleString();
const ProductRow = memo(function ProductRow({ product }: { product: CatalogProduct }) {
  const cases = [...new Set([product.caseBarcode, ...(product.packagingConfigurations ?? []).map(row => row.caseBarcode)].filter(Boolean))];
  return <View style={styles.product}>
    <View style={styles.row}>
      <Text style={styles.productName}>{product.title}</Text>
      <Ionicons name="checkmark-circle" size={18} color={c.success} accessibilityLabel="Saved on this device" />
    </View>
    <Text selectable style={styles.barcode}>Barcode: {product.barcode || 'Not provided'}</Text>
    {!!cases.length && <Text selectable style={styles.detail}>Case: {cases.join(' · ')}</Text>}
    {!!product.packetSize && <Text style={styles.detail}>{product.packetSize}</Text>}
  </View>;
});
const productKey = (item: CatalogProduct) => item.id;
const renderProduct = ({ item }: { item: CatalogProduct }) => <ProductRow product={item} />;

export default function CacheStorageScreen() {
  const router = useRouter();
  const { user } = useAuth(); // Re-render when the signed-in cache scope changes.
  const focused = useIsFocused();
  const client = useQueryClient();
  const network = useNetInfo();
  const online = network.isConnected !== false;
  const context = catalogContext();
  const enabled = focused && !!user && !!context;
  const scope = context?.scope ?? '', generation = context?.generation ?? 0;
  const [search, setSearch] = useState('');
  const term = useDebouncedValue(search.trim(), 250);
  const getPhase = useCallback(() => {
    const download = getCatalogDownload();
    return download.scope === scope ? download.phase : 'idle';
  }, [scope]);
  const phase = useSyncExternalStore(subscribeCatalogDownload, getPhase, getPhase);
  const downloading = online && phase === 'downloading';
  const local = useQuery({
    queryKey: ['cache-storage', scope, generation, 'summary'],
    queryFn: () => catalogDiagnostics(true), enabled, networkMode: 'always', retry: false,
    refetchInterval: enabled ? 5000 : false,
  });
  const total = useQuery({
    queryKey: ['cache-storage', scope, generation, 'server-total'],
    queryFn: async () => {
      const result = await requestProduct<{ totalProducts: number }>('/catalog/status');
      if (!Number.isSafeInteger(result.totalProducts) || result.totalProducts < 0) throw new Error('Catalog total unavailable');
      return result.totalProducts;
    },
    enabled: enabled && online, networkMode: 'always', retry: false, staleTime: 60_000,
  });
  const saved = useInfiniteQuery({
    queryKey: ['cache-storage', scope, generation, 'products', term],
    queryFn: ({ pageParam }) => localCatalogBrowse(pageParam, term),
    initialPageParam: null as CatalogBrowseCursor | null,
    getNextPageParam: page => page.next ?? undefined,
    enabled, networkMode: 'always', retry: false, staleTime: 5000,
  });
  const pagesLoaded = saved.data?.pages.length ?? 0;
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeCatalogChanges(() => {
      // Coalesce download pages while this screen is visible. Other screens
      // and startup do not poll the cache or request catalog totals.
      if (!timer) timer = setTimeout(() => {
        timer = undefined;
        // Do not reload every previously viewed page during a long download.
        void client.invalidateQueries({ queryKey: ['cache-storage', scope, generation, 'products'],
          refetchType: pagesLoaded <= 1 ? 'active' : 'none' });
      }, 5000);
    });
    return () => { unsubscribe(); clearTimeout(timer); };
  }, [enabled, client, scope, generation, pagesLoaded]);

  const snapshot = local.data?.status === 'ready' ? local.data : null;
  const stored = snapshot?.storage.products;
  const complete = snapshot?.complete ?? false;
  const percent = stored !== undefined && total.data !== undefined && total.data > 0
    ? Math.min(100, Math.floor(stored / total.data * 100)) : complete ? 100 : null;
  const rows = useMemo(() => [...new Map((saved.data?.pages.flatMap(page => page.products) ?? [])
    .map(product => [product.id, product])).values()], [saved.data?.pages]);
  const storageError = local.data?.status === 'error' || local.data?.status === 'timeout' || local.isError;
  const status = !online ? 'Offline · saved products are available'
    : phase === 'error' ? 'Download interrupted'
    : downloading ? (complete ? 'Checking for updates…' : 'Downloading products…')
    : complete ? 'Download complete' : 'Waiting to download';
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ['cache-storage', scope, generation] });
    if (online) void runCatalogSync(() => AppState.currentState !== 'background' && AppState.currentState !== 'inactive');
  };

  return <SafeAreaView style={styles.screen} edges={['top', 'left', 'right', 'bottom']}>
    <View style={styles.header}>
      <Pressable accessibilityRole="button" accessibilityLabel="Back" style={styles.iconButton} onPress={() => router.back()}>
        <Ionicons name="arrow-back" size={24} color={c.text} />
      </Pressable>
      <Text accessibilityRole="header" style={styles.title}>Cache storage</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Refresh cache status" style={styles.iconButton} onPress={refresh}>
        <Ionicons name="refresh-outline" size={22} color={c.text} />
      </Pressable>
    </View>
    <FlatList
      data={rows} keyExtractor={productKey} renderItem={renderProduct}
      contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
      initialNumToRender={12} maxToRenderPerBatch={12} windowSize={5}
      ListHeaderComponent={<View style={styles.intro}>
        <View style={styles.card}>
          <View style={styles.row}>
            <Text style={styles.eyebrow}>PRODUCTS ON THIS DEVICE</Text>
            <Ionicons name="phone-portrait-outline" size={21} color={c.primary} />
          </View>
          <Text style={styles.number}>{stored === undefined ? '—' : count(stored)}</Text>
          <Text style={styles.detail}>{total.data === undefined ? 'Saved for this account and shop' : `of ${count(total.data)} products saved`}</Text>
          <View style={styles.statusRow}>
            {downloading && <ActivityIndicator size="small" color={c.primary} />}
            <Text style={styles.status}>{status}</Text>
            {percent !== null && <Text style={styles.detail}>{percent}%</Text>}
          </View>
          {percent !== null && <View accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: percent }} style={styles.track}>
            <View style={[styles.fill, { width: `${percent}%` }]} />
          </View>}
          {snapshot?.storage.bytes !== undefined && <Text style={styles.detail}>
            Product cache on device: {(snapshot.storage.bytes / 1024 / 1024).toFixed(1)} MB
          </Text>}
          {storageError && <Text accessibilityRole="alert" style={styles.error}>Couldn’t read the saved cache. Tap refresh to try again.</Text>}
          {phase === 'error' && online && <Text style={styles.detail}>
            {snapshot?.lastStatus === 404 || snapshot?.lastStatus === 503
              ? 'Product downloads are unavailable on the server. Saved products remain available.'
              : 'Saved products are kept. Resume to retry from the last saved page.'}
          </Text>}
          {online && !downloading && <Pressable accessibilityRole="button" style={styles.button} onPress={refresh}>
            <Ionicons name="sync-outline" size={18} color={c.text} />
            <Text style={styles.buttonText}>{complete ? 'Check for updates' : 'Resume download'}</Text>
          </Pressable>}
        </View>
        <Text style={styles.explanation}>Products download while you use Paymi. Names and barcodes stay on your phone; images load when needed. Shop prices are checked online when you add or compare products.</Text>
        <TextField label="Find a saved product" icon="search-outline" placeholder="Product name or barcode"
          value={search} onChangeText={setSearch} autoCapitalize="none" autoCorrect={false} maxLength={200}
          accessibilityLabel="Search saved products" clearButtonMode="while-editing" />
        <Text style={styles.detail}>Searching this device only{term && rows.length >= 20 ? ' · first 20 matches; refine your search for more' : ''}.</Text>
      </View>}
      ListEmptyComponent={<View style={styles.empty}>
        {saved.isPending ? <ActivityIndicator color={c.primary} /> : <>
          <Ionicons name={saved.isError ? 'alert-circle-outline' : 'download-outline'} size={30} color={c.textLight} />
          <Text style={styles.emptyTitle}>{saved.isError ? 'Couldn’t read saved products' : term ? 'No saved match yet' : 'No products saved yet'}</Text>
          <Text style={styles.explanation}>{saved.isError ? 'Refresh to retry reading this device.'
            : 'A product can exist on the server before it downloads here. Scanning checks the server when it isn’t saved locally.'}</Text>
        </>}
      </View>}
      ListFooterComponent={saved.hasNextPage ? <Pressable accessibilityRole="button" disabled={saved.isFetchingNextPage}
        style={[styles.button, styles.more]} onPress={() => { void saved.fetchNextPage(); }}>
        {saved.isFetchingNextPage ? <ActivityIndicator color={c.primary} /> : <Text style={styles.buttonText}>Show more saved products</Text>}
      </Pressable> : <View style={styles.footer} />}
    />
  </SafeAreaView>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: c.background },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, minHeight: 58 },
  iconButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  title: { flex: 1, fontSize: 20, fontWeight: '700', color: c.text, textAlign: 'center' },
  content: { width: '100%', maxWidth: 680, alignSelf: 'center', padding: 20, paddingTop: 12 },
  intro: { gap: 14, paddingBottom: 16 },
  card: { backgroundColor: c.backgroundCard, borderWidth: 1, borderColor: c.border, borderRadius: 18, padding: 20, gap: 10 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  eyebrow: { flex: 1, color: c.textSecondary, fontSize: 11, fontWeight: '700', letterSpacing: 1 },
  number: { color: c.text, fontSize: 38, lineHeight: 44, fontWeight: '700', fontVariant: ['tabular-nums'] },
  detail: { color: c.textSecondary, fontSize: 12, lineHeight: 18 },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingTop: 6 },
  status: { flex: 1, color: c.text, fontSize: 13, lineHeight: 19, fontWeight: '600' },
  track: { height: 6, borderRadius: 3, backgroundColor: c.primaryLight, overflow: 'hidden' },
  fill: { height: '100%', borderRadius: 3, backgroundColor: c.primary },
  button: { minHeight: 44, flexDirection: 'row', gap: 8, alignItems: 'center', justifyContent: 'center', borderRadius: 10, backgroundColor: c.backgroundSecondary, borderWidth: 1, borderColor: c.border },
  buttonText: { color: c.text, fontSize: 13, fontWeight: '600' },
  explanation: { fontSize: 13, lineHeight: 20, color: c.textSecondary },
  error: { color: c.error, fontSize: 13, lineHeight: 20 },
  product: { backgroundColor: c.backgroundCard, borderBottomWidth: 1, borderColor: c.divider, padding: 16, gap: 5 },
  productName: { flex: 1, color: c.text, fontSize: 14, lineHeight: 21, fontWeight: '600' },
  barcode: { color: c.textSecondary, fontSize: 12, lineHeight: 19, fontVariant: ['tabular-nums'] },
  empty: { paddingVertical: 28, alignItems: 'center', gap: 12 },
  emptyTitle: { fontSize: 16, fontWeight: '600', color: c.text },
  more: { marginTop: 16 },
  footer: { height: 20 },
});
