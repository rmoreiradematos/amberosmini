import { Workbook } from "exceljs";
import type { Cell } from "../../server/modules/quotes";

/** Writes a rectangular grid into a new worksheet (A1 = rows[0][0]). */
export function fillSheet(wb: Workbook, name: string, rows: Cell[][]) {
  const ws = wb.addWorksheet(name);
  for (const [r, row] of rows.entries()) {
    for (const [c, v] of row.entries()) {
      if (v !== null) ws.getCell(r + 1, c + 1).value = v;
    }
  }
  return ws;
}

/** Builds an in-memory .xlsx from one or more named sheets. */
export async function buildXlsx(sheets: { name: string; rows: Cell[][] }[]): Promise<Uint8Array> {
  const wb = new Workbook();
  for (const s of sheets) fillSheet(wb, s.name, s.rows);
  return new Uint8Array(await wb.xlsx.writeBuffer());
}
