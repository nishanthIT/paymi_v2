import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_EXPIRY_FILTERS,
  filterExpiryProducts,
  getExpiryCounts,
  getExpiryDay,
  getExpiryFacets,
  getExpiryStatus,
  getLocalDay,
  indexExpiryProducts,
} from '../src/features/expiry/filters.ts';

const today = getExpiryDay('2026-11-13');
const product = (id, expiryDate, extra = {}) => ({
  id, productId: `product-${id}`, productName: id, expiryDate,
  quantity: 1, isDisposed: false, daysUntilExpiry: 999, status: 'OK',
  createdAt: '2026-01-01T00:00:00.000Z', ...extra,
});
const select = (products, filters = {}, scope = 'active', day = today) =>
  filterExpiryProducts(indexExpiryProducts(products), { ...DEFAULT_EXPIRY_FILTERS, ...filters }, scope, day).map((p) => p.id);
const futureDate = (offset) => new Date((today + offset) * 86_400_000).toISOString();

test('name, barcode and batch searches ignore case and whitespace and support partial matches', () => {
  const products = [
    product('milk', futureDate(3), { productName: 'Fresh Whole Milk', productBarcode: '00012345678', batchNumber: 'LOT 42A' }),
    product('other', futureDate(2), { productName: 'Oat Drink', productBarcode: null, batchNumber: null }),
  ];
  for (const search of ['wholemi', ' FRESH   WHOLE ', '000123', '123 456', 'lot42']) {
    assert.deepEqual(select(products, { search }), ['milk']);
  }
  assert.deepEqual(select(products, { search: 'unknown' }), []);
  assert.deepEqual(select(products, { search: '   ' }), ['other', 'milk']);
});

test('search, reminder category, date and sort combine without conflating product categories', () => {
  const products = [
    product('first', futureDate(1), { productName: 'Whole Milk', productCategory: ' Dairy ', categoryId: 'chilled' }),
    product('last', futureDate(7), { productName: 'Whole Milk', productCategory: 'DAIRY', categoryId: 'chilled' }),
    product('other-category', futureDate(2), { productName: 'Whole Milk', productCategory: 'Dairy', categoryId: 'weekly' }),
    product('other-product-category', futureDate(2), { productName: 'Milk Chocolate', productCategory: 'Confectionery', categoryId: 'chilled' }),
    product('other-name', futureDate(2), { productName: 'Butter', productCategory: 'Dairy', categoryId: 'chilled' }),
    product('outside', futureDate(8), { productName: 'Whole Milk', productCategory: 'Dairy', categoryId: 'chilled' }),
    product('disposed', futureDate(2), { productName: 'Whole Milk', productCategory: 'Dairy', categoryId: 'chilled', isDisposed: true }),
  ];
  assert.deepEqual(select(products, {
    search: 'milk', category: 'chilled', datePreset: '7', sort: 'latest',
  }), ['last', 'other-product-category', 'first']);
});

test('quick date windows include today and their last day while excluding already expired items', () => {
  for (const window of [7, 15]) {
    const products = [-1, 0, 1, window, window + 1].map((offset) => product(String(offset), futureDate(offset)));
    assert.deepEqual(select(products, { datePreset: String(window) }), ['0', '1', String(window)]);
  }
  const products = [-2, -1, 0, 1, 30].map((offset) => product(String(offset), futureDate(offset)));
  assert.deepEqual(select(products, { datePreset: 'all' }), ['-2', '-1', '0', '1', '30']);
});

test('custom date ranges include both endpoints and reject partial, malformed or reversed dates', () => {
  const products = [-2, -1, 0, 1, 2].map((offset) => product(String(offset), futureDate(offset)));
  assert.deepEqual(select(products, { datePreset: 'custom', startDate: '2026-11-12', endDate: '2026-11-14' }), ['-1', '0', '1']);
  assert.deepEqual(select(products, { datePreset: 'custom', startDate: '2026-11-13', endDate: '2026-11-13' }), ['0']);
  for (const [startDate, endDate] of [
    ['', '2026-11-13'], ['2026-11-13', ''], ['2026-11-14', '2026-11-13'],
    ['2026-02-30', '2026-11-13'], ['2026-11-13T00:00:00Z', '2026-11-14'],
    ['2026-1-1', '2026-11-14'],
  ]) assert.deepEqual(select(products, { datePreset: 'custom', startDate, endDate }), []);
});

