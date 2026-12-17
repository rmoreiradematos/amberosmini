import { describe, expect, test } from "bun:test";
import { Workbook } from "exceljs";
import { readWorkbook, type Cell, type Sheet } from "../server/modules/quotes";
import { MAX_ROWS } from "../server/modules/quotes/workbook";

async function build(fill: (wb: Workbook) => void): Promise<Uint8Array> {
  const wb = new Workbook();
  fill(wb);
  return new Uint8Array(await wb.xlsx.writeBuffer());
}

// The quotations are gitignored challenge data (README); the factory symlinks them into each worktree (factory/git.ts).
const fixture = async (n: number) => {
  const file = Bun.file(new URL(`../fixtures/quotations/quotation_${n}.xlsx`, import.meta.url));
  if (!(await file.exists())) throw new Error(`fixtures/quotations/quotation_${n}.xlsx is missing. The challenge data is not in git: copy it there (see README).`);
  return new Uint8Array(await file.arrayBuffer());
};

const cells = (sheets: Sheet[]): Cell[] => sheets.flatMap((s) => s.rows.flat());

describe("readWorkbook on built workbooks", () => {
  test("returns every sheet, in order, with A1 at rows[0][0]", async () => {
    const bytes = await build((wb) => {
      wb.addWorksheet("Quote 1").getCell("A1").value = "SKU";
      wb.addWorksheet("Quote 2").getCell("B2").value = 5;
    });
    const sheets = await readWorkbook(bytes);
    expect(sheets.map((s) => s.name)).toEqual(["Quote 1", "Quote 2"]);
    expect(sheets[0]!.rows).toEqual([["SKU"]]);
    expect(sheets[1]!.rows).toEqual([
      [null, null],
      [null, 5],
    ]);
  });

  test("rejects a grid taller than the parse cap", async () => {
    const bytes = await build((wb) => {
      wb.addWorksheet("Huge").getCell(MAX_ROWS + 1, 1).value = "SKU";
    });
    await expect(readWorkbook(bytes)).rejects.toThrow("too large");
  });

  test("formulas become their cached values, not formula objects", async () => {
    const bytes = await build((wb) => {
      const ws = wb.addWorksheet("S");
      ws.getCell("A1").value = 2;
      ws.getCell("B1").value = 3;
      ws.getCell("C1").value = { formula: "A1*B1", result: 6 };
      ws.getCell("D1").value = { formula: "\"x\"&A1", result: "x2" };
      ws.getCell("E1").value = { formula: "1/0", result: { error: "#DIV/0!" } };
      ws.getCell("F1").value = { formula: "A1+1" };
      ws.getCell("G1").value = "end";
    });
    const [s] = await readWorkbook(bytes);
    expect(s!.rows).toEqual([[2, 3, 6, "x2", "#DIV/0!", null, "end"]]);
  });

  test("merged cells repeat the top-left value across the whole range", async () => {
    const bytes = await build((wb) => {
      const ws = wb.addWorksheet("S");
      ws.getCell("A1").value = "Valden Supplier Ltd";
      ws.mergeCells("A1:C2");
      ws.getCell("A3").value = "SKU";
    });
    const [s] = await readWorkbook(bytes);
    expect(s!.rows).toEqual([
      ["Valden Supplier Ltd", "Valden Supplier Ltd", "Valden Supplier Ltd"],
      ["Valden Supplier Ltd", "Valden Supplier Ltd", "Valden Supplier Ltd"],
      ["SKU", null, null],
    ]);
  });

  test("keeps empty rows and columns in place, pads rows to the same width and drops trailing blanks", async () => {
    const bytes = await build((wb) => {
      const ws = wb.addWorksheet("S");
      ws.getCell("B2").value = "a";
      ws.getCell("D4").value = 1;
      ws.getCell("F8").value = "   ";
      ws.getCell("G9").value = "";
    });
    const [s] = await readWorkbook(bytes);
    expect(s!.rows).toEqual([
      [null, null, null, null],
      [null, "a", null, null],
      [null, null, null, null],
      [null, null, null, 1],
    ]);
  });

  test("an empty sheet is an empty grid", async () => {
    const [s] = await readWorkbook(await build((wb) => void wb.addWorksheet("Blank")));
    expect(s).toEqual({ name: "Blank", rows: [] });
  });

  test("numbers stored as text become numbers; codes with leading zeros stay text", async () => {
    const bytes = await build((wb) => {
      const ws = wb.addWorksheet("S");
      ws.getRow(1).values = ["1000", " 45.5 ", "1,000", "-3", "5,000.25", "007", "0.5", "0PP027", "12 pcs", "1,00"];
    });
    const [s] = await readWorkbook(bytes);
    expect(s!.rows).toEqual([[1000, 45.5, 1000, -3, 5000.25, "007", 0.5, "0PP027", "12 pcs", "1,00"]]);
  });

  test("a formula's text result follows the same rule as typed text", async () => {
    const bytes = await build((wb) => {
      const ws = wb.addWorksheet("S");
      ws.getCell("A1").value = { formula: "TEXT(1000,\"0\")", result: "1000" };
      ws.getCell("B1").value = { formula: "TEXT(7,\"000\")", result: "007" };
      ws.getCell("C1").value = "123";
    });
    const [s] = await readWorkbook(bytes);
    expect(s!.rows).toEqual([[1000, "007", 123]]);
  });

  test("rich text and hyperlinks become plain text; strings are trimmed", async () => {
    const bytes = await build((wb) => {
      const ws = wb.addWorksheet("S");
      ws.getCell("A1").value = { richText: [{ text: "Unit " }, { text: "Price", font: { bold: true } }] };
      ws.getCell("B1").value = { text: "site", hyperlink: "https://example.com" };
      ws.getCell("C1").value = "  Lead Time 90 days  ";
      ws.getCell("D1").value = true;
    });
    const [s] = await readWorkbook(bytes);
    expect(s!.rows).toEqual([["Unit Price", "site", "Lead Time 90 days", true]]);
  });

  test("accepts an ArrayBuffer as well as bytes", async () => {
    const bytes = await build((wb) => void (wb.addWorksheet("S").getCell("A1").value = 1));
    const [s] = await readWorkbook(bytes.slice().buffer);
    expect(s!.rows).toEqual([[1]]);
  });
});

