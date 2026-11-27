/**
 * Synchronous workflow gate: native callbacks can arrive before React commits a
 * state update. Keep the camera/analyzer running while ignoring those callbacks.
 * Only the existing workflow's close/completion action opens the gate again;
 * there is no timer that could prevent an intentional repeat scan.
 */
export class ScanGate {
  private locked = false;

  acquire(barcode: string): boolean {
    if (this.locked || !barcode) return false;
    this.locked = true;
    return true;
  }

  release(): void {
    this.locked = false;
  }
}
