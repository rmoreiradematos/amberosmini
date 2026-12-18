import { Workbook, type CellValue } from "exceljs";

/** One cell of the raw grid: a plain value, never a formula or a style. */
export type Cell = string | number | boolean | Date | null;

/** A formula cell in the workbook that had no cached result stored in the XLSX. */
export type UncachedFormulaCell = { row: number; col: number; formula: string };

/**
 * A sheet as a rectangular grid. rows[r][c] is Excel row r+1, column c+1, so A1 is rows[0][0].
 * `formats` stores non-General Excel number formats keyed by `"row:col"` (e.g. `"0.00%"`, `"$#,##0.00"`).
 * `rawTexts` stores original formatted string cells keyed by `"row:col"` before numeric coercion so
 * column-context parsing can distinguish localized thousands (`"1.000"`) from decimals (`1.000`).
 */
export type Sheet = {
  name: string;
  rows: Cell[][];
  uncachedFormulas?: UncachedFormulaCell[];
  formats?: Record<string, string>;
  rawTexts?: Record<string, string>;
};

/**
 * Reads every sheet of an XLSX file into a raw grid (PLAN step 1, ADR-001).
 * - Formulas become their cached values (no evaluation: what the supplier saw is what we read).
 *   Formulas without a cached result are recorded in `uncachedFormulas` so the parser can flag them.
 * - A merged range repeats its top-left value in every cell it covers.
 * - Empty rows and columns stay in place so coordinates match Excel; trailing blank rows and columns are dropped.
 * - Strings are trimmed, blank strings are null, and numbers stored as text (US or EU format) become numbers,
 *   while original strings with separators/symbols and Excel number formats are preserved for context-aware parsing.
 */
export async function readWorkbook(bytes: Uint8Array | ArrayBuffer): Promise<Sheet[]> {
  const wb = new Workbook();
  await wb.xlsx.load(bytes instanceof ArrayBuffer ? bytes : bytes.slice().buffer);
  return wb.worksheets.map((ws) => {
    const rows: Cell[][] = [];
    const uncachedFormulas: UncachedFormulaCell[] = [];
    const formats: Record<string, string> = {};
    const rawTexts: Record<string, string> = {};
    let width = 0;
    for (let r = 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const values: Cell[] = [];
      for (let c = 1; c <= Math.max(ws.columnCount, row.cellCount); c++) {
        const cell = row.getCell(c);
        const master = cell.isMerged ? cell.master : cell;
        const raw = master.value;
        const key = `${r - 1}:${c - 1}`;
        const fmt = typeof master.numFmt === "string" ? master.numFmt.trim() : "";
        if (fmt && fmt.toLowerCase() !== "general" && fmt !== "@") {
          formats[key] = fmt;
        }
        const rawStr = rawStringOf(raw);
        if (rawStr !== undefined && /[.,%$€£¥]|R\$/i.test(rawStr)) {
          rawTexts[key] = rawStr;
        }
        if (isUncachedFormula(raw)) {
          const formulaText =
            "formula" in raw && typeof raw.formula === "string"
              ? raw.formula
              : "sharedFormula" in raw && typeof raw.sharedFormula === "string"
                ? raw.sharedFormula
                : "formula";
          uncachedFormulas.push({ row: r - 1, col: c - 1, formula: formulaText });
        }
        values.push(toCell(raw));
      }
      while (values.length && values[values.length - 1] === null) values.pop();
      width = Math.max(width, values.length);
      rows.push(values);
    }
    while (rows.length && rows[rows.length - 1]!.length === 0) rows.pop();
    return {
      name: ws.name,
      rows: rows.map((row) => [...row, ...Array<Cell>(width - row.length).fill(null)]),
      ...(uncachedFormulas.length ? { uncachedFormulas } : {}),
      ...(Object.keys(formats).length ? { formats } : {}),
      ...(Object.keys(rawTexts).length ? { rawTexts } : {}),
    };
  });
}

function rawStringOf(v: CellValue): string | undefined {
  if (typeof v === "string") {
    const t = v.trim();
    return t || undefined;
  }
  if (v && typeof v === "object") {
    if (("formula" in v || "sharedFormula" in v) && typeof v.result === "string") {
      const t = v.result.trim();
      return t || undefined;
    }
    if ("richText" in v) {
      const t = v.richText.map((x) => x.text).join("").trim();
      return t || undefined;
    }
  }
  return undefined;
}

function isUncachedFormula(v: CellValue): v is Extract<CellValue, { formula?: string; sharedFormula?: string }> {
  if (!v || typeof v !== "object") return false;
  if ("formula" in v || "sharedFormula" in v) {
    return v.result === undefined || v.result === null;
  }
  return false;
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
 * Parses international numeric strings safely:
 * - US/UK: "1,234.56", "1,000", "45.5"
 * - EU/LatAm: "1.234,56", "1.000,50", "45,50", "1.000.000"
 * - Context-sensitive: "1.000" → 1000 when `preferEuThousands` is true (e.g. quantity column or EU-formatted sheet),
 *   else 1 when parsed as US decimal.
 * Keeps leading-zero codes like "007" or "0PP027" as text.
 */
const US_NUMBER = /^[-+]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/;
const EU_GROUPED_DECIMAL = /^[-+]?\d{1,3}(\.\d{3})+(,\d+)?$/;
const EU_SIMPLE_DECIMAL = /^[-+]?\d+,\d{1,2}$/;

export function parseLocalizedNumber(raw: string, opts: { preferEuThousands?: boolean } = {}): number | undefined {
  const t = raw.normalize("NFKC").trim();
  if (!t || /^[-+]?0\d/.test(t)) return undefined;
  if (opts.preferEuThousands && EU_GROUPED_DECIMAL.test(t)) {
    return Number(t.replace(/\./g, "").replace(",", "."));
  }
  if (US_NUMBER.test(t)) return Number(t.replace(/,/g, ""));
  if (EU_GROUPED_DECIMAL.test(t)) return Number(t.replace(/\./g, "").replace(",", "."));
  if (EU_SIMPLE_DECIMAL.test(t)) return Number(t.replace(",", "."));
  return undefined;
}

function fromText(s: string): Cell {
  const t = s.trim();
  if (!t) return null;
  if (!/^[-+]?0\d/.test(t)) {
    if (US_NUMBER.test(t)) {
      const n = Number(t.replace(/,/g, ""));
      if (Number.isFinite(n)) return n;
    }
    if (EU_GROUPED_DECIMAL.test(t)) {
      const n = Number(t.replace(/\./g, "").replace(",", "."));
      if (Number.isFinite(n)) return n;
    }
  }
  return t;
}
