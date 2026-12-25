// The one CSV writer for the app's exports (#278). Both the projection CSV and
// the History ledger go through it, so they quote and encode alike.

/** The UTF-8 byte-order mark. Excel reads a CSV as UTF-8 only when it starts
 * with this, so without it a "·" in the ages column shows as "¬∑". */
export const CSV_BOM = "\uFEFF";

/** One field, quoted if it holds a comma, a quote or a line break, with any
 * quote inside it doubled. Text in, text out: the caller formats numbers. */
export function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** A whole CSV file as text: the byte-order mark, then the lines joined by
 * `eol`. `trailingNewline` ends the file with one more `eol`. */
export function csvFile(
  lines: string[],
  options: { eol: "\r\n" | "\n"; trailingNewline: boolean },
): string {
  const { eol, trailingNewline } = options;
  return CSV_BOM + lines.join(eol) + (trailingNewline ? eol : "");
}
