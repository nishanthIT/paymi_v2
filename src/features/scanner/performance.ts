export type ScannerTimingStage =
  | 'camera-ready-to-event'
  | 'resume-to-event'
  | 'event-to-lookup-result';

/**
 * Diagnostic timings only; no barcodes or user data are retained. The first
 * two intervals include product positioning and native-to-JS delivery, so they
 * must never be reported as pure camera recognition latency.
 */
export class ScannerTimings {
  private readonly samples = new Map<ScannerTimingStage, number[]>();

  constructor(private readonly capacity = 128) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error('Invalid sample capacity');
  }

  record(stage: ScannerTimingStage, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    const values = this.samples.get(stage) ?? [];
    if (values.length === this.capacity) values.shift();
    values.push(durationMs);
    this.samples.set(stage, values);
  }

  snapshot() {
    return Object.fromEntries([...this.samples.entries()].map(([stage, samples]) => {
      const sorted = [...samples].sort((a, b) => a - b);
      const percentile = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1];
      return [stage, { count: sorted.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95) }];
    }));
  }

  clear(): void {
    this.samples.clear();
  }
}

export const scannerTimings = new ScannerTimings();
