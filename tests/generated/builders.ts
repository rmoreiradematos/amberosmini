/**
 * Adversarial quotation files built in code (PLAN.md, stage 2). Each case
 * hides one trap the unseen reviewer file may combine with others, and states
 * what the parser must return: the lines and tiers, the currency, and the
 * issue kinds it must raise.
 */
import ExcelJS from "exceljs";

export type Tier = { minQty: number; unitPrice: number };
export type ExpectedLine = { rawSku: string; tiers: Tier[] };
export type Expected = {
  currency: string;
  lines: ExpectedLine[];
  /** Issue kinds (or patterns over kinds) the parse must include. */
  issues?: (string | RegExp)[];
  terms?: { payment?: string; leadTimeDays?: number };
};
type Row = (string | number | null)[];
type SheetSpec = { name: string; rows: Row[] };
export type Case = {
  name: string;
  sheets: SheetSpec[];
  expect: Expected;
  /** Checks the trap is really in the file, so a builder can't drift into an easy case. */
  trap: (wb: ExcelJS.Workbook) => boolean;
};

const SKUS = [
  { sku: "OPP027-BLK-M", desc: "Organic poplin shirt", p1000: 4.5, p5000: 3.9 },
  { sku: "MB002-NVY-32-30", desc: "Mid-rise denim", p1000: 12.25, p5000: 10.8 },
  { sku: "EKA003-WHT-L", desc: "Essential knit tee", p1000: 2.75, p5000: 2.4 },
];

const bothTiers = (): ExpectedLine[] =>
  SKUS.map((s) => ({ rawSku: s.sku, tiers: [{ minQty: 1000, unitPrice: s.p1000 }, { minQty: 5000, unitPrice: s.p5000 }] }));
const oneTier = (): ExpectedLine[] => SKUS.map((s) => ({ rawSku: s.sku, tiers: [{ minQty: 1000, unitPrice: s.p1000 }] }));
const usd = (lines: ExpectedLine[], extra: Partial<Expected> = {}): Expected => ({ currency: "USD", lines, ...extra });

const cellText = (wb: ExcelJS.Workbook): string[] => {
  const out: string[] = [];
  wb.eachSheet((ws) => ws.eachRow((row) => row.eachCell((c) => out.push(String(c.value ?? "")))));
  return out;
};
const firstRowWith = (ws: ExcelJS.Worksheet | undefined, text: string): number => {
  let found = 0;
  ws?.eachRow((row, n) => {
    if (!found && row.values && (row.values as unknown[]).some((v) => String(v ?? "") === text)) found = n;
  });
  return found;
};

