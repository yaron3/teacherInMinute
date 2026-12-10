// Some stored currencies are not clean ISO codes: older pricing documents
// and the checkouts made from them hold the code with its JSON quotes
// (`"ILS"`), a lowercase code, or stray spaces. Formatting such a value with
// Intl throws ("Invalid currency code"), and summing by it would split one
// currency into two. Read every stored currency through this.

/** The 3-letter ISO code in `raw`, upper-cased, or `fallback` if there is none. */
export function normalizeCurrencyCode(raw: unknown, fallback = "USD"): string {
  const code = String(raw ?? "").replace(/[^A-Za-z]/g, "").toUpperCase();
  return code.length === 3 ? code : fallback;
}
