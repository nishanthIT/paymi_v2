/** Keep in sync with backend productBarcodes.js: only valid GTINs have aliases. */
export function normalizeBarcode(value: string): string {
  const code = typeof value === 'string' ? value.trim() : '';
  if (!/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/.test(code) || /^0+$/.test(code)) return code;
  let sum = 0;
  for (let i = code.length - 2, weight = 3; i >= 0; i--, weight = 4 - weight) sum += Number(code[i]) * weight;
  return (10 - sum % 10) % 10 === Number(code.at(-1)) ? code.padStart(14, '0') : code;
}