export const cases: Case[] = [
  {
    name: "header moved down below a letterhead",
    sheets: [
      {
        name: "Quote",
        rows: [
          ["Northwind Garments Ltd."],
          ["12 Harbour Road, Kowloon"],
          ["Date: 2026-11-02"],
          [],
          ["Quotation for Valden FW27"],
          [],
          [],
          ["SKU", "Description", "Qty", "Unit Price (USD)"],
          ...SKUS.map((s) => [s.sku, s.desc, 1000, s.p1000]),
        ],
      },
    ],
    expect: usd(oneTier()),
    trap: (wb) => firstRowWith(wb.worksheets[0], "SKU") === 8,
  },
  {
    name: "shuffled columns",
    sheets: [
      {
        name: "Quote",
        rows: [["Unit Price", "Quantity", "Description", "Item Code"], ...SKUS.map((s) => [s.p1000, 1000, s.desc, s.sku])],
      },
    ],
    expect: usd(oneTier()),
    trap: (wb) => wb.worksheets[0]?.getCell("A1").value === "Unit Price",
  },
  {
    name: "Spanish headers and terms",
    sheets: [
      {
        name: "Cotización",
        rows: [
          ["Código", "Descripción", "Cantidad", "Precio unitario"],
          ...SKUS.map((s) => [s.sku, s.desc, 1000, s.p1000]),
          [],
          ["Moneda: USD"],
          ["Forma de pago: 30/70"],
          ["Plazo de entrega: 60 días"],
        ],
      },
    ],
    expect: usd(oneTier(), { terms: { payment: "30/70", leadTimeDays: 60 } }),
    trap: (wb) => wb.worksheets[0]?.getCell("A1").value === "Código",
  },
  {
    name: "extra notes rows between and after lines",
    sheets: [
      {
        name: "Quote",
        rows: [
          ["SKU", "Description", "Qty", "Unit Price"],
          [SKUS[0]!.sku, SKUS[0]!.desc, 1000, SKUS[0]!.p1000],
          ["Note: prices are FOB Shanghai"],
          [],
          [SKUS[1]!.sku, SKUS[1]!.desc, 1000, SKUS[1]!.p1000],
          ["*colour subject to lab dip approval"],
          [SKUS[2]!.sku, SKUS[2]!.desc, 1000, SKUS[2]!.p1000],
          [null, "Subtotal", 3000, null],
          [],
          ["Remarks: samples within 10 days. Prices valid 30 days."],
        ],
      },
    ],
    expect: usd(oneTier()),
    trap: (wb) => cellText(wb).some((t) => t.startsWith("Note:")),
  },
  {
    name: "tiers as rows",
    sheets: [
      {
        name: "Quote",
        rows: [
          ["SKU", "Description", "Qty", "Unit Price"],
          ...SKUS.map((s) => [s.sku, s.desc, 1000, s.p1000]),
          ...SKUS.map((s) => [s.sku, s.desc, 5000, s.p5000]),
        ],
      },
    ],
    expect: usd(bothTiers()),
    trap: (wb) => cellText(wb).filter((t) => t === SKUS[0]!.sku).length === 2,
  },
  {
    name: "tiers as columns, one row with a single tier",
    sheets: [
      {
        name: "Quote",
        rows: [
          ["SKU", "Description", "Unit Price - Qty 1000", "Unit Price - Qty 5000"],
          ...SKUS.map((s, i) => [s.sku, s.desc, s.p1000, i === 2 ? null : s.p5000]),
        ],
      },
    ],
    expect: usd(
      SKUS.map((s, i) => ({
        rawSku: s.sku,
        tiers: i === 2 ? [{ minQty: 1000, unitPrice: s.p1000 }] : [{ minQty: 1000, unitPrice: s.p1000 }, { minQty: 5000, unitPrice: s.p5000 }],
      })),
    ),
    trap: (wb) => wb.worksheets[0]?.getCell("D1").value === "Unit Price - Qty 5000",
  },
  {
    name: "tiers as sheets",
    sheets: [
      { name: "Qty 1000", rows: [["SKU", "Description", "Qty", "Unit Price"], ...SKUS.map((s) => [s.sku, s.desc, 1000, s.p1000])] },
      { name: "Qty 5000", rows: [["SKU", "Description", "Qty", "Unit Price"], ...SKUS.map((s) => [s.sku, s.desc, 5000, s.p5000])] },
    ],
    expect: usd(bothTiers()),
    trap: (wb) => wb.worksheets.length === 2,
  },
  {
    name: "currency symbols and thousands separators in cells",
    sheets: [
      {
        name: "Quote",
        rows: [
          ["SKU", "Description", "Qty", "Unit Price"],
          [SKUS[0]!.sku, SKUS[0]!.desc, "1,000", `$${SKUS[0]!.p1000.toFixed(2)}`],
          [SKUS[1]!.sku, SKUS[1]!.desc, "1,000 pcs", `US$ ${SKUS[1]!.p1000.toFixed(2)}`],
          [SKUS[2]!.sku, SKUS[2]!.desc, "1000", `${SKUS[2]!.p1000.toFixed(2)} USD`],
        ],
      },
    ],
    expect: usd(oneTier()),
    trap: (wb) => cellText(wb).some((t) => t.startsWith("$")),
  },
  {
    name: "price and quantity columns swapped",
    sheets: [
      {
        name: "报价",
        rows: [
          ["货号", "品名", "单价", "数量"],
          ...SKUS.map((s) => [s.sku, s.desc, 1000, s.p1000]),
          ...SKUS.map((s) => [s.sku, s.desc, 5000, s.p5000]),
        ],
      },
    ],
    expect: usd(bothTiers(), { issues: ["swapped-columns"] }),
    trap: (wb) => wb.worksheets[0]?.getCell("C2").value === 1000 && wb.worksheets[0]?.getCell("C1").value === "单价",
  },
  {
    name: "non-USD file (EUR) is flagged, not converted",
    sheets: [
      {
        name: "Angebot",
        rows: [
          ["Currency: EUR"],
          [],
          ["SKU", "Description", "Qty", "Unit Price (EUR)"],
          ...SKUS.map((s) => [s.sku, s.desc, 1000, `€${s.p1000.toFixed(2)}`]),
        ],
      },
    ],
    // Prices stay in EUR (same numbers as written): flagged, never converted.
    expect: { currency: "EUR", lines: oneTier(), issues: [/currency/] },
    trap: (wb) => cellText(wb).some((t) => t.startsWith("€")),
  },
];

/** Writes a case to XLSX bytes. */
export async function build(c: Case): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  for (const s of c.sheets) {
    const ws = wb.addWorksheet(s.name);
    s.rows.forEach((row, i) => {
      row.forEach((v, j) => {
        if (v !== null && v !== undefined) ws.getCell(i + 1, j + 1).value = v;
      });
    });
  }
  return new Uint8Array(await wb.xlsx.writeBuffer());
}
