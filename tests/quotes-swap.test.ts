import { describe, expect, test } from "bun:test";
import { fixSwappedPriceQuantity } from "../server/modules/quotes/swap";

// quotation_4: the column headed 单价 (unit price) holds quotation_3's quantities
// and the column headed 数量 (quantity) holds its prices (docs/PLAN.md).
const quotation4 = [
  { rawSku: "OPP027-BLK-M", unitPrice: 1000, quantity: 45 },
  { rawSku: "MB002-NVY-L", unitPrice: 350, quantity: 78.5 },
  { rawSku: "EKA003-WHT-S", unitPrice: 5000, quantity: 12.75 },
  { rawSku: "PHS008-GRY-32-30", unitPrice: 500, quantity: 31 },
];
const zhHeaders = { unitPrice: "单价", quantity: "数量" };

describe("quotes: swapped price and quantity columns", () => {
  test("quotation_4 gets correct prices and quantities and one swapped-columns issue", () => {
    const { rows, issues } = fixSwappedPriceQuantity(quotation4, zhHeaders);
    expect(rows.map((r) => [r.rawSku, r.unitPrice, r.quantity])).toEqual([
      ["OPP027-BLK-M", 45, 1000],
      ["MB002-NVY-L", 78.5, 350],
      ["EKA003-WHT-S", 12.75, 5000],
      ["PHS008-GRY-32-30", 31, 500],
    ]);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.code).toBe("swapped-columns");
    // The issue explains why, naming both headers.
    expect(issues[0]?.message).toContain("单价");
    expect(issues[0]?.message).toContain("数量");
    expect(issues[0]?.message).toMatch(/decimal/i);
  });

  test("does not mutate the input rows", () => {
    const input = quotation4.map((r) => ({ ...r }));
    fixSwappedPriceQuantity(input, zhHeaders);
    expect(input).toEqual(quotation4);
  });

  test("a correctly labelled file (quotation_3) is left alone", () => {
    const q3 = quotation4.map((r) => ({ ...r, unitPrice: r.quantity, quantity: r.unitPrice }));
    const { rows, issues } = fixSwappedPriceQuantity(q3);
    expect(rows).toEqual(q3);
    expect(issues).toEqual([]);
  });

  test("expensive goods with round prices above the quantities are not swapped", () => {
    // Prices are round and larger than quantities, but no quantity has decimals.
    const machines = [
      { rawSku: "A", unitPrice: 1200, quantity: 50 },
      { rawSku: "B", unitPrice: 3500, quantity: 20 },
      { rawSku: "C", unitPrice: 800, quantity: 100 },
    ];
    const { rows, issues } = fixSwappedPriceQuantity(machines);
    expect(rows).toEqual(machines);
    expect(issues).toEqual([]);
  });

  test("a price column with decimals is never treated as quantities", () => {
    const rows = [
      { rawSku: "A", unitPrice: 1000.5, quantity: 45.5 },
      { rawSku: "B", unitPrice: 350, quantity: 78.5 },
    ];
    expect(fixSwappedPriceQuantity(rows).issues).toEqual([]);
  });

  test("prices that are not round are not treated as quantities", () => {
    const rows = [
      { rawSku: "A", unitPrice: 1013, quantity: 4.5 },
      { rawSku: "B", unitPrice: 377, quantity: 7.5 },
      { rawSku: "C", unitPrice: 5021, quantity: 2.25 },
    ];
    expect(fixSwappedPriceQuantity(rows).issues).toEqual([]);
  });

  test("no rows, no issues", () => {
    expect(fixSwappedPriceQuantity([])).toEqual({ rows: [], issues: [] });
  });
});
