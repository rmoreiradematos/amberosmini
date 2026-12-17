import { Workbook, type CellValue } from "exceljs";

/** One cell of the raw grid: a plain value, never a formula or a style. */
export type Cell = string | number | boolean | Date | null;

/** A compressed upload cannot expand into an unbounded grid. */
const MAX_UNCOMPRESSED = 8 * 1024 * 1024;

/** Rejects a zip whose entries claim more bytes than the upload cap allows. */
export function assertSpreadsheetExpansion(bytes: Uint8Array): void {
  const eocd = findEocd(bytes);
  if (eocd < 0) throw new Error("Only .xlsx spreadsheet files are accepted.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(eocd + 10, true);
  const offset = view.getUint32(eocd + 16, true);
  if (count > 64 || offset >= bytes.length) throw new Error("The spreadsheet expands past the size cap.");
  let pos = offset;
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > bytes.length || view.getUint32(pos, true) !== 0x02014b50) throw new Error("Only .xlsx spreadsheet files are accepted.");
    const compressed = view.getUint32(pos + 20, true);
    const uncompressed = view.getUint32(pos + 24, true);
    if (compressed === 0xffffffff || uncompressed === 0xffffffff) throw new Error("The spreadsheet expands past the size cap.");
    total += uncompressed;
    if (total > MAX_UNCOMPRESSED) throw new Error("The spreadsheet expands past the size cap.");
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    pos += 46 + nameLen + extraLen + commentLen;
  }
}

function findEocd(bytes: Uint8Array): number {
  const min = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= min; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) return i;
  }
  return -1;
}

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
  const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  assertSpreadsheetExpansion(raw);
  const wb = new Workbook();
  await wb.xlsx.load(raw.slice().buffer);
  if (wb.worksheets.length > MAX_SHEETS) throw new Error("The spreadsheet expands past the size cap.");
  return wb.worksheets.map((ws) => {
    if (ws.rowCount > MAX_ROWS || ws.columnCount > MAX_COLS) throw new Error("The spreadsheet expands past the size cap.");
    const rows: Cell[][] = [];
    let width = 0;
    for (let r = 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const values: Cell[] = [];
      const cols = Math.max(ws.columnCount, row.cellCount);
      if (cols > MAX_COLS) throw new Error("The spreadsheet expands past the size cap.");
      for (let c = 1; c <= cols; c++) {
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
