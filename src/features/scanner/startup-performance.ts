// Begins at JS module evaluation, not process creation. Native release traces
// are still required for the total cold-launch measurement.
const started = performance.now();
let usableMs: number | null = null;
export function markUsableStartup() { usableMs ??= performance.now() - started; }
export function startupDiagnostics() { return { jsToUsableMs: usableMs }; }