test('calendar dates are validated and ISO expiry days are preserved across timezone offsets', () => {
  for (const value of [null, undefined, '', 'invalid', '2026-02-29', '2026-04-31', '2026-13-01', '2026-00-10', '2026-11-00', '0000-01-01', '2026-11-13Tgarbage']) {
    assert.equal(getExpiryDay(value), null, String(value));
  }
  assert.notEqual(getExpiryDay('2028-02-29'), null);
  assert.equal(getExpiryDay('2026-11-13T00:00:00.000Z'), today);
  assert.equal(getExpiryDay('2026-11-13T00:30:00+14:00'), today);
  assert.equal(getExpiryDay('2026-11-13T23:30:00-12:00'), today);
});

test('local calendar days stay consecutive through daylight saving and UTC boundaries', () => {
  const oldTimezone = process.env.TZ;
  try {
    for (const timezone of ['America/New_York', 'Europe/London', 'Asia/Kolkata', 'Pacific/Auckland']) {
      process.env.TZ = timezone;
      for (const [year, month, day] of [[2026, 2, 8], [2026, 9, 25], [2026, 10, 1]]) {
        const current = new Date(year, month, day, 0, 1);
        const next = new Date(year, month, day + 1, 0, 1);
        assert.equal(getLocalDay(next) - getLocalDay(current), 1, timezone);
        assert.equal(getLocalDay(current), getExpiryDay(`${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`));
      }
      const local = new Date(2026, 10, 13, 23, 59);
      assert.deepEqual(select([
        product('today', '2026-11-13T00:00:00Z'),
        product('yesterday', '2026-11-12T00:00:00Z'),
      ], { datePreset: '7' }, 'active', getLocalDay(local)), ['today']);
    }
  } finally {
    if (oldTimezone == null) delete process.env.TZ;
    else process.env.TZ = oldTimezone;
  }
});

test('active, expiring, expired and disposed scopes agree with counts including today', () => {
  const products = [
    product('expired', futureDate(-1)), product('today', futureDate(0)),
    product('ten', futureDate(10)), product('eleven', futureDate(11)),
    product('disposed', futureDate(-2), { isDisposed: true }), product('invalid', 'bad date'),
  ];
  const index = indexExpiryProducts(products);
  assert.deepEqual(getExpiryCounts(index, today), { all: 5, expiringSoon: 2, expired: 1, disposed: 1 });
  assert.deepEqual(select(products, {}, 'active'), ['expired', 'today', 'ten', 'eleven', 'invalid']);
  assert.deepEqual(select(products, {}, 'expiring-soon'), ['today', 'ten']);
  assert.deepEqual(select(products, {}, 'expired'), ['expired']);
  assert.deepEqual(select(products, {}, 'disposed'), ['disposed']);
});

