import type { ExpiryCounts, ExpiryProduct, ExpiryStatus } from './api';
import { normalizeSearchText } from '../../utils/search';

export type ExpiryDatePreset = 'all' | '7' | '15' | 'custom';
export type ExpirySort = 'nearest' | 'latest' | 'name';
export type ExpiryScope = 'active' | 'expiring-soon' | 'expired' | 'disposed';

export interface ExpiryFilters {
  search: string;
  /** Reminder category ID. Null means all; empty means unassigned. */
  category: string | null;
  datePreset: ExpiryDatePreset;
  startDate: string;
  endDate: string;
  sort: ExpirySort;
}

export const DEFAULT_EXPIRY_FILTERS: ExpiryFilters = Object.freeze({
  search: '',
  category: null,
  datePreset: 'all',
  startDate: '',
  endDate: '',
  sort: 'nearest',
});

export interface ExpiryFacet {
  value: string;
  label: string;
}

export interface IndexedExpiryProduct {
  product: ExpiryProduct;
  category: string;
  categoryLabel: string;
  searchFields: readonly string[];
  expiryDay: number | null;
}

const DAY_MS = 86_400_000;
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

function dayOrdinal(year: number, month: number, day: number): number | null {
  // setUTCFullYear also handles years below 100 without Date.UTC's 1900 offset.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return date.getTime() / DAY_MS;
}

/** Stored expiry values encode calendar dates, even when returned as midnight ISO timestamps. */
export function getExpiryDay(value: string | null | undefined): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T|$)/.exec(value ?? '');
  if (!match || Number(match[1]) < 1) return null;
  if (value!.length > 10 && !Number.isFinite(Date.parse(value!))) return null;
  return dayOrdinal(Number(match[1]), Number(match[2]), Number(match[3]));
}

/** Local calendar day represented as an ordinal, unaffected by 23/25-hour DST days. */
export function getLocalDay(date = new Date()): number {
  return dayOrdinal(date.getFullYear(), date.getMonth() + 1, date.getDate()) ?? NaN;
}

export function indexExpiryProducts(products: readonly ExpiryProduct[]): IndexedExpiryProduct[] {
  return products.map((product) => {
    const category = (product.categoryId ?? '').trim();
    return {
      product,
      category,
      categoryLabel: category ? product.categoryName?.trim() || 'Unnamed reminder category' : 'No reminder category',
      searchFields: [product.productName, product.productBarcode, product.batchNumber].map(normalizeSearchText),
      expiryDay: getExpiryDay(product.expiryDate),
    };
  });
}

function matchesScope(item: IndexedExpiryProduct, scope: ExpiryScope, today: number): boolean {
  if (scope === 'disposed') return item.product.isDisposed;
  if (item.product.isDisposed) return false;
  if (scope === 'expired') return item.expiryDay != null && item.expiryDay < today;
  if (scope === 'expiring-soon') {
    return item.expiryDay != null && item.expiryDay >= today && item.expiryDay <= today + 10;
  }
  return true;
}

function dateBounds(filters: ExpiryFilters, today: number): [number, number] | null {
  if (filters.datePreset === 'all') return [-Infinity, Infinity];
  if (filters.datePreset === 'custom') {
    // User-entered bounds must be complete dates, not arbitrary ISO timestamps.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(filters.startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(filters.endDate)) return null;
    const start = getExpiryDay(filters.startDate);
    const end = getExpiryDay(filters.endDate);
    return start != null && end != null && start <= end ? [start, end] : null;
  }
  return [today, today + Number(filters.datePreset)];
}

function compareName(a: IndexedExpiryProduct, b: IndexedExpiryProduct): number {
  return collator.compare(a.product.productName, b.product.productName);
}

