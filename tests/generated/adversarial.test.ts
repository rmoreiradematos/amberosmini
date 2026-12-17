import { afterEach, describe, expect, test } from "bun:test";
import { setFakeResponder } from "../../server/ai/fake-model";
import { parseQuotation, readWorkbook, type ParsedQuote } from "../../server/modules/quotes";
import { allAdversarial, columnsShuffled, currencySymbolsInCells, extraNotesRows, headerMovedDown, nonUsdFile, spanishHeaders, swappedPriceAndQuantity, tiersAsColumns, tiersAsRows, tiersAsSheets } from "./workbooks";

/**
 * Generated adversarial XLSX files (docs/BACKLOG.md: Parser: adversarial test files).
 * Reviewers will upload a spreadsheet we have never seen; these cover the traps
 * the four fixtures hide, built in code so none are checked into fixtures/.
 */
const FAKE = { model: "fake" };

afterEach(() => setFakeResponder(null));

async function parse(bytes: Uint8Array): Promise<ParsedQuote> {
  setFakeResponder(() => {
    throw new Error("the model must not be called for adversarial files with known headers");
  });
  return parseQuotation(await readWorkbook(bytes), FAKE);
}

describe("generated adversarial XLSX files", () => {
  test("every builder yields bytes that parse without throwing", async () => {
    for (const [name, build] of Object.entries(allAdversarial)) {
      const bytes = await build();
      expect(bytes.byteLength).toBeGreaterThan(0);
      const q = await parse(bytes).catch((e) => {
        throw new Error(`${name} threw: ${e instanceof Error ? e.message : String(e)}`);
      });
      expect(q).toBeDefined();
      expect(Array.isArray(q.lines)).toBe(true);
      expect(Array.isArray(q.issues)).toBe(true);
      expect(typeof q.currency).toBe("string");
    }
  });

  test("header moved down under a letterhead still finds the table", async () => {
    const q = await parse(await headerMovedDown());
    expect(q.supplier).toBe("Valden Apparel Co.");
    expect(q.lines).toEqual([
      { rawSku: "AB001-RED-M", tiers: [{ minQty: 1000, unitPrice: 12.5 }] },
      { rawSku: "AB002-RED-M", tiers: [{ minQty: 1000, unitPrice: 9 }] },
    ]);
  });

  test("shuffled columns are read by meaning, not position", async () => {
    const q = await parse(await columnsShuffled());
    expect(q.lines).toEqual([
      { rawSku: "AB001-RED-M", tiers: [{ minQty: 500, unitPrice: 8.5 }] },
      { rawSku: "AB002-RED-M", tiers: [{ minQty: 500, unitPrice: 7.25 }] },
    ]);
    expect(q.issues.filter((i) => i.kind === "swapped-columns")).toEqual([]);
  });

  test("Spanish headers and terms above the table", async () => {
    const q = await parse(await spanishHeaders());
    expect(q.supplier).toBe("Textiles del Sur S.A.");
    expect(q.currency).toBe("USD");
    expect(q.terms).toEqual({ payment: "30/70", leadTimeDays: 60 });
    expect(q.lines).toEqual([
      {
        rawSku: "AB001-RED-M",
        description: "Chaqueta",
        tiers: [
          { minQty: 1000, unitPrice: 12.5 },
          { minQty: 5000, unitPrice: 11 },
        ],
      },
    ]);
  });

  test("extra notes rows outside the table are ignored for lines", async () => {
    const q = await parse(await extraNotesRows());
    expect(q.lines).toEqual([
      { rawSku: "AB001-RED-M", tiers: [{ minQty: 2000, unitPrice: 6.5 }] },
      { rawSku: "AB002-RED-M", tiers: [{ minQty: 2000, unitPrice: 4.2 }] },
    ]);
  });

  test("tiers stacked as rows merge per SKU, sorted by quantity", async () => {
    const q = await parse(await tiersAsRows());
    expect(q.lines).toEqual([
      {
        rawSku: "PHS001-OBS-XL",
        description: "Contour Jr",
        tiers: [
          { minQty: 500, unitPrice: 7.92 },
          { minQty: 5000, unitPrice: 7 },
        ],
      },
      {
        rawSku: "AB001-RED-M",
        description: "Jacket",
        tiers: [
          { minQty: 500, unitPrice: 10 },
          { minQty: 5000, unitPrice: 8.5 },
        ],
      },
    ]);
  });

  test("tiers as columns take quantity from the header; a missing cell skips that tier", async () => {
    const q = await parse(await tiersAsColumns());
    expect(q.lines).toEqual([
      {
        rawSku: "OB006-ICB-S",
        tiers: [
          { minQty: 1000, unitPrice: 49 },
          { minQty: 5000, unitPrice: 45 },
        ],
      },
      { rawSku: "OJ3008-SRD-XL", tiers: [{ minQty: 1000, unitPrice: 60 }] },
    ]);
  });

  test("tiers across sheets merge into one line per SKU", async () => {
    const q = await parse(await tiersAsSheets());
    expect(q.lines).toEqual([
      {
        rawSku: "AB001-RED-M",
        tiers: [
          { minQty: 1000, unitPrice: 45 },
          { minQty: 5000, unitPrice: 40 },
        ],
      },
      {
        rawSku: "AB002-RED-M",
        tiers: [
          { minQty: 1000, unitPrice: 12 },
          { minQty: 5000, unitPrice: 10 },
        ],
      },
    ]);
  });

  test("currency symbols in price cells are stripped to numbers", async () => {
    const q = await parse(await currencySymbolsInCells());
    expect(q.currency).toBe("USD");
    expect(q.lines).toEqual([
      { rawSku: "AB001-RED-M", tiers: [{ minQty: 1000, unitPrice: 12.5 }] },
      { rawSku: "AB002-RED-M", tiers: [{ minQty: 1000, unitPrice: 9 }] },
      { rawSku: "AB003-RED-M", tiers: [{ minQty: 5000, unitPrice: 8 }] },
    ]);
  });

  test("swapped price and quantity columns are fixed and flagged", async () => {
    const q = await parse(await swappedPriceAndQuantity());
    expect(q.lines).toEqual([
      { rawSku: "A", tiers: [{ minQty: 1000, unitPrice: 45 }] },
      { rawSku: "B", tiers: [{ minQty: 500, unitPrice: 78.5 }] },
      { rawSku: "C", tiers: [{ minQty: 350, unitPrice: 12.75 }] },
    ]);
    const swapped = q.issues.filter((i) => i.kind === "swapped-columns");
    expect(swapped).toHaveLength(1);
    expect(swapped[0]!.message).toMatch(/Unit price|Qty/i);
  });

  test("a non-USD file is flagged by currency and amounts are not converted", async () => {
    const q = await parse(await nonUsdFile());
    // Flagged: currency is recorded as EUR (not silently treated as USD).
    expect(q.currency).toBe("EUR");
    expect(q.currency).not.toBe("USD");
    // Not converted: unit prices stay exactly as quoted in EUR.
    expect(q.lines).toEqual([
      { rawSku: "AB001-RED-M", tiers: [{ minQty: 1000, unitPrice: 12.5 }] },
      { rawSku: "AB002-RED-M", tiers: [{ minQty: 1000, unitPrice: 9 }] },
    ]);
    expect(q.issues.map((i) => i.kind)).not.toContain("currency-assumed");
  });
});
