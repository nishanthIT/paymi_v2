/** Supplier zero is an unknown amount. Explicit bundle free-item flags are separate. */
export function positivePrice(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}
export function formatProductPrice(value: unknown): string {
  const price = positivePrice(value);
  return price === null ? 'No price' : `£${price.toFixed(2)}`;
}
