import { afterEach, describe, expect, test } from "bun:test";
import { setFakeResponder, type FakeCall } from "../server/ai/fake-model";
import { parseQuotation, readWorkbook, type Cell, type ParsedQuote, type Sheet } from "../server/modules/quotes";

/**
 * parseQuotation (PLAN step 2, ADR-001): headers by meaning, tiers in rows,
 * columns or sheets, terms anywhere outside the table, and a model only for
 * columns the rules can't place. Tests always run the parser on the fake model.
 */
const FAKE = { model: "fake" };

// The quotations are gitignored challenge data (README); the factory symlinks them into each worktree (factory/git.ts).
const fixture = async (n: number) => {
  const file = Bun.file(new URL(`../fixtures/quotations/quotation_${n}.xlsx`, import.meta.url));
  if (!(await file.exists())) throw new Error(`fixtures/quotations/quotation_${n}.xlsx is missing. The challenge data is not in git: copy it there (see README).`);
  return new Uint8Array(await file.arrayBuffer());
};

const sheet = (name: string, rows: Cell[][]): Sheet => ({ name, rows });
const plain = (q: ParsedQuote) => JSON.parse(JSON.stringify(q)) as ParsedQuote;

/** Records every model call; answers with `reply` (an object to serialise, or an Error to throw). */
function scriptModel(reply: unknown = new Error("the model must not be called")) {
  const calls: FakeCall[] = [];
  setFakeResponder((call) => {
    calls.push(call);
    if (reply instanceof Error) throw reply;
    return JSON.stringify(reply);
  });
  return calls;
}

afterEach(() => setFakeResponder(null));

