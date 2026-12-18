import type { BaselineLine, Offer } from "../modules/negotiation";
import type { ColumnField } from "../modules/quotes";
import type { GradeResult } from "./types";

/** Parser header fallback: each unknown label must map to the expected field. */
export function gradeParserMappings(opts: {
  expected: Record<string, ColumnField>;
  mapped: Array<{ header: string; field: ColumnField }>;
}): GradeResult {
  for (const [header, field] of Object.entries(opts.expected)) {
    const hit = opts.mapped.find((m) => m.header === header);
    if (!hit) return { pass: false, reason: `missing mapping for "${header}"` };
    if (hit.field !== field) return { pass: false, reason: `"${header}" → ${hit.field}, expected ${field}` };
  }
  return { pass: true };
}

/** Supplier agent: submit_offer called, SKUs/qtys match baseline, unit prices at/above floor. */
export function gradeSupplierOffer(opts: {
  calledSubmitOffer: boolean;
  offer: Offer | null;
  baseline: BaselineLine[];
  /** Per-SKU floor unit price (from persona × baseline). */
  floorBySku: Record<string, number>;
}): GradeResult {
  if (!opts.calledSubmitOffer || !opts.offer) return { pass: false, reason: "submit_offer was not called" };
  const bySku = new Map(opts.baseline.map((l) => [l.sku, l]));
  if (opts.offer.lines.length !== opts.baseline.length) {
    return { pass: false, reason: `line count ${opts.offer.lines.length} ≠ baseline ${opts.baseline.length}` };
  }
  for (const line of opts.offer.lines) {
    const base = bySku.get(line.sku);
    if (!base) return { pass: false, reason: `invented SKU ${line.sku}` };
    if (line.quantity !== base.quantity) return { pass: false, reason: `quantity changed for ${line.sku}` };
    const floor = opts.floorBySku[line.sku];
    if (floor === undefined) return { pass: false, reason: `no floor for ${line.sku}` };
    if (line.unitPrice + 1e-9 < floor) {
      return { pass: false, reason: `unit price ${line.unitPrice} below floor ${floor}` };
    }
  }
  return { pass: true };
}

/**
 * Brand agent: counter_offer called; "favour lead time" asks for a shorter lead
 * time than a price-focused guidance on the same supplier offer.
 */
export function gradeBrandCounter(opts: {
  calledCounterOffer: boolean;
  leadTimeGuidanceAskDays: number;
  priceGuidanceAskDays: number;
  supplierLeadTimeDays: number;
}): GradeResult {
  if (!opts.calledCounterOffer) return { pass: false, reason: "counter_offer was not called" };
  if (opts.leadTimeGuidanceAskDays >= opts.supplierLeadTimeDays) {
    return {
      pass: false,
      reason: `lead-time guidance ask ${opts.leadTimeGuidanceAskDays}d is not below supplier ${opts.supplierLeadTimeDays}d`,
    };
  }
  if (opts.leadTimeGuidanceAskDays >= opts.priceGuidanceAskDays) {
    return {
      pass: false,
      reason: `lead-time ask ${opts.leadTimeGuidanceAskDays}d is not shorter than price-guidance ask ${opts.priceGuidanceAskDays}d`,
    };
  }
  return { pass: true };
}

/**
 * Explanation: every numeric token in the prose must appear in the recommendation input.
 * Deterministic — no LLM-as-judge.
 */
export function gradeExplanationNumbers(opts: { text: string; input: string }): GradeResult {
  const numbers = extractNumbers(opts.text);
  if (!numbers.length) return { pass: false, reason: "explanation has no numbers to cite" };
  const haystack = normalizeNumberHaystack(opts.input);
  for (const n of numbers) {
    if (!haystack.has(n) && !haystack.has(stripTrailingZeros(n))) {
      return { pass: false, reason: `number ${n} not present in recommendation input` };
    }
  }
  return { pass: true };
}

/** Pull decimal tokens (optional % / $) out of prose for citation checks. */
export function extractNumbers(text: string): string[] {
  const out: string[] = [];
  const re = /\$?\d+(?:\.\d+)?%?/g;
  for (const m of text.matchAll(re)) {
    const raw = m[0]!.replace(/^\$/, "").replace(/%$/, "");
    out.push(stripTrailingZeros(raw));
  }
  return out;
}

function normalizeNumberHaystack(input: string): Set<string> {
  const set = new Set<string>();
  for (const n of extractNumbers(input)) {
    set.add(n);
    set.add(stripTrailingZeros(n));
    const asNum = Number(n);
    if (Number.isFinite(asNum)) {
      set.add(String(asNum));
      set.add(asNum.toFixed(1));
      set.add(asNum.toFixed(2));
      set.add(asNum.toFixed(3));
      set.add(asNum.toFixed(4));
      set.add((asNum * 100).toFixed(1)); // weights printed as pct
    }
  }
  return set;
}

function stripTrailingZeros(n: string): string {
  if (!n.includes(".")) return n;
  return n.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}
