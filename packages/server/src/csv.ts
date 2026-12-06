type CsvValue = string | number | boolean | null | undefined;

const PLAIN_NEGATIVE_NUMBER = /^-\d+(\.\d+)?(e[+-]?\d+)?$/i;

function escapeCell(v: CsvValue): string {
  if (v == null) return "";
  let s = String(v);
  // Formula/DDE injection: a spreadsheet app (Excel/Sheets/LibreOffice) treats a cell starting
  // with =, +, -, @, a tab or a carriage return as a formula to evaluate on open. A plain negative
  // number is data, not a formula, so it stays as it is. A leading `'` forces text-literal
  // interpretation in every one of those apps without changing the visible value. Must run
  // before the quote-wrapping below so the prefix survives being wrapped in quotes.
  if (/^[=+@\t\r]/.test(s) || (s.startsWith("-") && !PLAIN_NEGATIVE_NUMBER.test(s))) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** One CSV line with its CRLF, so a large file can be written row by row. */
export function csvRow(values: CsvValue[]): string {
  return values.map(escapeCell).join(",") + "\r\n";
}

/** RFC 4180-ish CSV encoding for the data export. CRLF line endings, quote
 * only fields that need it, keeping small exports readable when opened as plain text too. */
export function toCsv(headers: string[], rows: CsvValue[][]): string {
  return csvRow(headers) + rows.map(csvRow).join("");
}
