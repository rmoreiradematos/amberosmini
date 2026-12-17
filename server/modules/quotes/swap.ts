/**
 * Plausibility check for price and quantity columns (ADR-001).
 *
 * Headers can lie: quotation_4 heads its quantities 单价 (unit price) and its
 * prices 数量 (quantity). Values settle it. A quantity is never fractional and is
 * usually a round number (500, 1000, 5000); a unit price often has cents and is
 * small next to the order size. When the "price" column looks like quantities and
 * the "quantity" column looks like prices, the two are swapped and an issue says why.
 * It swaps only on clear evidence: a fractional quantity alone is not enough, and
 * neither are round prices that are larger than the quantities.
 */

export type QuoteIssue = { code: "swapped-columns"; message: string };

type PriceQty = { unitPrice: number; quantity: number };

/** Share of values that must be multiples of this step to call a column round. */
const ROUND_STEP = 50;
const ROUND_SHARE = 0.8;

const isWhole = (n: number) => Number.isInteger(n);

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function fixSwappedPriceQuantity<T extends PriceQty>(
  rows: T[],
  headers: { unitPrice?: string; quantity?: string } = {},
): { rows: T[]; issues: QuoteIssue[] } {
  if (rows.length === 0) return { rows: [], issues: [] };

  const prices = rows.map((r) => r.unitPrice);
  const quantities = rows.map((r) => r.quantity);

  const pricesWhole = prices.every(isWhole);
  const pricesRound = prices.filter((p) => p > 0 && p % ROUND_STEP === 0).length / prices.length >= ROUND_SHARE;
  const fractional = quantities.filter((q) => !isWhole(q));
  const pricesAboveQuantities = median(prices) > median(quantities);

  if (!(pricesWhole && pricesRound && fractional.length > 0 && pricesAboveQuantities)) {
    return { rows: rows.map((r) => ({ ...r })), issues: [] };
  }

  const priceHeader = headers.unitPrice ? `"${headers.unitPrice}"` : "unit price";
  const qtyHeader = headers.quantity ? `"${headers.quantity}"` : "quantity";
  const message =
    `Swapped the ${priceHeader} and ${qtyHeader} columns: the ${qtyHeader} column has decimal values ` +
    `(${fractional.slice(0, 3).join(", ")}), which a quantity cannot have, while the ${priceHeader} column ` +
    `holds round whole numbers (${prices.slice(0, 3).join(", ")}) larger than them, as quantities are. ` +
    `Check the prices and quantities against the original file.`;

  return {
    rows: rows.map((r) => ({ ...r, unitPrice: r.quantity, quantity: r.unitPrice })),
    issues: [{ code: "swapped-columns", message }],
  };
}
