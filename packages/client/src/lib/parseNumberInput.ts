/** A typed number, with a decimal comma or a decimal point. Null for empty or non-numeric text, so
 *  a caller can keep the old value instead of writing 0. */
export function parseNumberInput(raw: string): number | null {
  const text = raw.trim().replace(",", ".");
  if (text === "") return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}
