import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { normalizeBarcode } from '../src/features/products/barcode.ts';
import { ScanGate } from '../src/features/scanner/scan-gate.ts';
import { ScannerTimings } from '../src/features/scanner/performance.ts';

const source = readFileSync(new URL('../src/app/(app)/scanner.tsx', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true, target: ts.ScriptTarget.ES2022 },
}).outputText;

// Execute the actual screen handlers with isolated hook state and mocked native
// services. This checks workflow wiring; it is not a native rendering/device test.
function screen({ intent, lookup = async () => sampleProduct, remote = false } = {}) {
  const state = [];
  let cursor = 0;
  const calls = { lookup: [], routes: [], emits: [], toasts: [] };
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: 'Fragment',
    useRef: (value) => state[cursor++] ??= { current: value },
    useState: (initial) => {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], (value) => { state[index] = typeof value === 'function' ? value(state[index]) : value; }];
    },
    useCallback: (callback) => callback,
    useEffect: () => {},
  };
  const router = { back: () => calls.routes.push('back'), replace: (route) => calls.routes.push(route) };
  const components = ['TextField', 'PrimaryButton', 'ProductSheet', 'AddNewProductSheet', 'BundleOfferSheet'];
  const native = Object.fromEntries(['ActivityIndicator', 'Pressable', 'Text', 'View'].map((name) => [name, name]));
  const modules = {
    react,
    'react-native': { ...native, StyleSheet: { create: (styles) => styles, absoluteFill: {} }, Linking: { openSettings: async () => {} } },
    '@expo/vector-icons': { Ionicons: 'Ionicons' },
    'expo-audio': { useAudioPlayer: () => ({ seekTo() {}, play() {} }) },
    'expo-camera': { CameraView: 'CameraView', useCameraPermissions: () => [{ granted: true }, async () => {}] },
    'expo-haptics': { notificationAsync: async () => {}, NotificationFeedbackType: { Success: 'success' } },
    'expo-router': { useRouter: () => router, useLocalSearchParams: () => ({ listId: 'list-1', intent }) },
    'react-native-reanimated': {
      View: 'AnimatedView', Easing: { inOut: () => {}, quad: () => {} },
      useAnimatedStyle: () => ({}), useSharedValue: () => ({ get: () => 0, set() {} }), withRepeat() {}, withTiming() {},
    },
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView' },
    '@/constants/theme': { BorderRadius: {}, Colors: { light: {} }, Spacing: {}, Typography: {} },
    '@/components/ui/toast': { useToast: () => ({ showToast: (...args) => calls.toasts.push(args) }) },
    '@/features/lists/hooks/use-list-details': { useListDetails: () => ({ data: { products: [] } }), useAddProduct: () => ({}) },
    '@/features/lists/hooks/use-product-search': {
      useBarcodeLookup: () => async (barcode, options) => {
        calls.lookup.push({ barcode, options });
        if (remote) options.onRemoteStart();
        return lookup(barcode);
      },
      useSubmitNewProduct: () => ({}),
    },
    '@/features/lists/api': { fetchProductPricing: async product => product },
    '@/features/lists/hooks/use-smart-add': { useSmartAdd: () => ({}) },
    '@/features/scanner/scan-gate': { ScanGate },
    '@/features/scanner/performance': { scannerTimings: new ScannerTimings() },
    '@/features/products/barcode': { normalizeBarcode },
  };
  for (const [feature, name] of [['price-reports', 'Report'], ['waste', 'Waste'], ['labels', 'Label'], ['expiry', 'Expiry']]) {
    modules[`@/features/${feature}/scan-bridge`] = { [`emit${name}Scan`]: (value) => calls.emits.push({ feature, value }) };
  }
  const exported = {};
  runInNewContext(compiled, {
    exports: exported, performance,
    require: (id) => {
      if (modules[id]) return modules[id];
      if (id.endsWith('beep.wav')) return 1;
      if (id.includes('/components/')) return Object.fromEntries(components.map((name) => [name, name]));
      throw new Error(`Unmocked scanner dependency: ${id}`);
    },
  });
  let tree;
  const render = () => { cursor = 0; tree = exported.default(); };
  const find = (type, node = tree) => {
    if (!node || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) return node.map((child) => find(type, child)).find(Boolean);
    return node.type === type ? node : find(type, node.children);
  };
  render();
  return { calls, render, find };
}

