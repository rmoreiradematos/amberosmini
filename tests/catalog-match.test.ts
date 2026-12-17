import { beforeAll, describe, expect, test } from "bun:test";
import * as catalog from "../server/modules/catalog";
import { type CatalogRow, parseCatalogCsv, readCatalogFixture } from "../server/modules/catalog/load";

let products: CatalogRow[];
beforeAll(async () => {
  products = parseCatalogCsv(await readCatalogFixture());
});

const m = (raw: string) => catalog.match(raw, products, "valden");

describe("catalog.match", () => {
  test("an SKU written exactly as in the catalog is exact", () => {
    expect(m("MB002-LGR-M")).toMatchObject({ status: "exact", sku: "MB002-LGR-M" });
  });

  test("case and separators are normalised and reported as a correction", () => {
    const r = m(" mb002 lgr_m ");
    expect(r).toMatchObject({ status: "corrected", sku: "MB002-LGR-M" });
    expect(r.reason).toBeTruthy();
  });

  // The typos named in docs/PLAN.md (quotation_2 and quotation_3), each with a real colour and size.
  const typos: [string, string][] = [
    ["0PP027-SLT-28-24", "OPP027-SLT-28-24"], // zero for O in the family prefix
    ["MBOO2-LGR-M", "MB002-LGR-M"], // O for zero in the family number
    ["EKA03-GLW-S", "EKA003-GLW-S"], // missing zero padding
    ["PHS8-SRD-M", "PHS008-SRD-M"], // missing zero padding
    ["PWW106-DWD-XL", "PWW016-DWD-XL"], // extra digit; colour picks PWW016 over PWW006/PWW010
    ["PWW006-lCB-M", "PWW006-ICB-M"], // lowercase L for I in the colour
    ["MH010-0BS-L", "MH010-OBS-L"], // zero for O in the colour
    ["MH01O-GLW-M", "MH010-GLW-M"], // O for zero in the family number
    ["MB0O2-5RD-XS", "MB002-SRD-XS"], // 5 for S in the colour
    ["EKA0O3-1CB-XL", "EKA003-ICB-XL"], // 1 for I in the colour
    ["PHS008-8AS-L", "PHS008-BAS-L"], // 8 for B in the colour
    ["0PP027/SRD/30.24", "OPP027-SRD-30-24"], // separators and a confusable together
  ];
  for (const [raw, sku] of typos) {
    test(`${raw} → ${sku}`, () => {
      const r = m(raw);
      expect(r).toMatchObject({ status: "corrected", sku });
      expect(r.reason).toContain(sku);
    });
  }

  test("AP004-GLW-28 is ambiguous: the inseam is missing", () => {
    const r = m("AP004-GLW-28");
    expect(r.status).toBe("ambiguous");
    expect(r.sku).toBeUndefined();
    expect(r.candidates).toEqual(["AP004-GLW-28-24", "AP004-GLW-28-26", "AP004-GLW-28-28", "AP004-GLW-28-30"]);
    expect(r.reason).toBeTruthy();
  });

  test("AQ009-0BS-XS is unmatched: no such style, and no near style is guessed", () => {
    const r = m("AQ009-0BS-XS");
    expect(r.status).toBe("unmatched");
    expect(r.sku).toBeUndefined();
    expect(r.reason).toContain("AQ009");
  });

  test("a colour the style does not come in is unmatched", () => {
    expect(m("MH010-SRD-M").status).toBe("unmatched");
  });

  test("scoped to the brand: another brand's SKU is unmatched", () => {
    expect(m("CFS001-ICB-10").status).toBe("unmatched");
    expect(catalog.match("CFS001-ICB-10", products, "solenne")).toMatchObject({ status: "exact", sku: "CFS001-ICB-10" });
  });

  test("malformed catalog rows match exactly but never fuzzily", () => {
    expect(m("as-DWD-30-24")).toMatchObject({ status: "exact", sku: "as-DWD-30-24" });
    expect(m("A5-DWD-30-24").status).toBe("unmatched");
  });

  test("empty input is unmatched", () => {
    expect(m("  ").status).toBe("unmatched");
  });

  test("defaults to env.BRAND", () => {
    expect(catalog.match("MB002-LGR-M", products)).toMatchObject({ status: "exact" });
  });
});
