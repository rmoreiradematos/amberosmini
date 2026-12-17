import { boolean, integer, jsonb, pgSchema, real, text, timestamp } from "drizzle-orm/pg-core";
import type { MatchStatus } from "../catalog/match";
import type { ColumnField } from "./dictionary";
import type { IssueKind, Terms, Tier } from "./parse";

/** The quotes module owns this Postgres schema (ADR-008). */
export const quotesSchema = pgSchema("quotes");

/** One uploaded supplier quotation, after parsing and catalog matching. */
export const quotations = quotesSchema.table("quotations", {
  id: text("id").primaryKey(),
  fileName: text("file_name").notNull(),
  supplier: text("supplier"),
  currency: text("currency").notNull(),
  terms: jsonb("terms").$type<Terms>().notNull().default({}),
  /** Free-text note the brand gives the negotiation ("speed matters more than price"). */
  guidanceNote: text("guidance_note").notNull().default(""),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** A line item from the quotation, with how it matched the brand catalog. */
export const quotationLines = quotesSchema.table("quotation_lines", {
  id: text("id").primaryKey(),
  quotationId: text("quotation_id").notNull(),
  seq: integer("seq").notNull(),
  rawSku: text("raw_sku").notNull(),
  description: text("description"),
  matchStatus: text("match_status").$type<MatchStatus>().notNull(),
  matchedSku: text("matched_sku"),
  matchReason: text("match_reason").notNull(),
  matchCandidates: jsonb("match_candidates").$type<string[]>().notNull().default([]),
  /** Unmatched lines the user dropped before negotiating. */
  excluded: boolean("excluded").notNull().default(false),
});

/** Volume price breaks for one line. */
export const quotationTiers = quotesSchema.table("quotation_tiers", {
  id: text("id").primaryKey(),
  lineId: text("line_id").notNull(),
  minQty: real("min_qty").notNull(),
  unitPrice: real("unit_price").notNull(),
  discountPct: real("discount_pct"),
});

/** Parser warnings and layout issues for the user to review. */
export const quotationIssues = quotesSchema.table("quotation_issues", {
  id: text("id").primaryKey(),
  quotationId: text("quotation_id").notNull(),
  seq: integer("seq").notNull(),
  kind: text("kind").$type<IssueKind>().notNull(),
  message: text("message").notNull(),
  sheet: text("sheet"),
  cell: text("cell"),
  field: text("field").$type<ColumnField>(),
});

export type { Tier };