const sampleProduct = { id: 'p-1', title: 'Milk', barcode: '0012345678905', img: 'milk.jpg', rrp: 1.75 };

test('cached scan skips network overlay, suppresses concurrent events and allows repeat after sheet close', async () => {
  const app = screen();
  const settings = app.find('CameraView').props.barcodeScannerSettings;
  assert.deepEqual(Array.from(settings.barcodeTypes), ['ean13', 'ean8', 'upc_a', 'upc_e', 'code128', 'code39']);
  const handler = app.find('CameraView').props.onBarcodeScanned;
  const lookup = handler({ data: ' 0012345678905 ' });
  await handler({ data: '0012345678905' });
  assert.equal(app.calls.lookup.length, 1);
  app.render();
  assert.equal(app.find('ActivityIndicator'), undefined);
  assert.equal(typeof app.find('CameraView').props.onBarcodeScanned, 'function');
  await lookup;
  app.render();
  assert.equal(app.find('ProductSheet').props.product, sampleProduct);
  assert.equal(app.find('CameraView').props.barcodeScannerSettings, settings);
  assert.equal(typeof app.find('CameraView').props.onBarcodeScanned, 'function');
  app.find('ProductSheet').props.onClose();
  app.render();
  await app.find('CameraView').props.onBarcodeScanned({ data: '0012345678905' });
  assert.equal(app.calls.lookup.length, 2);
});

test('remote scan keeps existing lookup overlay and camera callback until the result is ready', async () => {
  let resolve;
  const app = screen({ remote: true, lookup: () => new Promise((done) => { resolve = done; }) });
  const pending = app.find('CameraView').props.onBarcodeScanned({ data: sampleProduct.barcode });
  app.render();
  assert.ok(app.find('ActivityIndicator'));
  assert.equal(typeof app.find('CameraView').props.onBarcodeScanned, 'function');
  resolve(sampleProduct);
  await pending;
  app.render();
  assert.equal(app.find('ActivityIndicator'), undefined);
  assert.equal(app.find('ProductSheet').props.visible, true);
});

test('label, report, waste, expiry and comparison scan routes preserve their existing payloads', async () => {
  for (const intent of ['label', 'report', 'waste', 'expiry', 'compare']) {
    const app = screen({ intent });
    await app.find('CameraView').props.onBarcodeScanned({ data: sampleProduct.barcode });
    if (intent === 'label') {
      assert.equal(app.calls.lookup.length, 0);
      assert.equal(app.calls.emits[0].value, sampleProduct.barcode);
    } else {
      assert.notEqual(app.calls.lookup[0].options.requireLive, true, 'every scanner intent must use saved product data first');
      if (intent === 'compare') assert.equal(app.calls.routes[0].params.productId, sampleProduct.id);
      else assert.equal(app.calls.emits[0].value.id, sampleProduct.id);
      if (intent === 'waste') assert.equal(app.calls.emits[0].value.price, sampleProduct.rrp);
    }
    if (intent !== 'compare') assert.deepEqual(app.calls.routes, ['back']);
  }
});

test('unknown barcode opens existing submission sheet; lookup failure restores immediate scanning', async () => {
  const missing = screen({ lookup: async () => null });
  await missing.find('CameraView').props.onBarcodeScanned({ data: 'unknown' });
  missing.render();
  assert.equal(missing.find('AddNewProductSheet').props.visible, true);
  assert.equal(missing.find('AddNewProductSheet').props.barcode, 'unknown');

  const failed = screen({ lookup: async () => { throw new Error('Connection failed'); } });
  await failed.find('CameraView').props.onBarcodeScanned({ data: sampleProduct.barcode });
  failed.render();
  assert.equal(failed.calls.toasts[0][0], 'Connection failed');
  await failed.find('CameraView').props.onBarcodeScanned({ data: sampleProduct.barcode });
  assert.equal(failed.calls.lookup.length, 2);
});
