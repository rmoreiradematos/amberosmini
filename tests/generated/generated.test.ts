import { describe, expect, test } from "bun:test";
import ExcelJS from "exceljs";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build, cases, type ExpectedLine } from "./builders";

const quotesUrl = new URL("../../server/modules/quotes/index.ts", import.meta.url);
const parserReady = existsSync(fileURLToPath(quotesUrl));

type Parsed = {
  currency: string;
  lines: { rawSku: string; tiers: { minQty: number; unitPrice: number }[] }[];
  terms: { payment?: string; leadTimeDays?: number };
  issues: { kind: string; message: string }[];
};
type QuotesApi = {
  readWorkbook: (bytes: Uint8Array) => Promise<unknown>;
  parseQuotation: (grid: unknown) => Promise<Parsed>;
};

const normalise = (lines: ExpectedLine[]) =>
  [...lines]
    .map((l) => ({ rawSku: l.rawSku, tiers: l.tiers.map((t) => ({ minQty: t.minQty, unitPrice: t.unitPrice })).sort((a, b) => a.minQty - b.minQty) }))
    .sort((a, b) => a.rawSku.localeCompare(b.rawSku));

describe("generated adversarial files", () => {
  for (const c of cases) {
    test(`${c.name}: builds a readable XLSX that really contains its trap`, async () => {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load((await build(c)).buffer as ArrayBuffer);
      expect(wb.worksheets.map((w) => w.name)).toEqual(c.sheets.map((s) => s.name));
      expect(c.trap(wb)).toBe(true);
      const text = new Set<string>();
      wb.eachSheet((ws) => ws.eachRow((row) => row.eachCell((cell) => text.add(String(cell.value)))));
      for (const l of c.expect.lines) expect(text.has(l.rawSku)).toBe(true);
    });
  }

  test("cover every trap the card names", () => {
    const names = cases.map((c) => c.name).join(" | ");
    for (const trap of [/header moved down/, /shuffled/, /Spanish/, /notes rows/, /tiers as rows/, /tiers as columns/, /tiers as sheets/, /currency symbols/, /swapped/, /non-USD/]) {
      expect(names).toMatch(trap);
    }
  });
});

describe.skipIf(!parserReady)("parser on generated files", () => {
  const api = async () => (await import(quotesUrl.href)) as QuotesApi;

  for (const c of cases) {
    test(`${c.name}: parses without throwing to the expected structure`, async () => {
      const { readWorkbook, parseQuotation } = await api();
      const bytes = await build(c);
      let parsed: Parsed | undefined;
      let error: unknown;
      try {
        parsed = await parseQuotation(await readWorkbook(bytes));
      } catch (e) {
        error = e;
      }
      expect(error).toBeUndefined();
      expect(parsed!.currency).toBe(c.expect.currency);
      expect(normalise(parsed!.lines)).toEqual(normalise(c.expect.lines));
      const kinds = parsed!.issues.map((i) => i.kind);
      for (const want of c.expect.issues ?? []) {
        expect(kinds.some((k) => (typeof want === "string" ? k === want : want.test(k)))).toBe(true);
      }
      if (c.expect.terms?.payment) expect(parsed!.terms.payment).toContain(c.expect.terms.payment);
      if (c.expect.terms?.leadTimeDays) expect(parsed!.terms.leadTimeDays).toBe(c.expect.terms.leadTimeDays);
    });
  }

  test("a non-USD file keeps its own prices and says so in an issue", async () => {
    const { readWorkbook, parseQuotation } = await api();
    const eur = cases.find((c) => /non-USD/.test(c.name))!;
    const parsed = await parseQuotation(await readWorkbook(await build(eur)));
    expect(parsed.currency).toBe("EUR");
    expect(parsed.issues.some((i) => /currency/.test(i.kind) && /EUR/.test(i.message))).toBe(true);
    expect(normalise(parsed.lines)).toEqual(normalise(eur.expect.lines));
  });
});