describe("parseQuotation on the 4 fixtures", () => {
  for (const n of [1, 2, 3, 4]) {
    test(`quotation_${n} parses to tests/fixtures/quotation_${n}.json without a model call`, async () => {
      const calls = scriptModel();
      const parsed = plain(await parseQuotation(await readWorkbook(await fixture(n)), FAKE));
      expect(calls).toHaveLength(0);
      const golden = Bun.file(new URL(`./fixtures/quotation_${n}.json`, import.meta.url));
      if (!(await golden.exists())) {
        // First run writes the golden file and fails, so a person reviews it before it becomes the expectation.
        await Bun.write(golden, `${JSON.stringify(parsed, null, 2)}\n`);
        throw new Error(`Wrote tests/fixtures/quotation_${n}.json: review it, then run the tests again.`);
      }
      expect(parsed).toEqual(await golden.json());
    });
  }

  test("quotation_1: tiers stacked as rows become two tiers per SKU; the letterhead names the supplier", async () => {
    const q = await parseQuotation(await readWorkbook(await fixture(1)), FAKE);
    expect(q.supplier).toBe("Thai Textiles");
    expect(q.lines).toHaveLength(20);
    expect(q.lines[0]).toEqual({ rawSku: "PHS001-OBS-XL", description: "Contour Jr", tiers: [{ minQty: 500, unitPrice: 7.92 }, { minQty: 5000, unitPrice: 7 }] });
    expect(q.terms).toEqual({});
  });

  test("quotation_2: tiers as columns, a missing tier is skipped, footer terms are read", async () => {
    const q = await parseQuotation(await readWorkbook(await fixture(2)), FAKE);
    expect(q.supplier).toBeUndefined();
    expect(q.lines).toHaveLength(25);
    expect(q.lines.find((l) => l.rawSku === "OB006-ICB-S")!.tiers).toEqual([{ minQty: 1000, unitPrice: 49 }, { minQty: 5000, unitPrice: 45 }]);
    expect(q.lines.find((l) => l.rawSku === "OJ3008-SRD-XL")!.tiers).toEqual([{ minQty: 1000, unitPrice: 60 }]);
    expect(q.terms).toEqual({ payment: "30/70", leadTimeDays: 90 });
  });

  test("quotation_3: tiers across two sheets with discounts, key-value header terms", async () => {
    const q = await parseQuotation(await readWorkbook(await fixture(3)), FAKE);
    expect(q.supplier).toBe("Prestige Manufacturing Co., Ltd.");
    expect(q.currency).toBe("USD");
    expect(q.terms).toEqual({ payment: "40/60", leadTimeDays: 60 });
    expect(q.lines).toHaveLength(23);
    expect(q.lines[0]).toEqual({
      rawSku: "OPP017-LGR-28-28",
      tiers: [
        { minQty: 1000, unitPrice: 45, discountPct: 5 },
        { minQty: 5000, unitPrice: 45, discountPct: 10 },
      ],
    });
    // AT006-DWD-L is 5000 @ 6.25 −10% on both sheets: one tier, no issue.
    expect(q.lines.find((l) => l.rawSku === "AT006-DWD-L")!.tiers).toEqual([{ minQty: 5000, unitPrice: 6.25, discountPct: 10 }]);
    // MM025-GLW-L is 5000 @ 17 with 18% on one sheet and 10% on the other: the user decides.
    expect(q.issues.filter((i) => i.kind === "conflicting-tier").map((i) => i.sheet)).toEqual(["Quote 2"]);
  });

  test("quotation_4: Chinese labels and headers", async () => {
    const q = await parseQuotation(await readWorkbook(await fixture(4)), FAKE);
    expect(q.supplier).toBe("Prestige Manufacturing Co., Ltd.");
    expect(q.currency).toBe("USD");
    expect(q.terms).toEqual({ leadTimeDays: 60 });
    expect(q.lines).toHaveLength(23);
    expect(q.lines[0]!.rawSku).toBe("AT008-ICB-L");
    expect(q.lines[0]!.description).toBe("Performance Base Layer Tee");
  });

  test("quotation_4: swapped 单价/数量 columns are fixed and flagged once", async () => {
    const q = await parseQuotation(await readWorkbook(await fixture(4)), FAKE);
    expect(q.lines[0]!.tiers).toEqual([{ minQty: 1000, unitPrice: 45 }]);
    expect(q.lines.find((l) => l.rawSku === "ABC007-SRD-XS")!.tiers).toEqual([{ minQty: 350, unitPrice: 78.5 }]);
    const swapped = q.issues.filter((i) => i.kind === "swapped-columns");
    expect(swapped).toHaveLength(1);
    expect(swapped[0]!.message).toContain("单价");
    expect(swapped[0]!.message).toContain("数量");
  });
});

describe("swapped price and quantity columns in parseQuotation", () => {
  test("correct Chinese headers are not swapped", async () => {
    const q = await parseQuotation(
      [
        sheet("报价", [
          ["货号", "数量", "单价"],
          ["AB001-RED-M", 2000, 8.8],
          ["AB002-RED-M", 500, 12.5],
        ]),
      ],
      FAKE,
    );
    expect(q.lines).toEqual([
      { rawSku: "AB001-RED-M", tiers: [{ minQty: 2000, unitPrice: 8.8 }] },
      { rawSku: "AB002-RED-M", tiers: [{ minQty: 500, unitPrice: 12.5 }] },
    ]);
    expect(q.issues.filter((i) => i.kind === "swapped-columns")).toEqual([]);
  });

  test("mislabelled columns like quotation_4 are swapped; expensive round prices are not", async () => {
    const swapped = await parseQuotation(
      [sheet("S", [["SKU", "单价", "数量"], ["A", 1000, 45], ["B", 500, 78.5]])],
      FAKE,
    );
    expect(swapped.lines).toEqual([
      { rawSku: "A", tiers: [{ minQty: 1000, unitPrice: 45 }] },
      { rawSku: "B", tiers: [{ minQty: 500, unitPrice: 78.5 }] },
    ]);
    expect(swapped.issues.filter((i) => i.kind === "swapped-columns")).toHaveLength(1);

    const ok = await parseQuotation(
      [sheet("S", [["SKU", "Unit price", "Qty"], ["A", 1200, 50], ["B", 3500, 20]])],
      FAKE,
    );
    expect(ok.lines).toEqual([
      { rawSku: "A", tiers: [{ minQty: 50, unitPrice: 1200 }] },
      { rawSku: "B", tiers: [{ minQty: 20, unitPrice: 3500 }] },
    ]);
    expect(ok.issues.filter((i) => i.kind === "swapped-columns")).toEqual([]);
  });
});

