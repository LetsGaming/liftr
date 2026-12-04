/** Infinity and NaN fail response serialization, so they must never reach a stored column. */
export const finiteOrNull = (value: number | null | undefined): number | null =>
  value != null && Number.isFinite(value) ? value : null;