describe("readWorkbook on the 4 fixtures", () => {
  const scalar = (v: Cell) => v === null || ["string", "number", "boolean"].includes(typeof v) || v instanceof Date;
  const numericText = (v: Cell) => typeof v === "string" && /^[-+]?\d+(\.\d+)?$/.test(v) && !/^[-+]?0\d/.test(v);

  for (const n of [1, 2, 3, 4]) {
    test(`quotation_${n}: every sheet is a rectangular grid of plain values with no numbers left as text`, async () => {
      const sheets = await readWorkbook(await fixture(n));
      expect(sheets.length).toBeGreaterThan(0);
      for (const s of sheets) {
        const width = s.rows[0]?.length ?? 0;
        for (const row of s.rows) expect(row.length).toBe(width);
        expect(s.rows.flat().every(scalar)).toBe(true);
        expect(s.rows.flat().some(numericText)).toBe(false);
      }
    });

    test(`quotation_${n}: formula cells hold their cached values and merged cells their master's value`, async () => {
      const bytes = await fixture(n);
      const sheets = await readWorkbook(bytes);
      const wb = new Workbook();
      await wb.xlsx.load(bytes.slice().buffer);
      let merged = 0;
      let formulas = 0;
      wb.worksheets.forEach((ws, i) => {
        const rows = sheets[i]!.rows;
        const at = (r: number, c: number) => rows[r - 1]?.[c - 1] ?? null;
        ws.eachRow({ includeEmpty: true }, (row, r) =>
          row.eachCell({ includeEmpty: true }, (cell, c) => {
            if (cell.isMerged) {
              merged++;
              expect(at(r, c)).toEqual(at(Number(cell.master.row), Number(cell.master.col)));
            }
            const v = cell.value as { formula?: string; sharedFormula?: string; result?: unknown } | null;
            if (v && typeof v === "object" && ("formula" in v || "sharedFormula" in v) && typeof v.result === "number") {
              formulas++;
              expect(at(r, c)).toBe(v.result);
            }
          }),
        );
      });
      if (n === 1) expect(merged).toBeGreaterThan(0);
      if (n === 3) expect(formulas).toBeGreaterThan(0);
    });
  }

  test("quotation_1: the letterhead's merged cells are expanded and the header sits on row 16", async () => {
    const [s] = await readWorkbook(await fixture(1));
    const row16 = s!.rows[15]!.filter((v) => v !== null);
    expect(row16.length).toBeGreaterThan(2);
    expect(row16.every((v) => typeof v === "string")).toBe(true);
  });

  test("quotation_2: the bare table starts at A1 and keeps the typo'd SKUs as text", async () => {
    const sheets = await readWorkbook(await fixture(2));
    expect(sheets[0]!.rows[0]![0]).not.toBeNull();
    const text = cells(sheets).filter((v): v is string => typeof v === "string");
    expect(text.some((v) => v.includes("0PP027"))).toBe(true);
    expect(text.some((v) => /lead time/i.test(v))).toBe(true);
  });

  test("quotation_3: both quote sheets are read and formulas evaluate to numbers", async () => {
    const bytes = await fixture(3);
    const sheets = await readWorkbook(bytes);
    expect(sheets.length).toBeGreaterThanOrEqual(2);
    const text = cells(sheets).filter((v): v is string => typeof v === "string");
    expect(text.some((v) => v.includes("AP004-GLW-28"))).toBe(true);
    expect(text.some((v) => v.startsWith("="))).toBe(false);
  });

  test("quotation_4: Chinese labels come through intact", async () => {
    const text = cells(await readWorkbook(await fixture(4))).filter((v): v is string => typeof v === "string");
    for (const label of ["工厂名称", "单价", "数量"]) expect(text.some((v) => v.includes(label))).toBe(true);
  });
});