describe("header detection by meaning, not position", () => {
  test("Spanish headers, shuffled and moved down under notes, with key-value terms", async () => {
    const q = await parseQuotation(
      [
        sheet("Hoja1", [
          ["Proveedor: Textiles del Sur S.A.", null, null, null],
          ["Moneda: EUR", null, null, null],
          ["Condiciones de pago", "50/50", null, null],
          ["Plazo de entrega", "45 días", null, null],
          [null, null, null, null],
          ["Precio unitario", "Descripción", "Cantidad", "Código"],
          [12.5, "Chaqueta", 1000, "AB001-RED-M"],
          ["€ 11.00", "Chaqueta", 5000, "AB001-RED-M"],
        ]),
      ],
      FAKE,
    );
    expect(plain(q)).toEqual({
      supplier: "Textiles del Sur S.A.",
      currency: "EUR",
      lines: [{ rawSku: "AB001-RED-M", description: "Chaqueta", tiers: [{ minQty: 1000, unitPrice: 12.5 }, { minQty: 5000, unitPrice: 11 }] }],
      terms: { payment: "50/50", leadTimeDays: 45 },
      issues: [],
    });
  });

  test("English synonyms: Style, Product name, MOQ, Cost; a line-number column is not taken for the SKU", async () => {
    const q = await parseQuotation(
      [
        sheet("S", [
          ["Item No.", "Style", "Product name", "MOQ", "Cost (USD)", "Amount"],
          [1, "AB001-RED-M", "Jacket", 300, 9.5, 2850],
          [2, "AB002-RED-M", "Vest", 300, 7, 2100],
          [null, null, null, null, "Total", 4950],
        ]),
      ],
      FAKE,
    );
    expect(q.currency).toBe("USD");
    expect(q.issues).toEqual([]);
    expect(q.lines).toEqual([
      { rawSku: "AB001-RED-M", description: "Jacket", tiers: [{ minQty: 300, unitPrice: 9.5 }] },
      { rawSku: "AB002-RED-M", description: "Vest", tiers: [{ minQty: 300, unitPrice: 7 }] },
    ]);
  });

  test("Chinese headers and a single-cell lead time in weeks", async () => {
    const q = await parseQuotation(
      [
        sheet("报价", [
          ["供应商：华东服装厂", null, null],
          ["货号", "数量", "单价"],
          ["AB001-RED-M", 2000, 8.8],
          ["交货期 6 周", null, null],
        ]),
      ],
      FAKE,
    );
    expect(q.supplier).toBe("华东服装厂");
    expect(q.terms).toEqual({ leadTimeDays: 42 });
    expect(q.lines).toEqual([{ rawSku: "AB001-RED-M", tiers: [{ minQty: 2000, unitPrice: 8.8 }] }]);
  });

  test("footer terms written in one cell: \"Payment 30/70\" and \"Lead Time 90 days\"", async () => {
    const q = await parseQuotation(
      [sheet("S", [["SKU", "Price"], ["AB001-RED-M", 5], [null, null], ["Payment 30/70", null], ["Lead Time 90 days", null]])],
      FAKE,
    );
    expect(q.terms).toEqual({ payment: "30/70", leadTimeDays: 90 });
    expect(q.lines).toHaveLength(1);
  });
});

