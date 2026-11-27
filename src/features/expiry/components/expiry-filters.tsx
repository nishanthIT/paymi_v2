import { Ionicons } from '@expo/vector-icons';
import React, { useMemo, useState } from 'react';
import { Keyboard, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { BottomSheet } from '@/components/ui/bottom-sheet';
import { PrimaryButton } from '@/components/ui/primary-button';
import { BorderRadius, Colors, Spacing, Typography } from '@/constants/theme';
import { DEFAULT_EXPIRY_FILTERS, type ExpiryFacet, type ExpiryFilters, type ExpirySort } from '@/features/expiry/filters';
import { DateTimeField } from '@/features/shop-tools/components/date-time-field';
import { toDateParam } from '@/features/shop-tools/format';
import { normalizeSearchText } from '@/utils/search';

interface ExpiryFiltersBarProps {
  filters: ExpiryFilters;
  onChange: (next: ExpiryFilters) => void;
  onReset: () => void;
  facets: { categories: ExpiryFacet[] };
  resultCount: number;
  totalCount: number;
  loading: boolean;
  hasFilters: boolean;
}

const SORT_OPTIONS: { value: ExpirySort; label: string }[] = [
  { value: 'nearest', label: 'Nearest expiry' },
  { value: 'latest', label: 'Latest expiry' },
  { value: 'name', label: 'Product name' },
];
const DATE_OPTIONS = [
  { value: '7', label: '7 days' },
  { value: '15', label: '15 days' },
  { value: 'custom', label: 'Custom range' },
] as const;

function parseLocalDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return toDateParam(date) === value ? date : null;
}

