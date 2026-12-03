import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// Run the real hook's event handlers with persistent state, without a native UI.
function harness(os = 'ios') {
  const state = [];
  let cursor = 0;
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = initial;
      return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value; }];
    },
    useRef(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = { current: initial };
      return state[i];
    },
  };
  const calls = [];
  let finish;
  const dependencies = {
    react: { ...react, default: react },
    'react-native': { Platform: { OS: os }, Pressable: 'Pressable', View: 'View', Text: 'Text', StyleSheet: { create: x => x } },
    '@expo/vector-icons': { MaterialCommunityIcons: 'Icon' },
    '@/components/ui/bottom-sheet': { BottomSheet: 'BottomSheet' },
    '@/components/ui/toast': { useToast: () => ({ showToast() {} }) },
    '../tokens': { LabelTokens: {} },
    '../export/output': {
      canShareFiles: () => os !== 'web',
      outputLabels: (...args) => { calls.push(args); return new Promise(resolve => { finish = resolve; }); },
      outputMessage: () => ({ text: 'Done', type: 'info' }),
    },
  };
  const source = readFileSync(new URL('../src/features/labels/components/label-output.tsx', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React } }).outputText;
  const module = { exports: {} };
  runInNewContext(compiled, { module, exports: module.exports, require(name) {
    assert.ok(name in dependencies, `Unexpected dependency ${name}`);
    return dependencies[name];
  } });
  return { calls, finish: value => finish(value), render() { cursor = 0; return module.exports.useLabelOutput(); } };
}
const job = { title: 'Test labels', pages: [{ widthMm: 210, heightMm: 297, nodes: [], warnings: [] }] };
const text = node => typeof node === 'string' ? node : (node?.props?.children || []).map(text).join(' ');
function button(node, label) {
  if (node?.type === 'Pressable' && text(node).includes(label)) return node;
  for (const child of node?.props?.children || []) {
    const found = button(child, label);
    if (found) return found;
  }
}

test('native Save PDF waits for modal dismissal, prevents duplicate taps, then reports the result', async () => {
  const h = harness();
  const results = [];
  h.render().start(job, result => results.push(result));
  let output = h.render();
  const save = button(output.sheet, 'Save or share PDF');
  save.props.onPress();
  save.props.onPress();
  output = h.render();
  assert.equal(output.sheet.props.visible, false);
  assert.equal(h.calls.length, 0, 'native share cannot start while the modal is closing');
  output.start(job);
  assert.equal(h.render().sheet.props.visible, false, 'a queued export blocks new jobs');
  output.sheet.props.onDismiss();
  output.sheet.props.onDismiss();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0][1], 'share');
  assert.equal(h.render().busy, true);
  h.finish('shared');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(results, ['shared']);
  assert.equal(h.render().busy, false);
});

test('closing the export chooser does not start a print or PDF job', () => {
  const h = harness();
  h.render().start(job);
  h.render().sheet.props.onClose();
  h.render().sheet.props.onDismiss();
  assert.equal(h.calls.length, 0);
});

test('web export keeps the initiating click and does not wait for a native sheet', async () => {
  const h = harness('web');
  h.render().start(job);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0][1], 'print');
  h.finish('print_dialog');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.render().busy, false);
});