describe("tiers, discounts and issues", () => {
  test("tiers in columns read their quantity from the header, including \"5k\"", async () => {
    const q = await parseQuotation([sheet("S", [["SKU", "Price @ 1,000 pcs", "Price @ 5k"], ["AB001-RED-M", 10, 9]])], FAKE);
    expect(q.lines[0]!.tiers).toEqual([{ minQty: 1000, unitPrice: 10 }, { minQty: 5000, unitPrice: 9 }]);
  });

  test("tiers spread across sheets merge into one line, sorted by quantity", async () => {
    const q = await parseQuotation(
      [
        sheet("Big", [["SKU", "Qty", "Price"], ["AB001-RED-M", 5000, 8]]),
        sheet("Small", [["SKU", "Qty", "Price"], ["AB001-RED-M", 500, 10], ["AB002-RED-M", 500, 4]]),
      ],
      FAKE,
    );
    expect(q.lines).toEqual([
      { rawSku: "AB001-RED-M", tiers: [{ minQty: 500, unitPrice: 10 }, { minQty: 5000, unitPrice: 8 }] },
      { rawSku: "AB002-RED-M", tiers: [{ minQty: 500, unitPrice: 4 }] },
    ]);
  });

  test("discounts stored as fractions (a cell formatted as %) become percentages", async () => {
    const q = await parseQuotation([sheet("S", [["SKU", "Qty", "Price", "Discount"], ["AB001-RED-M", 100, 10, 0.05], ["AB002-RED-M", 100, 10, 0]])], FAKE);
    expect(q.lines.map((l) => l.tiers[0]!.discountPct)).toEqual([5, 0]);
  });

  test("no currency anywhere: USD is assumed and flagged", async () => {
    const q = await parseQuotation([sheet("S", [["SKU", "Qty", "Price"], ["AB001-RED-M", 100, 10]])], FAKE);
    expect(q.currency).toBe("USD");
    expect(q.issues.map((i) => i.kind)).toEqual(["currency-assumed"]);
  });

  test("a currency in the price header is used", async () => {
    const q = await parseQuotation([sheet("S", [["SKU", "Qty", "Unit price (EUR)"], ["AB001-RED-M", 100, 10]])], FAKE);
    expect(q.currency).toBe("EUR");
    expect(q.issues).toEqual([]);
  });

  test("no quantity column: the tier is marked missingQty and blocks until confirmed", async () => {
    const q = await parseQuotation([sheet("S", [["SKU", "Price"], ["AB001-RED-M", 10]])], FAKE);
    expect(q.lines[0]!.tiers).toEqual([{ minQty: 1, unitPrice: 10, missingQty: true }]);
    expect(q.issues.map((i) => i.kind)).toContain("missing-quantity");
  });

  test("a SKU row without a price is reported, not silently dropped", async () => {
    const q = await parseQuotation([sheet("S", [["SKU", "Qty", "Price"], ["AB001-RED-M", 100, 10], ["AB002-RED-M", 100, "TBC"]])], FAKE);
    expect(q.lines.map((l) => l.rawSku)).toEqual(["AB001-RED-M"]);
    expect(q.issues).toContainEqual(expect.objectContaining({ kind: "no-price", sheet: "S", cell: "A3" }));
  });

  test("a sheet without a table contributes only terms; a workbook without any table says so", async () => {
    const q = await parseQuotation([sheet("Notes", [["Payment terms: 100% upfront"], ["Thanks for your business"]])], FAKE);
    expect(q.lines).toEqual([]);
    expect(q.terms).toEqual({ payment: "100% upfront" });
    expect(q.issues.map((i) => i.kind)).toContain("no-table");
  });
});

