/**
 * What quotation labels mean, in English, Spanish and Chinese (ADR-001).
 * Headers are recognised by meaning, never by position: "Unit price", "Precio
 * unitario" and "单价" are the same field wherever they sit in the sheet.
 */

/** Fields a column of the line-item table can hold. "total" and "ignore" are known columns the parser doesn't read. */
export const COLUMN_FIELDS = ["sku", "description", "quantity", "unitPrice", "discountPct", "total", "ignore"] as const;
export type ColumnField = (typeof COLUMN_FIELDS)[number];

/** Checked in order: the first field whose synonym appears wins ("Total price" is a total, "Unit price" a price). */
const COLUMNS: [ColumnField, string[]][] = [
  ["total", ["total", "total price", "line total", "amount", "subtotal", "extended price", "importe", "monto", "valor total", "总价", "金额", "合计", "总额", "小计"]],
  ["discountPct", ["discount", "disc", "descuento", "dto", "折扣", "优惠"]],
  ["unitPrice", ["price", "unit price", "cost", "unit cost", "rate", "precio", "precio unitario", "costo", "coste", "valor unitario", "单价", "价格", "单位价格"]],
  ["quantity", ["qty", "quantity", "moq", "pcs", "pieces", "units", "cantidad", "cant", "unidades", "piezas", "数量", "订量", "起订量"]],
  ["sku", ["sku", "style", "item", "item code", "code", "article", "model", "ref", "reference", "part", "codigo", "referencia", "articulo", "estilo", "modelo", "款号", "货号", "型号", "编号", "物料"]],
  ["description", ["description", "desc", "product", "product name", "name", "details", "descripcion", "producto", "nombre", "detalle", "产品", "品名", "名称", "描述", "说明"]],
  ["ignore", ["no", "n", "line", "序号", "notes", "remarks", "comments", "observaciones", "notas", "备注", "unit", "uom", "unidad", "单位", "color", "colour", "size", "talla", "颜色", "尺码"]],
];

/** Lowercase, accents and punctuation removed, full-width forms folded: "Descripción (ES)" → "descripcion es". */
export function normalise(s: string): string {
  return s
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const HAN = /\p{Script=Han}/u;

/** Whole words for alphabetic synonyms; a substring for Chinese, which has no spaces. */
function contains(text: string, synonym: string): boolean {
  return HAN.test(synonym) ? text.includes(synonym) : ` ${text} `.includes(` ${synonym} `);
}

/** The field a header cell names, or null when the dictionary doesn't know it. */
export function classifyHeader(header: string): ColumnField | null {
  const text = normalise(header);
  if (!text) return null;
  for (const [field, synonyms] of COLUMNS) if (synonyms.some((s) => contains(text, s))) return field;
  return null;
}

/** A row whose SKU cell says "Total" (or "合计"…) is a footer, not a line. */
export function isTotalLabel(text: string): boolean {
  const t = normalise(text);
  return ["total", "subtotal", "sub total", "grand total", "total general", "合计", "总计", "小计", "总价"].includes(t);
}

/** Letterhead words that are titles, not a supplier's name. */
export function isTitle(text: string): boolean {
  const t = normalise(text);
  return ["quotation", "quote", "price list", "proforma", "invoice", "offer", "cotizacion", "presupuesto", "oferta", "date", "fecha", "报价单", "报价", "日期"].some((s) => contains(t, s));
}

/** Labels of the terms and header fields read outside the table. */
export type TermKey = "supplier" | "currency" | "payment" | "leadTime";

const TERMS: [TermKey, string[]][] = [
  ["supplier", ["factory name", "factory", "supplier name", "supplier", "vendor", "manufacturer", "company name", "company", "seller", "proveedor", "fábrica", "fabrica", "fabricante", "empresa", "工厂名称", "工厂", "供应商", "厂商", "厂家", "公司名称", "公司"]],
  ["currency", ["currency", "moneda", "divisa", "币种", "货币", "币别"]],
  ["payment", ["payment terms", "terms of payment", "payment", "condiciones de pago", "forma de pago", "términos de pago", "terminos de pago", "pago", "付款方式", "付款条件", "付款", "结算方式"]],
  ["leadTime", ["lead time", "leadtime", "delivery time", "production time", "plazo de entrega", "tiempo de entrega", "交货期", "交期", "货期", "生产周期"]],
];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** "Label (unit): value" with the unit and the value optional; the label must be a whole word. */
const TERM_PATTERNS = TERMS.map(([key, synonyms]) => {
  const alts = [...synonyms].sort((a, b) => b.length - a.length).map(escape).join("|");
  return [key, new RegExp(`^\\s*(?:${alts})(?!\\p{L})\\s*(?:\\(([^)]*)\\)?)?\\s*[:：\\-–]?\\s*(.*)$`, "iu")] as const;
});

/** "Payment Terms: 40/60" → { key: "payment", value: "40/60" }; "交期（天）" → { key: "leadTime", unit: "天", value: "" }. */
export function matchTerm(text: string): { key: TermKey; unit?: string; value: string } | null {
  const t = text.normalize("NFKC");
  for (const [key, re] of TERM_PATTERNS) {
    const m = re.exec(t);
    if (m) return { key, ...(m[1] ? { unit: m[1].trim() } : {}), value: (m[2] ?? "").trim() };
  }
  return null;
}

const CODES: Record<string, string> = { RMB: "CNY" };
const ISO = ["USD", "EUR", "CNY", "RMB", "GBP", "JPY", "HKD", "MXN", "BRL", "CAD", "AUD", "INR", "VND", "THB", "TWD", "KRW", "CHF"];
const WORDS: [RegExp, string][] = [
  [/美元|\bdollars?\b|\bd[oó]lar(es)?\b|US\$/iu, "USD"],
  [/R\$|\breais\b|\breal\b/iu, "BRL"],
  [/人民币|\byuan\b/iu, "CNY"],
  [/欧元|\beuros?\b|€/iu, "EUR"],
  [/英镑|\bpounds?\b|£/iu, "GBP"],
  [/\$/u, "USD"],
];

/** The ISO currency a label or value names: "币种：美元（USD" → "USD", "Cost (EUR)" → "EUR", "RMB" → "CNY". */
export function currencyOf(text: string): string | undefined {
  const t = text.normalize("NFKC");
  for (const code of ISO) if (new RegExp(`(?<![A-Za-z])${code}(?![A-Za-z])`, "i").test(t)) return CODES[code] ?? code;
  for (const [re, code] of WORDS) if (re.test(t)) return code;
  return undefined;
}

/** "90 days", 60 with "(Days)", "6 周" → days. Undefined when there is no number. */
export function leadTimeDays(value: string, unit = ""): number | undefined {
  const m = /\d+(?:\.\d+)?/.exec(value);
  if (!m) return undefined;
  const n = Number(m[0]);
  const weeks = /\b(weeks?|wks?|semanas?)\b|周|星期/iu.test(`${value} ${unit}`);
  return Math.round(weeks ? n * 7 : n);
}
