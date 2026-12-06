const DECIMAL = /^-?(\d+([.,]\d*)?|[.,]\d+)$/;

/** A typed number, with a decimal comma or a decimal point. Null for empty text or anything that
 *  is not plain decimal digits (no hex, no exponent, no Infinity), so a caller can keep the old
 *  value instead of writing 0. */
export function parseNumberInput(raw: string): number | null {
  const text = raw.trim();
  if (!DECIMAL.test(text)) return null;
  return Number(text.replace(",", "."));
}
