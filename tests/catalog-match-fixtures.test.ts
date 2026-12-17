import { beforeAll, describe, expect, test } from "bun:test";
import ExcelJS from "exceljs";
import * as catalog from "../server/modules/catalog";
import { type CatalogRow, parseCatalogCsv, readCatalogFixture } from "../server/modules/catalog/load";

/**
 * Runs the matcher over every SKU quoted in the four challenge quotations, so
 * the acceptance criterion is checked against the real files, not a copy of them.
 */
const SKU_SHAPE = /^[A-Za-z0-9]{3,8}-[A-Za-z0-9]{2,4}(-[A-Za-z0-9]{1,3}){0,2}$/;

async function quotedSkus(): Promise<string[]> {
  const skus = new Set<string>();
  for (const n of [1, 2, 3, 4]) {
    const file = new URL(`../fixtures/quotations/quotation_${n}.xlsx`, import.meta.url);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file.pathname);
    wb.eachSheet((ws) =>
      ws.eachRow((row) =>
        row.eachCell((cell) => {
          if (typeof cell.value !== "string") return;
          const v = cell.value.trim();
          if (SKU_SHAPE.test(v) && /[A-Za-z]/.test(v) && /\d/.test(v)) skus.add(v);
        }),
      ),
    );
  }
  return [...skus].sort();
}

// Expected outcome of every quoted SKU that is not written exactly as in the catalog.
const CORRECTED: Record<string, string> = {
  "0PP014-FNV-36-28": "OPP014-FNV-36-28", // zero for O in the prefix
  "0PP027-FNV-28-30": "OPP027-FNV-28-30",
  "MBOO2-LGR-S": "MB002-LGR-S", // O for zero in the number
  "MH01O-OBS-M": "MH010-OBS-M",
  "EKA03-GLW-M": "EKA003-GLW-M", // missing zero padding
  "PHS8-SLT-S": "PHS008-SLT-S",
  "PWW17-GLW-XS": "PWW017-GLW-XS",
  "PWW106-OBS-L": "PWW006-OBS-L", // extra digit: only PWW006 comes in OBS-L
  "MB013-0BS-XL": "MB013-OBS-XL", // zero for O in the colour
  "PWE016-lCB-L": "PWE016-ICB-L", // lowercase L for I in the colour
};

let products: CatalogRow[];
let quoted: string[];
beforeAll(async () => {
  products = parseCatalogCsv(await readCatalogFixture());
  quoted = await quotedSkus();
});

describe("catalog.match over the quotation fixtures", () => {
  test("every quoted SKU is exact, or ends as expected", () => {
    const outcomes = Object.fromEntries(
      quoted.map((raw) => {
        const r = catalog.match(raw, products, "valden");
        return [raw, r.status === "exact" ? "exact" : `${r.status}:${r.sku ?? (r.candidates ?? []).join(",")}`];
      }),
    );
    const expected = Object.fromEntries(
      quoted.map((raw) => {
        if (raw === "AP004-GLW-28") return [raw, "ambiguous:AP004-GLW-28-24,AP004-GLW-28-26,AP004-GLW-28-28,AP004-GLW-28-30"];
        if (raw === "AQ009-0BS-XS") return [raw, "unmatched:"];
        return [raw, CORRECTED[raw] ? `corrected:${CORRECTED[raw]}` : "exact"];
      }),
    );
    expect(outcomes).toEqual(expected);
  });

  // The 12 typos of docs/PLAN.md: 7 in quotation_2, 5 in quotation_3 (3 corrected, 1 ambiguous, 1 unmatched).
  test("the fixtures hold 12 typos: 10 corrected, one ambiguous, one unmatched", () => {
    expect(Object.keys(CORRECTED)).toHaveLength(10);
    for (const raw of [...Object.keys(CORRECTED), "AP004-GLW-28", "AQ009-0BS-XS"]) expect(quoted).toContain(raw);
  });
});