describe("model fallback for columns the rules can't place", () => {
  // German is not in the dictionary: "Menge" (quantity) and "Stückpreis" (unit price) can't be placed by rules.
  const grid = () => [sheet("Blatt", [["SKU", "Menge", "Stückpreis"], ["AB001-RED-M", 1000, 12.5], ["AB002-RED-M", 1000, 9]])];

  test("unknown headers go to the model through a structured (JSON) call; its answer is used and flagged for confirmation", async () => {
    const calls = scriptModel({ columns: [{ column: "B", field: "quantity" }, { column: "C", field: "unitPrice" }] });
    const q = await parseQuotation(grid(), FAKE);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.wantsJson).toBe(true);
    expect(calls[0]!.prompt).toContain("Stückpreis");
    expect(calls[0]!.prompt).toContain("12.5");
    expect(q.lines).toEqual([
      { rawSku: "AB001-RED-M", tiers: [{ minQty: 1000, unitPrice: 12.5 }] },
      { rawSku: "AB002-RED-M", tiers: [{ minQty: 1000, unitPrice: 9 }] },
    ]);
    const mapped = q.issues.filter((i) => i.kind === "model-mapped-column");
    expect(mapped).toEqual([
      expect.objectContaining({ sheet: "Blatt", cell: "B1", field: "quantity" }),
      expect.objectContaining({ sheet: "Blatt", cell: "C1", field: "unitPrice" }),
    ]);
  });

  test("a model answer outside the schema, or a failed call, leaves the column unplaced and reported", async () => {
    for (const reply of [{ columns: [{ column: "C", field: "colour" }] }, new Error("network down")]) {
      scriptModel(reply);
      const q = await parseQuotation(grid(), FAKE);
      expect(q.lines).toEqual([]);
      expect(q.issues.filter((i) => i.kind === "unplaced-column").map((i) => i.cell)).toEqual(["B1", "C1"]);
      expect(q.issues.map((i) => i.kind)).toContain("missing-column");
    }
  });

  test("a header fallback that exceeds the timeout leaves the column unplaced and the upload returns", async () => {
    setFakeResponder(async () => {
      await Bun.sleep(300);
      return JSON.stringify({ columns: [{ column: "B", field: "quantity" }, { column: "C", field: "unitPrice" }] });
    });
    const started = performance.now();
    const q = await parseQuotation(grid(), { ...FAKE, headerModelTimeoutMs: 40 });
    expect(performance.now() - started).toBeLessThan(250);
    expect(q.lines).toEqual([]);
    expect(q.issues.filter((i) => i.kind === "unplaced-column").map((i) => i.message).join(" ")).toContain("timed out");
  });

  test("the model can't take a field the rules already placed", async () => {
    scriptModel({ columns: [{ column: "B", field: "sku" }, { column: "C", field: "unitPrice" }] });
    const q = await parseQuotation(grid(), FAKE);
    expect(q.lines.map((l) => l.rawSku)).toEqual(["AB001-RED-M", "AB002-RED-M"]);
    expect(q.issues.filter((i) => i.kind === "unplaced-column").map((i) => i.cell)).toEqual(["B1"]);
  });

  test("columns the rules place, and empty columns, never reach the model", async () => {
    const calls = scriptModel();
    await parseQuotation([sheet("S", [["SKU", null, "Qty", "Price", null], ["AB001-RED-M", null, 10, 1, null]])], FAKE);
    expect(calls).toHaveLength(0);
  });
});