test('category facets retain all active values across date scopes and distinguish reminder IDs', () => {
  const index = indexExpiryProducts([
    product('a', futureDate(-1), { productCategory: ' Dairy ', categoryId: 'one', categoryName: 'Weekly' }),
    product('b', futureDate(30), { productCategory: 'DAIRY', categoryId: 'two', categoryName: 'Weekly' }),
    product('c', futureDate(1), { productCategory: 'Bakery', categoryId: 'three', categoryName: 'Daily' }),
    product('d', futureDate(2), { productCategory: null, categoryId: null, categoryName: null }),
    product('e', futureDate(0), { productCategory: 'Frozen', categoryId: 'four', categoryName: 'Monthly', isDisposed: true }),
  ]);
  const all = getExpiryFacets(index, 'active', today);
  assert.deepEqual(all, { categories: [
    { value: 'three', label: 'Daily' }, { value: '', label: 'No reminder category' },
    { value: 'one', label: 'Weekly' }, { value: 'two', label: 'Weekly' },
  ] });
  assert.deepEqual(getExpiryFacets(index, 'expired', today), all);
  assert.deepEqual(getExpiryFacets(index, 'expiring-soon', today), all);
  assert.deepEqual(getExpiryFacets(index, 'disposed', today).categories, [{ value: 'four', label: 'Monthly' }]);
  assert.deepEqual(select(index.map((item) => item.product), { category: '' }), ['d']);
  assert.deepEqual(select(index.map((item) => item.product), { category: 'one' }), ['a']);
  assert.deepEqual(select(index.map((item) => item.product), { category: 'two' }), ['b']);
});

test('sorting is stable, leaves invalid dates last, and never mutates source records or index', () => {
  const products = Object.freeze([
    Object.freeze(product('b', futureDate(1), { productName: 'Apple' })),
    Object.freeze(product('a', futureDate(1), { productName: 'Apple' })),
    Object.freeze(product('z', futureDate(0), { productName: 'Zebra' })),
    Object.freeze(product('c', futureDate(2), { productName: 'Banana' })),
    Object.freeze(product('bad', 'invalid', { productName: 'Unknown' })),
  ]);
  const index = Object.freeze(indexExpiryProducts(products));
  const original = JSON.stringify(index);
  assert.deepEqual(select(products, { sort: 'nearest' }), ['z', 'a', 'b', 'c', 'bad']);
  assert.deepEqual(select(products, { sort: 'latest' }), ['c', 'a', 'b', 'z', 'bad']);
  assert.deepEqual(select(products, { sort: 'name' }), ['a', 'b', 'c', 'bad', 'z']);
  const output = filterExpiryProducts(index, DEFAULT_EXPIRY_FILTERS, 'active', today);
  assert.equal(output[0], products[2]);
  assert.equal(JSON.stringify(index), original);
});

test('status uses calendar days while preserving reminder rule thresholds and disposal state', () => {
  for (const [offset, status] of [[-1, 'EXPIRED'], [0, 'CRITICAL'], [3, 'CRITICAL'], [4, 'WARNING'], [7, 'WARNING'], [8, 'NOTICE'], [10, 'NOTICE'], [11, 'OK']]) {
    assert.deepEqual(getExpiryStatus(product('p', futureDate(offset)), today), { daysUntilExpiry: offset, status });
  }
  assert.equal(getExpiryStatus(product('p', futureDate(20), { categoryReminderDays: [7, 30, 15] }), today).status, 'NOTICE');
  assert.equal(getExpiryStatus(product('p', futureDate(5), { categoryReminderDays: [30] }), today).status, 'CRITICAL');
  assert.equal(getExpiryStatus(product('p', futureDate(-1), { isDisposed: true }), today).status, 'DISPOSED');
  assert.deepEqual(getExpiryStatus(product('p', 'invalid'), today), { daysUntilExpiry: null, status: 'OK' });
  assert.deepEqual(getExpiryStatus(product('p', 'invalid', { isDisposed: true }), today), { daysUntilExpiry: null, status: 'DISPOSED' });
});

test('default filters reset every selection and preserve missing metadata without crashing', () => {
  assert.deepEqual(DEFAULT_EXPIRY_FILTERS, {
    search: '', category: null, datePreset: 'all', startDate: '', endDate: '', sort: 'nearest',
  });
  assert.deepEqual(getExpiryFacets([], 'active', today), { categories: [] });
  assert.deepEqual(getExpiryCounts([], today), { all: 0, expired: 0, expiringSoon: 0, disposed: 0 });
  assert.deepEqual(select([]), []);
  assert.deepEqual(select([product('plain', futureDate(1))]), ['plain']);
});
