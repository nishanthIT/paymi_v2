import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// Execute the screen with the Expo Router provider surface. The independent
// React Navigation package has no provider here, as on the reported device.
const source = readFileSync(new URL('../src/app/(app)/cache-storage.tsx', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React,
  esModuleInterop: true, target: ts.ScriptTarget.ES2022 } }).outputText;
function fixture() {
  let cursor = 0, focused = true;
  const hooks = [], queries = [], product = { id: 'p1', title: 'Saved product', barcode: '5000166014793' };
  let data = { pages: [{ products: [product], next: null }] };
  const memo = (fn, deps) => {
    const index = cursor++, old = hooks[index];
    if (!old || deps.some((d, i) => d !== old.deps[i])) hooks[index] = { deps, value: fn() };
    return hooks[index].value;
  };
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }), memo: value => value,
    useMemo: memo, useCallback: (fn, deps) => memo(() => fn, deps), useEffect() {},
    useState: initial => { const i = cursor++; hooks[i] ??= { value: initial }; return [hooks[i].value, value => { hooks[i].value = value; }]; },
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
  };
  const modules = {
    react, '@expo/vector-icons': { Ionicons: 'Icon' },
    'expo-router': { useRouter: () => ({ back() {} }), useIsFocused: () => focused },
    '@react-navigation/native': { useIsFocused: () => { throw Error("Couldn't find a navigation object"); } },
    '@react-native-community/netinfo': { useNetInfo: () => ({ isConnected: true }) },
    '@tanstack/react-query': { useQueryClient: () => ({ invalidateQueries() {} }),
      useQuery: options => { queries.push(options); return options.queryKey.at(-1) === 'summary'
        ? { data: { status: 'ready', storage: { products: 1, bytes: 81920 }, complete: false } } : { data: 100 }; },
      useInfiniteQuery: options => { queries.push(options); return { data, hasNextPage: false }; } },
    'react-native': { ...Object.fromEntries(['ActivityIndicator','FlatList','Pressable','Text','View'].map(v => [v, v])), StyleSheet: { create: v => v }, AppState: { currentState: 'active' } },
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView' },
    '@/components/ui/text-field': { TextField: 'TextField' }, '@/constants/theme': { Colors: { light: {} } },
    '@/contexts/AuthContext': { useAuth: () => ({ user: { id: 'user' } }) },
    '@/features/products/catalog-runtime': { catalogContext: () => ({ scope: 'user-shop', generation: 1 }),
      getCatalogDownload: () => ({ scope: 'user-shop', phase: 'downloading' }), subscribeCatalogDownload() {} },
    '@/features/products/product-request': {}, '@/hooks/use-debounced-value': { useDebouncedValue: v => v },
  };
  const module = { exports: {} };
  runInNewContext(compiled, { module, exports: module.exports, require: key => { assert.ok(modules[key], key); return modules[key]; } });
  return { queries, render: () => { cursor = 0; queries.length = 0; return module.exports.default(); },
    blur: () => { focused = false; }, nextPage: () => { data = { pages: [...data.pages, { products: [{ id: 'p2', title: 'Next' }], next: null }] }; } };
}
const list = tree => tree.children.find(child => child?.type === 'FlatList');
test('cache screen renders under Expo Router and stops queries when unfocused', () => {
  const f = fixture(); const tree = f.render();
  assert.equal(tree.type, 'SafeAreaView'); assert.equal(list(tree).props.data[0].barcode, '5000166014793');
  assert.ok(f.queries.every(q => q.enabled));
  f.blur(); f.render(); assert.ok(f.queries.every(q => !q.enabled));
});
test('progress-only renders keep FlatList rows/render functions stable; new pages update rows', () => {
  const f = fixture(), first = list(f.render()).props, second = list(f.render()).props;
  assert.equal(first.data, second.data); assert.equal(first.renderItem, second.renderItem); assert.equal(first.keyExtractor, second.keyExtractor);
  f.nextPage(); const third = list(f.render()).props;
  assert.notEqual(third.data, first.data); assert.equal(third.data.length, 2);
});
