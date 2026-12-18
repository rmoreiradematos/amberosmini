import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, numeric, pgSchema, text, timestamp } from "drizzle-orm/pg-core";
import type { MatchStatus } from "../catalog";
import type { ColumnField } from "./dictionary";
import type { Terms, Tier } from "./parse";
import type { QuantityDecision } from "./quantity";

/** The quotes module owns this Postgres schema (ADR-008). */
export const quotesSchema = pgSchema("quotes");

/**
 * Labels for the match_status CHECK. Must stay equal to catalog `MATCH_STATUSES`
 * (enforced by the type assert via catalog's public API). Listed here so the
 * CHECK has no runtime import of catalog into this schema file.
 */
const MATCH_STATUS_VALUES = ["exact", "corrected", "ambiguous", "unmatched"] as const;
type AssertMatchStatusesEqual = MatchStatus extends (typeof MATCH_STATUS_VALUES)[number]
  ? (typeof MATCH_STATUS_VALUES)[number] extends MatchStatus
    ? true
    : never
  : never;
const _matchStatusesEqual: AssertMatchStatusesEqual = true;
void _matchStatusesEqual;

/** Closed set of parser issue kinds; parse.ts re-exports this for the app. */
export const ISSUE_KINDS = [
  "model-mapped-column", // the model placed a column the rules couldn't: the user confirms it
  "unplaced-column", // neither the rules nor the model placed a column that holds data
  "missing-column", // a table without a SKU or a price column: its rows are not read
  "missing-quantity", // no quantity for a price: explicit buyer confirmation required
  "no-price", // a SKU row without a readable price
  "conflicting-tier", // the same SKU and quantity quoted twice at different terms
  "currency-assumed", // no currency anywhere in the file: USD assumed
  "conflicting-currency", // more than one currency found in the same quotation
  "invalid-discount", // negative, >=100%, or non-monetary discount producing invalid net price
  "duplicate-canonical-sku", // two raw SKUs resolve to the same canonical catalog SKU
  "ambiguous-number", // cell holds an ambiguous localized number that needs review
  "ambiguous-price-header", // price header contains an ambiguous number that could not be safely read as a tier
  "no-table", // no line-item table in any sheet
  "swapped-columns", // unit price and quantity columns hold each other's values
  "total-mismatch", // spreadsheet line total disagrees with qty * unitPrice (gross and net)
  "formula-no-cached-result", // formula cell has no cached value stored in the xlsx
  "discount-already-included", // spreadsheet total indicates unit price already reflects discount
  "multi-table-sheet", // more than one line-item table was read from a single worksheet
] as const;
export type IssueKind = (typeof ISSUE_KINDS)[number];

/** One uploaded supplier quotation, after parsing and catalog matching. */
export const quotations = quotesSchema.table("quotations", {
  id: text("id").primaryKey(),
  fileName: text("file_name").notNull(),
  supplier: text("supplier"),
  currency: text("currency").notNull(),
  terms: jsonb("terms").$type<Terms>().notNull().default({}),
  /** Free-text note the brand gives the negotiation ("speed matters more than price"). */
  guidanceNote: text("guidance_note").notNull().default(""),
  /** Set when the buyer confirms a volume. Null while a tier ladder is still unanswered. */
  quantityDecision: jsonb("quantity_decision").$type<QuantityDecision>(),
  /** Blocking parser issue kinds explicitly reviewed and acknowledged by the buyer. */
  acknowledgedIssues: jsonb("acknowledged_issues").$type<string[]>().notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** A line item from the quotation, with how it matched the brand catalog. */
export const quotationLines = quotesSchema.table(
  "quotation_lines",
  {
    id: text("id").primaryKey(),
    quotationId: text("quotation_id")
      .notNull()
      .references(() => quotations.id),
    seq: integer("seq").notNull(),
    rawSku: text("raw_sku").notNull(),
    description: text("description"),
    matchStatus: text("match_status").$type<MatchStatus>().notNull(),
    matchedSku: text("matched_sku"),
    matchReason: text("match_reason").notNull(),
    matchCandidates: jsonb("match_candidates").$type<string[]>().notNull().default([]),
    /** Unmatched or duplicate lines the user dropped before negotiating. */
    excluded: boolean("excluded").notNull().default(false),
  },
  (t) => [
    index("quotation_lines_quotation_idx").on(t.quotationId),
    check(
      "quotation_lines_match_status",
      sql`${t.matchStatus} in (${sql.raw(MATCH_STATUS_VALUES.map((s) => `'${s}'`).join(", "))})`,
    ),
    check("quotation_lines_seq_nonneg", sql`${t.seq} >= 0`),
  ],
);

/** Volume price breaks for one line. */
export const quotationTiers = quotesSchema.table(
  "quotation_tiers",
  {
    id: text("id").primaryKey(),
    lineId: text("line_id")
      .notNull()
      .references(() => quotationLines.id),
    /** Fixtures and parsed quotes use whole units only. */
    minQty: integer("min_qty").notNull(),
    /** Unit price: numeric(14, 4) with mode "number" (ADR-026). */
    unitPrice: numeric("unit_price", { precision: 14, scale: 4, mode: "number" }).notNull(),
    /** Percentage: numeric(5, 2) with mode "number". */
    discountPct: numeric("discount_pct", { precision: 5, scale: 2, mode: "number" }),
    /** True when the spreadsheet's line total proves the unitPrice already includes the discount. */
    discountIncluded: boolean("discount_included").notNull().default(false),
    /** True when the spreadsheet omitted the quantity; requires explicit buyer confirmation before negotiating. */
    missingQty: boolean("missing_qty").notNull().default(false),
  },
  (t) => [
    index("quotation_tiers_line_idx").on(t.lineId),
    check("quotation_tiers_min_qty_positive", sql`${t.minQty} > 0`),
    check("quotation_tiers_unit_price_nonneg", sql`${t.unitPrice} >= 0`),
    check(
      "quotation_tiers_discount_pct",
      sql`${t.discountPct} is null or (${t.discountPct} >= 0 and ${t.discountPct} <= 100)`,
    ),
  ],
);

/** Parser warnings and layout issues for the user to review. */
export const quotationIssues = quotesSchema.table(
  "quotation_issues",
  {
    id: text("id").primaryKey(),
    quotationId: text("quotation_id")
      .notNull()
      .references(() => quotations.id),
    seq: integer("seq").notNull(),
    kind: text("kind").$type<IssueKind>().notNull(),
    message: text("message").notNull(),
    sheet: text("sheet"),
    cell: text("cell"),
    field: text("field").$type<ColumnField>(),
  },
  (t) => [
    index("quotation_issues_quotation_idx").on(t.quotationId),
    check("quotation_issues_kind", sql`${t.kind} in (${sql.raw(ISSUE_KINDS.map((k) => `'${k}'`).join(", "))})`),
    check("quotation_issues_seq_nonneg", sql`${t.seq} >= 0`),
  ],
);

export type { Tier };