/** Search stays visible; the optional filters open in a single sheet. */
export function ExpiryFiltersBar({
  filters, onChange, onReset, facets, resultCount, totalCount, loading, hasFilters,
}: ExpiryFiltersBarProps) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(filters);
  const [categoryExpanded, setCategoryExpanded] = useState(false);
  const [categorySearch, setCategorySearch] = useState('');
  const options = useMemo(() => {
    const needle = normalizeSearchText(categorySearch);
    return facets.categories.filter((option) => normalizeSearchText(option.label).includes(needle));
  }, [facets.categories, categorySearch]);
  const activeCount = Number(filters.category !== null) + Number(filters.datePreset !== 'all')
    + Number(filters.sort !== 'nearest');
  const categoryLabel = draft.category === null ? 'All categories'
    : facets.categories.find((option) => option.value === draft.category)?.label
      ?? (draft.category === '' ? 'No reminder category' : 'Selected category');
  const validRange = !!parseLocalDate(draft.startDate) && !!parseLocalDate(draft.endDate)
    && draft.startDate <= draft.endDate;
  const reversedRange = !!draft.startDate && !!draft.endDate && draft.startDate > draft.endDate;
  const canApply = draft.datePreset !== 'custom' || validRange;

  return (
    <View style={styles.container}>
      <View style={styles.searchRow}>
        <View style={styles.searchBar}>
          <Ionicons name="search-outline" size={18} color={Colors.light.textLight} />
          <TextInput
            accessibilityLabel="Search tracked products by name, barcode or batch"
            value={filters.search}
            onChangeText={(search) => onChange({ ...filters, search })}
            placeholder="Search name or barcode"
            placeholderTextColor={Colors.light.textLight}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            style={styles.searchInput}
          />
          {!!filters.search && (
            <Pressable accessibilityRole="button" accessibilityLabel="Clear product search"
              onPress={() => onChange({ ...filters, search: '' })} style={styles.clearSearch}>
              <Ionicons name="close-circle" size={18} color={Colors.light.textLight} />
            </Pressable>
          )}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open expiry filters"
          accessibilityHint={activeCount ? `${activeCount} filters applied` : 'Category, expiry date and sorting'}
          accessibilityState={{ expanded: open }}
          onPress={() => {
            Keyboard.dismiss();
            setDraft(filters);
            setCategoryExpanded(false);
            setCategorySearch('');
            setOpen(true);
          }}
          style={[styles.filterButton, activeCount > 0 && styles.filterButtonActive]}
        >
          <Ionicons name="options-outline" size={22} color={activeCount ? Colors.light.primary : Colors.light.textSecondary} />
          {activeCount > 0 && <View style={styles.badge}><Text style={styles.badgeText}>{activeCount}</Text></View>}
        </Pressable>
      </View>
      <View style={styles.summary}>
        <Text accessibilityLiveRegion="polite" style={styles.summaryText}>
          {loading ? 'Loading…' : `${resultCount === totalCount ? resultCount : `${resultCount} of ${totalCount}`} ${totalCount === 1 ? 'product' : 'products'}`}
        </Text>
        {hasFilters && (
          <Pressable accessibilityRole="button" accessibilityLabel="Clear all expiry filters and sorting"
            onPress={onReset} hitSlop={6} style={styles.clearButton}>
            <Text style={styles.clearText}>Clear all</Text>
          </Pressable>
        )}
      </View>

      <BottomSheet visible={open} onClose={() => setOpen(false)} keyboardAware scrollable>
        <View style={styles.sheetContent}>
          <View style={styles.heading}>
            <Text style={styles.title}>Filters</Text>
            <Pressable accessibilityRole="button" accessibilityLabel="Close filters"
              onPress={() => setOpen(false)} style={styles.iconButton}>
              <Ionicons name="close" size={22} color={Colors.light.textSecondary} />
            </Pressable>
          </View>

          <View>
            <Pressable accessibilityRole="button" accessibilityLabel="Choose category"
              accessibilityState={{ expanded: categoryExpanded }}
              onPress={() => setCategoryExpanded(!categoryExpanded)} style={styles.categoryField}>
              <View style={styles.flex}>
                <Text style={styles.label}>Category</Text>
                <Text style={styles.value} numberOfLines={1}>{categoryLabel}</Text>
              </View>
              <Ionicons name={categoryExpanded ? 'chevron-up' : 'chevron-down'} size={18} color={Colors.light.textLight} />
            </Pressable>
            {categoryExpanded && (
              <View style={styles.categoryOptions}>
                <TextInput accessibilityLabel="Search categories" placeholder="Search categories"
                  placeholderTextColor={Colors.light.textLight} value={categorySearch} onChangeText={setCategorySearch}
                  autoCapitalize="none" autoCorrect={false} style={styles.categorySearch} />
                <ScrollView style={styles.optionsScroll} nestedScrollEnabled keyboardShouldPersistTaps="handled">
                  <OptionRow label="All categories" selected={draft.category === null} onPress={() => {
                    setDraft({ ...draft, category: null }); setCategoryExpanded(false);
                  }} />
                  {options.map((option) => (
                    <OptionRow key={option.value} label={option.label} selected={draft.category === option.value} onPress={() => {
                      setDraft({ ...draft, category: option.value }); setCategoryExpanded(false);
                    }} />
                  ))}
                  {options.length === 0 && <Text style={styles.help}>No matching categories.</Text>}
                </ScrollView>
              </View>
            )}
          </View>

          <View style={styles.section}>
            <View style={styles.sectionHeading}>
              <Text style={styles.label}>Expiry date</Text>
              {draft.datePreset === 'all' ? <Text style={styles.help}>Any date</Text> : (
                <Pressable accessibilityRole="button" accessibilityLabel="Clear expiry date filter" hitSlop={8}
                  onPress={() => setDraft({ ...draft, datePreset: 'all' })}>
                  <Text style={styles.clearText}>Reset</Text>
                </Pressable>
              )}
            </View>
            <View style={styles.dateRow}>
              {DATE_OPTIONS.map((option) => {
                const selected = draft.datePreset === option.value;
                return (
                  <Pressable key={option.value} accessibilityRole="button" accessibilityLabel={option.label}
                    accessibilityState={{ selected }}
                    onPress={() => setDraft({ ...draft, datePreset: selected ? 'all' : option.value })}
                    style={[styles.dateChip, selected && styles.dateChipActive]}>
                    <Text style={[styles.chipText, selected && styles.chipTextActive]}>{option.label}</Text>
                  </Pressable>
                );
              })}
            </View>
            {draft.datePreset === 'custom' && (
              <>
                <RangeDateField label="Start date" value={draft.startDate} onChange={(startDate) => setDraft({ ...draft, startDate })} />
                <RangeDateField label="End date" value={draft.endDate} onChange={(endDate) => setDraft({ ...draft, endDate })} />
                <Text accessibilityLiveRegion="polite" style={[styles.help, reversedRange && styles.error]}>
                  {reversedRange ? 'End date must be on or after the start date.' : 'Both dates are included.'}
                </Text>
              </>
            )}
          </View>

          <View>
            <Text style={styles.label}>Sort by</Text>
            {SORT_OPTIONS.map((option) => (
              <OptionRow key={option.value} label={option.label} selected={draft.sort === option.value}
                onPress={() => setDraft({ ...draft, sort: option.value })} />
            ))}
          </View>
          <PrimaryButton title="Apply filters" disabled={!canApply} onPress={() => {
            if (!canApply) return;
            onChange(draft);
            setOpen(false);
          }} />
          <Pressable accessibilityRole="button" accessibilityLabel="Reset all filters" style={styles.resetButton}
            onPress={() => {
              setDraft(DEFAULT_EXPIRY_FILTERS);
              onReset();
              setOpen(false);
            }}>
            <Text style={styles.clearText}>Reset all</Text>
          </Pressable>
        </View>
      </BottomSheet>
    </View>
  );
}

