import test from 'node:test';
import assert from 'node:assert/strict';
import { ScanGate } from '../src/features/scanner/scan-gate.ts';
import { ScannerTimings } from '../src/features/scanner/performance.ts';

test('native frame bursts cannot start duplicate or overlapping workflows before a render', () => {
  const gate = new ScanGate();
  assert.equal(gate.acquire('5012345678900'), true);
  for (let frame = 0; frame < 1000; frame++) {
    assert.equal(gate.acquire('5012345678900'), false);
    assert.equal(gate.acquire('5012345678917'), false);
  }
});

test('workflow completion immediately permits intentional repeat and consecutive product scans', () => {
  const gate = new ScanGate();
  for (const barcode of ['12345678', '12345678', '000012345678', 'ABC-123', '12345678']) {
    assert.equal(gate.acquire(barcode), true);
    assert.equal(gate.acquire(barcode), false);
    gate.release();
  }
});

test('empty callbacks do not acquire the gate; error/cancel recovery is idempotent', () => {
  const gate = new ScanGate();
  assert.equal(gate.acquire(''), false);
  assert.equal(gate.acquire('ABC-123'), true);
  gate.release();
  gate.release();
  assert.equal(gate.acquire('ABC-123'), true);
});

test('scanner stage diagnostics stay bounded and keep lookup separate from positioning', () => {
  const timings = new ScannerTimings(20);
  timings.record('camera-ready-to-event', 500);
  for (let value = 1; value <= 1000; value++) timings.record('event-to-lookup-result', value);
  timings.record('event-to-lookup-result', NaN);
  timings.record('event-to-lookup-result', -1);
  assert.deepEqual(timings.snapshot(), {
    'camera-ready-to-event': { count: 1, p50Ms: 500, p95Ms: 500 },
    'event-to-lookup-result': { count: 20, p50Ms: 990, p95Ms: 999 },
  });
  timings.clear();
  assert.deepEqual(timings.snapshot(), {});
});