describe("unknown spreadsheets, international numbers, multi-table sheets, formulas and discounts", () => {
  test("all-unknown headers still reach the AI fallback instead of silently dropping the table", async () => {
    const calls = scriptModel({
      columns: [
        { column: "A", field: "sku" },
        { column: "B", field: "quantity" },
        { column: "C", field: "unitPrice" },
      ],
    });
    const q = await parseQuotation(
      [
        sheet("Blatt", [
          ["Artikelnummer", "Menge", "Stückpreis"],
          ["AB001-RED-M", 1000, 12.5],
          ["AB002-RED-M", 2500, 9.25],
        ]),
      ],
      FAKE,
    );
    expect(calls).toHaveLength(1);
    expect(q.lines).toEqual([
      { rawSku: "AB001-RED-M", tiers: [{ minQty: 1000, unitPrice: 12.5 }] },
      { rawSku: "AB002-RED-M", tiers: [{ minQty: 2500, unitPrice: 9.25 }] },
    ]);
  });

  test("parses international European number formatting (1.234,56 and € 42,75)", async () => {
    const q = await parseQuotation(
      [
        sheet("EU", [
          ["SKU", "Qty", "Unit Price", "Total"],
          ["AB001-RED-M", "1.000", "€ 42,75", "€ 42.750,00"],
          ["AB002-RED-M", "1.500", "€ 1.234,56", "€ 1.851.840,00"],
        ]),
      ],
      FAKE,
    );
    expect(q.currency).toBe("EUR");
    expect(q.lines[0]!.tiers[0]).toMatchObject({ minQty: 1000, unitPrice: 42.75 });
    expect(q.lines[1]!.tiers[0]).toMatchObject({ minQty: 1500, unitPrice: 1234.56 });
    expect(q.issues.filter((i) => i.kind === "total-mismatch")).toEqual([]);
  });

  test("handles two-row stacked headers", async () => {
    const q = await parseQuotation(
      [
        sheet("TwoRow", [
          ["Product", "Order", "FOB"],
          ["SKU", "Qty", "Unit Price"],
          ["AB001-RED-M", 500, 18.5],
        ]),
      ],
      FAKE,
    );
    expect(q.lines).toEqual([{ rawSku: "AB001-RED-M", tiers: [{ minQty: 500, unitPrice: 18.5 }] }]);
  });

  test("extracts multiple tables stacked on the same worksheet", async () => {
    const q = await parseQuotation(
      [
        sheet("Combined", [
          ["SKU", "Qty", "Unit Price"],
          ["AB001-RED-M", 500, 10],
          [null, null, null],
          ["SKU", "Qty", "Unit Price"],
          ["AB002-RED-M", 1000, 22],
        ]),
      ],
      FAKE,
    );
    expect(q.lines.map((l) => l.rawSku)).toEqual(["AB001-RED-M", "AB002-RED-M"]);
    expect(q.issues.some((i) => i.kind === "multi-table-sheet")).toBe(true);
  });

  test("validates discount vs spreadsheet total to avoid double-discounting and flags total mismatches", async () => {
    const q = await parseQuotation(
      [
        sheet("Discounts", [
          ["SKU", "Qty", "FOB Price", "Discount", "Total"],
          // Gross 45, 5% discount, Total = 42,750 -> discount NOT yet included in FOB Price
          ["OPP017-LGR-28-28", 1000, 45, "5%", 42750],
          // Price already net (42.75) and Total = 42,750 -> discountAlreadyIncluded
          ["PHS001-OBS-XL", 1000, 42.75, "5%", 42750],
          // Bad total -> flagged as total-mismatch
          ["BAD001-BLK-M", 1000, 45, "5%", 30000],
        ]),
      ],
      FAKE,
    );
    const l1 = q.lines.find((l) => l.rawSku === "OPP017-LGR-28-28")!;
    expect(l1.tiers[0]!.discountPct).toBe(5);
    expect(l1.tiers[0]!.discountIncluded).toBeFalsy();

    const l2 = q.lines.find((l) => l.rawSku === "PHS001-OBS-XL")!;
    expect(l2.tiers[0]!.discountIncluded).toBe(true);

    expect(q.issues.some((i) => i.kind === "total-mismatch")).toBe(true);
  });

  test("flags formulas with missing cached results instead of silently dropping prices", async () => {
    const ExcelJS = (await import("exceljs")).default;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Formulas");
    ws.addRow(["SKU", "Qty", "Unit Price"]);
    ws.addRow(["AB001-RED-M", 100, { formula: "B2*10" }]);
    const buf = new Uint8Array(await wb.xlsx.writeBuffer());
    const sheets = await (await import("../server/modules/quotes/workbook")).readWorkbook(buf);
    const q = await parseQuotation(sheets, FAKE);
    expect(q.issues.some((i) => i.kind === "formula-no-cached-result")).toBe(true);
  });
});
