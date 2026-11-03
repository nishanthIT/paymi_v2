import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as pending from '../src/features/auth/pending-registration.ts';
import * as delivery from '../src/features/auth/otp-delivery.ts';
import * as validation from '../src/utils/validation.ts';

// Execute the actual screen handlers with persistent React hook slots and
// lightweight platform components. SMTP/network and navigation are controlled.
function screen(file, service = {}) {
  const slots = [];
  const navigation = [];
  let cursor = 0;
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
    Fragment: 'Fragment',
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useEffect() {},
    useCallback: fn => fn,
  };
  const dependencies = {
    react: { __esModule: true, default: react, ...react },
    'react-native': {
      Keyboard: { dismiss() {} }, Platform: { OS: 'ios' }, StyleSheet: { create: x => x },
      ...Object.fromEntries(['KeyboardAvoidingView', 'ScrollView', 'Text', 'TouchableOpacity', 'View', 'Pressable', 'TextInput'].map(x => [x, x])),
    },
    '@expo/vector-icons': { Ionicons: 'Ionicons' },
    'expo-router': { Link: 'Link', useRouter: () => ({ push: href => navigation.push(href), replace: href => navigation.push(href), back: () => navigation.push('back') }) },
    'react-native-reanimated': { __esModule: true, default: { View: 'AnimatedView' }, FadeInUp: { duration: () => ({ delay: () => null }) }, FadeInDown: { duration: () => ({ delay: () => null }) } },
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView' },
    '@/components/ui/primary-button': { PrimaryButton: 'PrimaryButton' },
    '@/components/ui/text-field': { ErrorBanner: 'ErrorBanner', TextField: 'TextField' },
    '@/constants/theme': { Colors: { light: {} }, BorderRadius: {}, Spacing: {}, Typography: {}, Shadows: {} },
    '@/contexts/AuthContext': { useAuth: () => ({ register: service.register }) },
    '@/features/auth/components/otp-input': { OtpInput: 'OtpInput' },
    '@/features/auth/pending-registration': pending,
    '@/features/auth/otp-delivery': delivery,
    '@/features/auth/use-resend-countdown': { useResendCountdown: deadline => delivery.otpResendSeconds(deadline) },
    '@/services/authService': { __esModule: true, default: service },
    '@/utils/validation': validation,
  };
  const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React } }).outputText;
  const module = { exports: {} };
  runInNewContext(compiled, { module, exports: module.exports, Date, require: name => {
    assert.ok(name in dependencies, `Unexpected screen dependency: ${name}`);
    return dependencies[name];
  } });
  let nodes = [];
  return {
    navigation,
    render(props) {
      cursor = 0; nodes = [];
      const visit = node => {
        if (!node || typeof node !== 'object') return;
        nodes.push(node);
        for (const child of node.props.children) visit(child);
      };
      visit((module.exports.default || module.exports.OtpInput)(props));
      return this;
    },
    get(type, predicate = () => true) {
      const node = nodes.find(n => n.type === type && predicate(n.props));
      assert.ok(node, `Missing ${type}`);
      return node.props;
    },
    has(type) { return nodes.some(n => n.type === type); },
    field(label, value) { this.get('TextField', p => p.label === label).onChangeText(value); return this.render(); },
    button(title) { return this.get('PrimaryButton', p => p.title === title); },
    resend() { return this.get('TouchableOpacity', p => p.children.some(child => child?.type === 'Text' && child.props.children.includes('Resend code'))); },
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const details = { name: 'Fixture owner', email: 'owner@example.test', password: 'Fixture-Password123' };

test('resend deadlines use the server wait and elapse while the app is in the background', () => {
  const start = 100000;
  const deadline = delivery.otpResendDeadline({ resendIn: 17 }, start);
  assert.equal(delivery.otpResendSeconds(deadline, start), 17);
  assert.equal(delivery.otpResendSeconds(deadline, start + 9000), 8);
  assert.equal(delivery.otpResendSeconds(deadline, start + 120000), 0);
  assert.equal(delivery.otpResendSeconds(delivery.otpResendDeadline({}, start), start), 60);
  for (const resendIn of [NaN, Infinity, -1, 100000, '17']) {
    assert.equal(delivery.otpResendDeadline({ resendIn }, start), start + 60000);
  }
});

test('failed registration send stays on the form; duplicate submissions cannot send twice', async () => {
  pending.clearPendingRegistration();
  let request = deferred(), calls = 0;
  const form = screen('app/(auth)/register.tsx', { sendRegisterOtp: () => { calls++; return request.promise; } }).render();
  form.field('Full name', details.name).field('Email', details.email).field('Password', details.password).field('Confirm password', details.password);
  const button = form.button('Create Account');
  const sending = button.onPress();
  await button.onPress();
  assert.equal(calls, 1);
  request.reject(new Error('Registration email unavailable. Please retry.'));
  await sending;
  form.render();
  assert.equal(form.get('ErrorBanner').message, 'Registration email unavailable. Please retry.');
  assert.equal(pending.getPendingRegistration(), null);
  assert.deepEqual(form.navigation, []);

  request = deferred();
  const retry = form.button('Create Account').onPress();
  request.resolve({ success: true, resendIn: 17 });
  await retry;
  assert.deepEqual(form.navigation, ['/verify-email']);
  assert.equal(delivery.otpResendSeconds(pending.getPendingRegistration().resendAt), 17);
  pending.clearPendingRegistration();
});

test('verification and resend cannot overlap, failed resends preserve input and allow retry', async () => {
  pending.setPendingRegistration(details, { resendIn: 0 });
  let sending = deferred(), resendCalls = 0, verifyCalls = 0;
  const form = screen('app/(auth)/verify-email.tsx', {
    sendRegisterOtp: () => { resendCalls++; return sending.promise; },
    register: async data => { verifyCalls++; assert.equal(data.resendAt, undefined); },
  }).render();
  form.get('OtpInput').onChange('123456'); form.render();
  const resending = form.resend().onPress();
  await form.resend().onPress();
  await form.get('OtpInput').onComplete('123456');
  assert.equal(resendCalls, 1);
  assert.equal(verifyCalls, 0);
  sending.reject(new Error('Mail temporarily unavailable'));
  await resending; form.render();
  assert.equal(form.get('OtpInput').value, '123456');
  assert.equal(form.get('ErrorBanner').message, 'Mail temporarily unavailable');
  sending = deferred();
  const retry = form.resend().onPress();
  sending.resolve({ success: true, resendIn: 23 });
  await retry; form.render();
  assert.equal(form.get('OtpInput').value, '');
  assert.equal(delivery.otpResendSeconds(pending.getPendingRegistration().resendAt), 23);
  await form.get('OtpInput').onComplete('654321');
  assert.equal(verifyCalls, 1);
  assert.equal(pending.getPendingRegistration(), null);
});

test('recovery send failures stay on email and reset cannot race with resend', async () => {
  let request = deferred(), sendCalls = 0, resetCalls = 0;
  const form = screen('app/(auth)/forgot-password.tsx', {
    forgotPassword: () => { sendCalls++; return request.promise; },
    resetPassword: async () => { resetCalls++; },
  }).render().field('Email', details.email);
  const sending = form.button('Send Reset Code').onPress();
  await form.button('Send Reset Code').onPress();
  assert.equal(sendCalls, 1);
  request.reject(new Error('Password reset email unavailable. Please retry.'));
  await sending; form.render();
  assert.equal(form.has('OtpInput'), false);
  assert.equal(form.get('ErrorBanner').message, 'Password reset email unavailable. Please retry.');

  request = deferred();
  const retry = form.button('Send Reset Code').onPress();
  request.resolve({ success: true, resendIn: 0 });
  await retry; form.render();
  form.get('OtpInput').onChange('123456'); form.render();
  form.field('New password', details.password).field('Confirm new password', details.password);
  request = deferred();
  const resending = form.resend().onPress();
  await form.button('Reset Password').onPress();
  assert.equal(resetCalls, 0);
  request.reject(new Error('Mail temporarily unavailable'));
  await resending; form.render();
  assert.equal(form.get('OtpInput').value, '123456');
  await form.button('Reset Password').onPress(); form.render();
  assert.equal(resetCalls, 1);
  assert.equal(form.has('OtpInput'), false);
  assert.ok(form.button('Back to Sign In'));
});

test('OTP paste accepts separated digits and a disabled input cannot submit', () => {
  const changes = [], completed = [];
  const props = { value: '', onChange: value => changes.push(value), onComplete: value => completed.push(value) };
  const input = screen('features/auth/components/otp-input.tsx').render(props);
  assert.equal(input.get('TextInput').maxLength, undefined);
  input.get('TextInput').onChangeText('123 456');
  assert.deepEqual(changes, ['123456']);
  assert.deepEqual(completed, ['123456']);
  input.render({ ...props, disabled: true });
  input.get('TextInput').onChangeText('654321');
  assert.deepEqual(completed, ['123456']);
});