function OptionRow({ label, selected, onPress }: { label: string; selected: boolean; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="radio" accessibilityLabel={label} accessibilityState={{ checked: selected }}
      onPress={onPress} style={styles.optionRow}>
      <Text style={[styles.optionText, selected && styles.selectedText]}>{label}</Text>
      <Ionicons name={selected ? 'checkmark-circle' : 'ellipse-outline'} size={20}
        color={selected ? Colors.light.primary : Colors.light.borderStrong} />
    </Pressable>
  );
}

function RangeDateField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  if (Platform.OS === 'web') {
    return (
      <View style={styles.section}>
        <Text style={styles.label}>{label}</Text>
        {React.createElement('input', {
          type: 'date', 'aria-label': label, value,
          onChange: (event: React.ChangeEvent<HTMLInputElement>) => onChange(event.target.value),
          style: { minHeight: 48, width: '100%', boxSizing: 'border-box', padding: '10px 14px', border: `1px solid ${Colors.light.border}`, borderRadius: BorderRadius.md, backgroundColor: Colors.light.backgroundCard, color: Colors.light.text, fontFamily: 'inherit', fontSize: 16 },
        })}
      </View>
    );
  }
  return <DateTimeField label={label} mode="date" value={parseLocalDate(value)} onChange={(date) => onChange(toDateParam(date))} />;
}

const styles = StyleSheet.create({
  container: { paddingHorizontal: Spacing.lg, flexShrink: 0 },
  flex: { flex: 1 },
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
  searchBar: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, paddingLeft: Spacing.md, paddingRight: Spacing.xs, borderWidth: 1, borderColor: Colors.light.border, backgroundColor: Colors.light.backgroundCard, borderRadius: BorderRadius.md },
  searchInput: { ...Typography.bodySmall, color: Colors.light.text, flex: 1, minWidth: 0, minHeight: 46, paddingVertical: Spacing.sm },
  clearSearch: { width: 36, height: 44, alignItems: 'center', justifyContent: 'center' },
  filterButton: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center', borderRadius: BorderRadius.md, borderWidth: 1, borderColor: Colors.light.border, backgroundColor: Colors.light.backgroundCard },
  filterButtonActive: { borderColor: Colors.light.primary, backgroundColor: Colors.light.primaryLight },
  badge: { position: 'absolute', right: -4, top: -4, minWidth: 18, height: 18, borderRadius: 9, alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.light.primary },
  badgeText: { fontSize: 10, fontWeight: '700', color: '#FFF' },
  summary: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 32 },
  summaryText: { ...Typography.caption, color: Colors.light.textSecondary },
  clearButton: { minHeight: 32, justifyContent: 'center', paddingLeft: Spacing.sm },
  clearText: { ...Typography.caption, color: Colors.light.primary, fontWeight: '600' },
  sheetContent: { gap: Spacing.md, paddingBottom: Spacing.sm },
  heading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { ...Typography.h4, color: Colors.light.text },
  iconButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  label: { ...Typography.label, color: Colors.light.textSecondary },
  categoryField: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, padding: Spacing.md, borderWidth: 1, borderColor: Colors.light.border, borderRadius: BorderRadius.md, backgroundColor: Colors.light.backgroundCard },
  value: { ...Typography.bodySmall, color: Colors.light.text, marginTop: 3 },
  categoryOptions: { gap: Spacing.xs, paddingTop: Spacing.sm },
  categorySearch: { ...Typography.bodySmall, color: Colors.light.text, borderWidth: 1, borderColor: Colors.light.border, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, minHeight: 44, backgroundColor: Colors.light.backgroundCard },
  optionsScroll: { maxHeight: 180 },
  section: { gap: Spacing.sm },
  sectionHeading: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', minHeight: 24 },
  help: { ...Typography.caption, color: Colors.light.textSecondary },
  dateRow: { flexDirection: 'row', gap: Spacing.sm },
  dateChip: { flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: Colors.light.border, borderRadius: BorderRadius.md, backgroundColor: Colors.light.backgroundCard, paddingHorizontal: 4 },
  dateChipActive: { backgroundColor: Colors.light.primary, borderColor: Colors.light.primary },
  chipText: { ...Typography.caption, color: Colors.light.textSecondary, fontWeight: '600' },
  chipTextActive: { color: '#FFF' },
  optionRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: Spacing.md, minHeight: 44, paddingVertical: Spacing.sm },
  optionText: { ...Typography.bodySmall, color: Colors.light.text, flex: 1 },
  selectedText: { fontWeight: '600' },
  resetButton: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  error: { color: Colors.light.error },
});
