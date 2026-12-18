import { beforeAll, describe, expect, test } from "bun:test";
import ExcelJS from "exceljs";
import { readWorkbook } from "../server/modules/quotes/workbook";
import { parseQuotation, issueSeverity } from "../server/modules/quotes/parse";
import { netUnitPrice } from "../server/modules/quotes/store";
import { createApp } from "../server/app";
import * as quotes from "../server/modules/quotes";
import { freshDb } from "./helpers";

const FAKE = { model: "fake" as const };

async function buildXlsx(setup: (wb: ExcelJS.Workbook) => void): Promise<Uint8Array<ArrayBuffer>> {
  const wb = new ExcelJS.Workbook();
  setup(wb);
  const buf = await wb.xlsx.writeBuffer();
  const ab = new ArrayBuffer(buf.byteLength);
  new Uint8Array(ab).set(new Uint8Array(buf));
  return new Uint8Array(ab);
}

describe("P0 XLSX parser hardening — synthetic unseen spreadsheets", () => {
  test("year and version numbers in price headers do not become quantity tiers or override Qty column", async () => {
    const bytes = await buildXlsx((wb) => {
      const ws = wb.addWorksheet("Quote 2026");
      ws.addRow(["Item Code", "Order Qty", "Unit Price USD 2026", "Price List V2"]);
      ws.addRow(["MB013-OBS-XL", 500, 18.5, 19.0]);
    });
    const parsed = await parseQuotation(await readWorkbook(bytes), FAKE);
    expect(parsed.lines).toHaveLength(1);
    expect(parsed.lines[0]!.tiers).toEqual([{ minQty: 500, unitPrice: 18.5 }]);
    expect(parsed.lines[0]!.tiers.some((t) => t.minQty === 2026 || t.minQty === 2)).toBe(false);
    expect(parsed.currency).toBe("USD");
  });

  test("year range in single price header without Qty column marks missingQty instead of inventing qty=2025", async () => {
    const bytes = await buildXlsx((wb) => {
      const ws = wb.addWorksheet("Prices");
      ws.addRow(["SKU", "Unit Cost 2025/2026"]);
      ws.addRow(["MB013-OBS-XL", 22.0]);
    });
    const parsed = await parseQuotation(await readWorkbook(bytes), FAKE);
    expect(parsed.lines).toHaveLength(1);
    expect(parsed.lines[0]!.tiers[0]!.missingQty).toBe(true);
    expect(parsed.lines[0]!.tiers[0]!.unitPrice).toBe(22.0);
    expect(parsed.issues.map((i) => i.kind)).toContain("missing-quantity");
  });

  test("multiple independent tables on the same worksheet are both preserved even if Table 2 has a stronger header", async () => {
    const bytes = await buildXlsx((wb) => {
      const ws = wb.addWorksheet("Combined");
      // Table 1: minimal 3-column header (lower score than Table 2)
      ws.addRow(["SKU", "Qty", "Price"]);
      ws.addRow(["AB001-RED-M", 300, 14.0]);
      ws.addRow(["Subtotal", "", 4200]);
      ws.addRow([]);
      // Table 2: richer 5-column header in a completely different column order
      ws.addRow(["Total", "Unit Price", "Description", "MOQ", "Style Code"]);
      ws.addRow([10000, 20.0, "Heavy Knit", 500, "CD002-BLK-L"]);
    });
    const parsed = await parseQuotation(await readWorkbook(bytes), FAKE);
    const skus = parsed.lines.map((l) => l.rawSku);
    expect(skus).toContain("AB001-RED-M");
    expect(skus).toContain("CD002-BLK-L");
    expect(parsed.lines.find((l) => l.rawSku === "AB001-RED-M")!.tiers).toEqual([{ minQty: 300, unitPrice: 14.0 }]);
    expect(parsed.lines.find((l) => l.rawSku === "CD002-BLK-L")!.tiers).toEqual([{ minQty: 500, unitPrice: 20.0 }]);
  });

  test("merged multi-row headers are flattened and parsed accurately", async () => {
    const bytes = await buildXlsx((wb) => {
      const ws = wb.addWorksheet("Merged");
      ws.addRow(["Product", "Product", "Pricing", "Pricing"]);
      ws.mergeCells("A1:B1");
      ws.mergeCells("C1:D1");
      ws.addRow(["SKU", "Description", "Qty", "Unit Price"]);
      ws.addRow(["EF003-NVY-S", "Denim Jacket", 400, 31.25]);
    });
    const parsed = await parseQuotation(await readWorkbook(bytes), FAKE);
    expect(parsed.lines).toHaveLength(1);
    expect(parsed.lines[0]!.rawSku).toBe("EF003-NVY-S");
    expect(parsed.lines[0]!.tiers).toEqual([{ minQty: 400, unitPrice: 31.25 }]);
  });

  test("localized numbers across US, EU, and BRL formats are parsed according to context", async () => {
    const bytesUs = await buildXlsx((wb) => {
      const ws = wb.addWorksheet("US");
      ws.addRow(["SKU", "Qty", "Unit Price"]);
      ws.addRow(["US001-BLK-M", "1,000", "USD 12.50"]);
      ws.addRow(["US002-BLK-M", "2,500", "$1,000.50"]);
    });
    const parsedUs = await parseQuotation(await readWorkbook(bytesUs), FAKE);
    expect(parsedUs.currency).toBe("USD");
    expect(parsedUs.lines[0]!.tiers).toEqual([{ minQty: 1000, unitPrice: 12.5 }]);
    expect(parsedUs.lines[1]!.tiers).toEqual([{ minQty: 2500, unitPrice: 1000.5 }]);

    const bytesEu = await buildXlsx((wb) => {
      const ws = wb.addWorksheet("EU");
      ws.addRow(["SKU", "Qty", "Unit Price"]);
      ws.addRow(["EU001-WHT-L", "1.000", "€ 12,50"]);
      ws.addRow(["EU002-WHT-L", "2.000", "€ 1.000,50"]);
      ws.addRow(["EU003-WHT-L", "500", "45,50"]);
    });
    const parsedEu = await parseQuotation(await readWorkbook(bytesEu), FAKE);
    expect(parsedEu.currency).toBe("EUR");
    expect(parsedEu.lines[0]!.tiers).toEqual([{ minQty: 1000, unitPrice: 12.5 }]);
    expect(parsedEu.lines[1]!.tiers).toEqual([{ minQty: 2000, unitPrice: 1000.5 }]);
    expect(parsedEu.lines[2]!.tiers).toEqual([{ minQty: 500, unitPrice: 45.5 }]);

    const bytesBr = await buildXlsx((wb) => {
      const ws = wb.addWorksheet("BR");
      ws.addRow(["SKU", "Qty", "Unit Price"]);
      ws.addRow(["BR001-GRN-S", "1.000", "R$ 1.250,90"]);
    });
    const parsedBr = await parseQuotation(await readWorkbook(bytesBr), FAKE);
    expect(parsedBr.currency).toBe("BRL");
    expect(parsedBr.lines[0]!.tiers).toEqual([{ minQty: 1000, unitPrice: 1250.9 }]);
  });

  test("discount interpretation handles Excel %, text %, percentage points, already-discounted prices, and rejects >=100%", async () => {
    const bytes = await buildXlsx((wb) => {
      const ws = wb.addWorksheet("Discounts");
      ws.addRow(["SKU", "Qty", "Unit Price", "Discount %", "Total"]);
      // Row 2: Excel fractional 0.05 with % numFmt -> 5% (gross 20 -> net 19, total = 1900)
      const r2 = ws.addRow(["D001-RED-M", 100, 20, 0.05, 1900]);
      r2.getCell(4).numFmt = "0%";
      // Row 3: textual "1%" -> 1% (NOT 100%!)
      ws.addRow(["D002-RED-M", 100, 100, "1%", 9900]);
      // Row 4: numeric percentage points 5 -> 5%
      ws.addRow(["D003-RED-M", 100, 20, 5, 1900]);
      // Row 5: textual "5%" where unit price is ALREADY net (total = qty * unitPrice = 1900, not 1805)
      ws.addRow(["D004-RED-M", 100, 19, "5%", 1900]);
      // Row 6: invalid 100% discount
      ws.addRow(["D005-RED-M", 100, 20, "100%", 0]);
    });
    const parsed = await parseQuotation(await readWorkbook(bytes), FAKE);

    const d1 = parsed.lines.find((l) => l.rawSku === "D001-RED-M")!.tiers[0]!;
    expect(d1.discountPct).toBe(5);
    expect(d1.unitPrice).toBe(20);

    const d2 = parsed.lines.find((l) => l.rawSku === "D002-RED-M")!.tiers[0]!;
    expect(d2.discountPct).toBe(1);
    expect(d2.unitPrice).toBe(100);

    const d3 = parsed.lines.find((l) => l.rawSku === "D003-RED-M")!.tiers[0]!;
    expect(d3.discountPct).toBe(5);

    // Already-discounted unit price must NOT be double-discounted!
    const d4 = parsed.lines.find((l) => l.rawSku === "D004-RED-M")!.tiers[0]!;
    expect(d4.discountIncluded).toBe(true);
    expect(netUnitPrice(d4)).toBe(19);
    expect(parsed.issues.map((i) => i.kind)).toContain("discount-already-included");

    // Invalid 100% discount is flagged as blocking invalid-discount and ignored on the tier
    expect(parsed.issues.map((i) => i.kind)).toContain("invalid-discount");
    expect(issueSeverity("invalid-discount")).toBe("blocking");
  });

  test("conflicting currencies across the workbook emit a blocking conflicting-currency issue", async () => {
    const bytes = await buildXlsx((wb) => {
      const ws = wb.addWorksheet("MultiFX");
      ws.addRow(["SKU", "Qty", "Unit Price"]);
      ws.addRow(["FX001-BLK-M", 500, "USD 15.00"]);
      ws.addRow(["FX002-BLK-M", 500, "€ 14.00"]);
    });
    const parsed = await parseQuotation(await readWorkbook(bytes), FAKE);
    expect(parsed.issues.map((i) => i.kind)).toContain("conflicting-currency");
    expect(issueSeverity("conflicting-currency")).toBe("blocking");
  });

  test("formula cells without cached results are flagged with formula-no-cached-result", async () => {
    const bytes = await buildXlsx((wb) => {
      const ws = wb.addWorksheet("Formulas");
      ws.addRow(["SKU", "Qty", "Unit Price"]);
      const row = ws.addRow(["FM001-BLK-M", 200, null]);
      row.getCell(3).value = { formula: "10*2" } as ExcelJS.CellFormulaValue;
    });
    const parsed = await parseQuotation(await readWorkbook(bytes), FAKE);
    expect(parsed.issues.map((i) => i.kind)).toContain("formula-no-cached-result");
    expect(issueSeverity("formula-no-cached-result")).toBe("blocking");
  });
});

