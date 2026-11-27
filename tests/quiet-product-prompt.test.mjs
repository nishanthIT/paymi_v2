import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { positivePrice, formatProductPrice } from '../src/utils/price.ts';

function fixture() {
  const states = [], calls = [], adds = [];
  let cursor = 0;
  const product = { id: 'p1', title: 'Tea', barcode: 'TEA', lowestPrice: 0, availableInShops: 0 };
  const props = { product, visible: true, onClose() {}, onAdd: (...args) => adds.push(args) };
  const packData = { hasOptions: true, options: [
    { productId: 'p1', title: 'Tea', isCurrent: true, price: 2, unitPrice: 2 },
    { productId: 'case', title: 'Tea case', isCurrent: false, price: 10, unitPrice: 1, barcode: 'CASE', sizeLabel: 'Case of 10' },
  ] };
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }), memo: fn => fn,
    useMemo: fn => fn(),
    useState(initial) {
      const index = cursor++;
      if (!(index in states)) states[index] = initial;
      return [states[index], value => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
    },
  };
  const modules = {
    react,
    '@expo/vector-icons': { Ionicons: 'Ionicons' },
    'react-native': { ...Object.fromEntries(['ActivityIndicator', 'Pressable', 'Text', 'TextInput', 'Switch', 'View'].map(v => [v, v])), StyleSheet: { create: v => v } },
    '@/components/ui/product-image': { ProductImage: 'ProductImage' }, '@/components/ui/bottom-sheet': { BottomSheet: 'BottomSheet' },
    '@/components/ui/primary-button': { PrimaryButton: 'PrimaryButton' }, '@/components/ui/size-badge': { SizeBadge: 'SizeBadge' },
    '@/constants/theme': { Colors: { light: {} }, BorderRadius: {}, Spacing: {}, Typography: {}, Shadows: {} },
    '@/utils/pack-size': { formatSizeLabel: () => '' }, '@/utils/price': { positivePrice, formatProductPrice },
    './quantity-stepper': { QuantityStepper: 'QuantityStepper' },
    '../hooks/use-smart-add': {
      usePackOptions: id => { calls.push(['pack', id]); return { data: packData }; },
      usePriceTiers: id => { calls.push(['tier', id]); return { data: { hasTiers: true, basePrice: 2, tiers: [{ quantity: 3, price: 5, unitPrice: 5 / 3 }] } }; },
    },
  };
  function load(name) {
    const source = readFileSync(new URL(`../src/features/lists/components/${name}.tsx`, import.meta.url), 'utf8');
    const module = { exports: {} };
    runInNewContext(ts.transpileModule(source, { compilerOptions: {
      module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true, target: ts.ScriptTarget.ES2022,
    } }).outputText, { module, exports: module.exports, require: key => { assert.ok(modules[key], key); return modules[key]; } });
    return module.exports;
  }
  const { ProductSheet } = load('product-sheet'), { SearchResultCard } = load('search-result-card');
  const render = () => { cursor = 0; calls.length = 0; return ProductSheet(props); };
  return { props, calls, adds, render, search: () => SearchResultCard({ product, onPress() {}, onAdd() {}, isAdding: false, inList: false }) };
}
function all(tree) {
  if (!tree || typeof tree !== 'object') return [];
  if (Array.isArray(tree)) return tree.flatMap(all);
  return [tree, ...tree.children.flatMap(all)];
}
function texts(tree) {
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
  if (!tree || typeof tree !== 'object') return '';
  return (Array.isArray(tree) ? tree : tree.children).map(texts).join(' ');
}
test('scanning opens an identity-only prompt without prices, availability or pricing requests even with saved query data', () => {
  const f = fixture(), tree = f.render();
  assert.deepEqual(f.calls, [['pack', null], ['tier', null]]);
  assert.match(texts(tree), /Tea/);
  assert.doesNotMatch(texts(tree), /£|No price|unavailable|Available in|Best price|Loading/);
  const add = all(tree).find(node => node.type === 'PrimaryButton' && node.props.title === 'Add to List');
  assert.equal(add.props.disabled, false); add.props.onPress();
  assert.equal(f.adds[0][0].id, 'p1'); assert.equal(f.adds[0][1], 1);
});
test('explicit pack options retain variant and quantity-tier choices, then reset on the next scan', () => {
  const f = fixture();
  all(f.render()).find(node => node.props.accessibilityLabel === 'Pack options').props.onPress();
  const expanded = f.render();
  assert.deepEqual(f.calls, [['pack', 'p1'], ['tier', 'p1']]);
  const tier = all(expanded).find(node => node.props.label === 'Pack of 3');
  assert.ok(tier); tier.props.onSelect();
  all(f.render()).find(node => node.type === 'PrimaryButton' && node.props.title === 'Add to List').props.onPress();
  assert.equal(f.adds[0][0].id, 'p1'); assert.equal(f.adds[0][1], 3);
  const variant = all(expanded).find(node => node.props.option?.productId === 'case');
  assert.ok(variant); variant.props.onSelect();
  all(f.render()).find(node => node.type === 'PrimaryButton' && node.props.title === 'Add to List').props.onPress();
  assert.equal(f.adds[1][0].id, 'case');
  f.props.visible = false; f.render();
  f.props.visible = true; f.render(); const reopened = f.render();
  assert.deepEqual(f.calls, [['pack', null], ['tier', null]]);
  assert.doesNotMatch(texts(reopened), /£|unavailable|No price/);
});
test('search results show identity and quick-add without a temporary no-price or shop count', () => {
  const tree = fixture().search();
  assert.match(texts(tree), /Tea/); assert.doesNotMatch(texts(tree), /£|No price|unavailable|shops?/i);
  assert.ok(all(tree).some(node => node.type === 'Pressable' && node.props.onPress));
});
