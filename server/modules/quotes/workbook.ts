import { Workbook, type CellValue } from "exceljs";

/** One cell of the raw grid: a plain value, never a formula or a style. */
export type Cell = string | number | boolean | Date | null;

/** A sheet as a rectangular grid. rows[r][c] is Excel row r+1, column c+1, so A1 is rows[0][0]. */
export type Sheet = { name: string; rows: Cell[][] };

/** Above the challenge fixtures, and small enough that one upload cannot walk a huge grid. */
export const MAX_SHEETS = 12;
export const MAX_ROWS = 4_000;
export const MAX_COLS = 64;

/**
 * Reads every sheet of an XLSX file into a raw grid (PLAN step 1, ADR-001).
 * - Formulas become their cached values (no evaluation: what the supplier saw is what we read).
 * - A merged range repeats its top-left value in every cell it covers.
 * - Empty rows and columns stay in place so coordinates match Excel; trailing blank rows and columns are dropped.
 * - Strings are trimmed, blank strings are null, and numbers stored as text become numbers.
 */
export async function readWorkbook(bytes: Uint8Array | ArrayBuffer): Promise<Sheet[]> {
  const wb = new Workbook();
  await wb.xlsx.load(bytes instanceof ArrayBuffer ? bytes : bytes.slice().buffer);
  if (wb.worksheets.length > MAX_SHEETS) throw new Error("The spreadsheet is too large.");
  for (const ws of wb.worksheets) {
    if (ws.rowCount > MAX_ROWS || ws.columnCount > MAX_COLS) throw new Error("The spreadsheet is too large.");
  }
  return wb.worksheets.map((ws) => {
    const rows: Cell[][] = [];
    let width = 0;
    for (let r = 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const values: Cell[] = [];
      for (let c = 1; c <= Math.max(ws.columnCount, row.cellCount); c++) {
        const cell = row.getCell(c);
        values.push(toCell(cell.isMerged ? cell.master.value : cell.value));
      }
      while (values.length && values[values.length - 1] === null) values.pop();
      width = Math.max(width, values.length);
      rows.push(values);
    }
    while (rows.length && rows[rows.length - 1]!.length === 0) rows.pop();
    return { name: ws.name, rows: rows.map((row) => [...row, ...Array<Cell>(width - row.length).fill(null)]) };
  });
}

function toCell(v: CellValue): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return fromText(v);
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean" || v instanceof Date) return v;
  if ("formula" in v || "sharedFormula" in v) return toCell(v.result ?? null);
  if ("richText" in v) return fromText(v.richText.map((t) => t.text).join(""));
  if ("hyperlink" in v) return fromText(String(v.text ?? ""));
  if ("error" in v) return v.error;
  return null;
}

/**
 * "1,000" and " 45.5 " are numbers a supplier typed as text. "007" or "0PP027" are codes and stay text.
 * Design choice (card: "numbers stored as text"): the rule ignores where the text came from, so a formula's
 * text result "1000" and an all-digit code "123" also become numbers. Only a leading zero keeps digits as text.
 * Callers that need a code (SKUs) should String() a number back; that is lossless for these inputs except
 * thousands separators, a leading "+" and trailing decimal zeros.
 */
const NUMBER = /^[-+]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/;

function fromText(s: string): Cell {
  const t = s.trim();
  if (!t) return null;
  if (NUMBER.test(t) && !/^[-+]?0\d/.test(t)) return Number(t.replace(/,/g, ""));
  return t;
}