describe("P0 Quotation review enforcement — duplicate canonical SKUs & missing quantities", () => {
  beforeAll(async () => {
    await freshDb();
  });

  test("duplicate canonical SKUs (MB013-OBS-XL and MB013-0BS-XL) block negotiation until one is excluded", async () => {
    const bytes = await buildXlsx((wb) => {
      const ws = wb.addWorksheet("Duplicates");
      ws.addRow(["SKU", "Qty", "Unit Price (USD)"]);
      ws.addRow(["MB013-OBS-XL", 500, 14.0]);
      ws.addRow(["MB013-0BS-XL", 500, 15.5]);
    });

    const app = createApp();
    const form = new FormData();
    form.append("file", new File([bytes], "dup.xlsx", { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
    const upload = await app.request("/api/quotations", { method: "POST", body: form });
    expect(upload.status).toBe(201);
    const created = (await upload.json()) as { id: string };

    const q = await quotes.get(created.id);
    expect(q).not.toBeNull();
    expect(q!.readyToNegotiate).toBe(false);
    expect(q!.blockingIssues.some((i) => i.kind === "duplicate-canonical-sku")).toBe(true);

    // Backend enforces readiness — cannot bypass via direct API call.
    const blocked = await app.request(`/api/quotations/${created.id}/start-negotiation`, { method: "POST" });
    expect(blocked.status).toBe(400);

    // Exclude the duplicate corrected line; negotiation becomes ready.
    const dupLine = q!.lines.find((l) => l.rawSku === "MB013-0BS-XL")!;
    const ex = await app.request(`/api/quotations/${created.id}/lines/${dupLine.id}/exclude`, { method: "POST" });
    expect(ex.status).toBe(200);

    const ready = await quotes.get(created.id);
    expect(ready!.readyToNegotiate).toBe(true);
    expect(ready!.blockingIssues).toHaveLength(0);
  });

  test("missing quantity blocks negotiation until explicitly confirmed via PATCH /lines/:lineId/quantity", async () => {
    const bytes = await buildXlsx((wb) => {
      const ws = wb.addWorksheet("NoQty");
      ws.addRow(["SKU", "Unit Price (USD)"]);
      ws.addRow(["MB013-OBS-XL", 18.0]);
    });

    const app = createApp();
    const form = new FormData();
    form.append("file", new File([bytes], "noqty.xlsx", { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
    const upload = await app.request("/api/quotations", { method: "POST", body: form });
    expect(upload.status).toBe(201);
    const { id } = (await upload.json()) as { id: string };

    const q = await quotes.get(id);
    expect(q!.readyToNegotiate).toBe(false);
    expect(q!.blockingIssues.some((i) => i.kind === "missing-quantity")).toBe(true);

    const blocked = await app.request(`/api/quotations/${id}/start-negotiation`, { method: "POST" });
    expect(blocked.status).toBe(400);

    // Buyer explicitly sets purchase quantity to 750.
    const lineId = q!.lines[0]!.id;
    const setQty = await app.request(`/api/quotations/${id}/lines/${lineId}/quantity`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantity: 750 }),
    });
    expect(setQty.status).toBe(200);

    const ready = await quotes.get(id);
    expect(ready!.readyToNegotiate).toBe(true);
    expect(ready!.lines[0]!.tiers[0]!.minQty).toBe(750);
    expect(ready!.lines[0]!.tiers[0]!.missingQty).toBeFalsy();
  });
});