function compareDay(a: IndexedExpiryProduct, b: IndexedExpiryProduct, descending = false): number {
  if (a.expiryDay == null) return b.expiryDay == null ? 0 : 1;
  if (b.expiryDay == null) return -1;
  return descending ? b.expiryDay - a.expiryDay : a.expiryDay - b.expiryDay;
}

export function filterExpiryProducts(
  index: readonly IndexedExpiryProduct[],
  filters: ExpiryFilters,
  scope: ExpiryScope,
  today: number,
): ExpiryProduct[] {
  const needle = normalizeSearchText(filters.search);
  const bounds = dateBounds(filters, today);
  if (!bounds) return [];
  return index.filter((item) => {
    if (!matchesScope(item, scope, today)) return false;
    if (filters.category != null && item.category !== filters.category) return false;
    if (needle && !item.searchFields.some((field) => field.includes(needle))) return false;
    return filters.datePreset === 'all' || (
      item.expiryDay != null && item.expiryDay >= bounds[0] && item.expiryDay <= bounds[1]
    );
  }).sort((a, b) => {
    const result = filters.sort === 'name'
      ? compareName(a, b) || compareDay(a, b)
      : compareDay(a, b, filters.sort === 'latest') || compareName(a, b);
    return result || (a.product.id < b.product.id ? -1 : a.product.id > b.product.id ? 1 : 0);
  }).map((item) => item.product);
}

export function getExpiryCounts(index: readonly IndexedExpiryProduct[], today: number): ExpiryCounts {
  const counts: ExpiryCounts = { all: 0, expiringSoon: 0, expired: 0, disposed: 0 };
  for (const item of index) {
    if (item.product.isDisposed) {
      counts.disposed++;
      continue;
    }
    counts.all++;
    if (item.expiryDay == null) continue;
    if (item.expiryDay < today) counts.expired++;
    else if (item.expiryDay <= today + 10) counts.expiringSoon++;
  }
  return counts;
}

/** Search/date changes never shrink selectors; active tabs share the same facets. */
export function getExpiryFacets(
  index: readonly IndexedExpiryProduct[],
  scope: ExpiryScope,
  today: number,
): { categories: ExpiryFacet[] } {
  const categories = new Map<string, string>();
  for (const item of index) {
    if (!matchesScope(item, scope === 'disposed' ? 'disposed' : 'active', today)) continue;
    if (!categories.has(item.category)) {
      categories.set(item.category, item.categoryLabel);
    }
  }
  const options = (values: Map<string, string>): ExpiryFacet[] => [...values]
    .map(([value, label]) => ({ value, label }))
    .sort((a, b) => collator.compare(a.label, b.label) || a.value.localeCompare(b.value));
  return { categories: options(categories) };
}

export function getExpiryStatus(
  product: ExpiryProduct,
  today: number,
): { daysUntilExpiry: number | null; status: ExpiryStatus } {
  const expiryDay = getExpiryDay(product.expiryDate);
  const daysUntilExpiry = expiryDay == null ? null : expiryDay - today;
  if (product.isDisposed) return { daysUntilExpiry, status: 'DISPOSED' };
  if (daysUntilExpiry == null) return { daysUntilExpiry, status: 'OK' };
  if (daysUntilExpiry < 0) return { daysUntilExpiry, status: 'EXPIRED' };

  const configured = (product.categoryReminderDays ?? []).filter((day) => Number.isInteger(day) && day >= 0);
  const reminderDays = configured.length ? [...configured].sort((a, b) => b - a) : [10, 7, 3];
  const noticeDay = reminderDays[0];
  const warningDay = reminderDays[1] ?? Math.max(noticeDay - 3, 1);
  const criticalDay = reminderDays[2] ?? Math.max(warningDay - 2, 1);
  const status = daysUntilExpiry <= criticalDay ? 'CRITICAL'
    : daysUntilExpiry <= warningDay ? 'WARNING'
      : daysUntilExpiry <= noticeDay ? 'NOTICE' : 'OK';
  return { daysUntilExpiry, status };
}
