import { sql } from "drizzle-orm";
import { check, integer, jsonb, pgSchema, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import type { BaselineLine, Offer } from "./offer";
import type { FinalRecommendation } from "./recommendation";

/** The negotiation module owns this Postgres schema (ADR-008). */
export const negotiationSchema = pgSchema("negotiation");

export const NEGOTIATION_STATUSES = ["pending", "running", "completed", "failed", "converted"] as const;
export type NegotiationStatus = (typeof NEGOTIATION_STATUSES)[number];

export const SPEAKERS = ["brand", "supplier", "system"] as const;
export type Speaker = (typeof SPEAKERS)[number];

export const OFFER_SPEAKERS = ["brand", "supplier"] as const;
export type OfferSpeaker = (typeof OFFER_SPEAKERS)[number];

/** One durable negotiation run (keyed by id for Inngest concurrency). */
export const negotiations = negotiationSchema.table(
  "negotiations",
  {
    id: text("id").primaryKey(),
    status: text("status").$type<NegotiationStatus>().notNull().default("pending"),
    guidanceNote: text("guidance_note").notNull().default(""),
    baseline: jsonb("baseline").$type<BaselineLine[]>().notNull(),
    currency: text("currency").notNull().default("USD"),
    /** Supplier capacity ceilings (0–100), updated by mid-negotiation curveball events. */
    supplierCapacities: jsonb("supplier_capacities")
      .$type<Record<string, number>>()
      .notNull()
      .default({ sup_1: 100, sup_2: 100, sup_3: 100 }),
    /** Persisted single source of truth for the final recommendation (UI, agents, CoS, PO conversion). */
    finalRecommendation: jsonb("final_recommendation").$type<FinalRecommendation | null>(),
    /** Monotonic version incremented whenever finalRecommendation is persisted; guards against stale PO conversion. */
    recommendationVersion: integer("recommendation_version").notNull().default(0),
    /** Quotes module id — no FK: modules never reference another module's tables (ADR-008). */
    quotationId: text("quotation_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "negotiations_status",
      sql`${t.status} in (${sql.raw(NEGOTIATION_STATUSES.map((s) => `'${s}'`).join(", "))})`,
    ),
  ],
);

/** Live transcript lines, written as each agent turn finishes. */
export const negotiationMessages = negotiationSchema.table(
  "messages",
  {
    id: text("id").primaryKey(),
    negotiationId: text("negotiation_id")
      .notNull()
      .references(() => negotiations.id),
    /** Suppliers module id — no FK: modules never reference another module's tables (ADR-008). */
    supplierId: text("supplier_id"),
    speaker: text("speaker").$type<Speaker>().notNull(),
    body: text("body").notNull(),
    seq: integer("seq").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("negotiation_messages_negotiation_seq").on(t.negotiationId, t.seq),
    check("negotiation_messages_speaker", sql`${t.speaker} in (${sql.raw(SPEAKERS.map((s) => `'${s}'`).join(", "))})`),
    check("negotiation_messages_seq_nonneg", sql`${t.seq} >= 0`),
  ],
);

/** Structured offers submitted through agent tools, one row per turn. */
export const negotiationOffers = negotiationSchema.table(
  "offers",
  {
    id: text("id").primaryKey(),
    negotiationId: text("negotiation_id")
      .notNull()
      .references(() => negotiations.id),
    /** Suppliers module id — no FK: modules never reference another module's tables (ADR-008). */
    supplierId: text("supplier_id").notNull(),
    speaker: text("speaker").$type<OfferSpeaker>().notNull(),
    round: integer("round").notNull(),
    offer: jsonb("offer").$type<Offer>().notNull(),
    seq: integer("seq").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("negotiation_offers_negotiation_seq").on(t.negotiationId, t.seq),
    check(
      "negotiation_offers_speaker",
      sql`${t.speaker} in (${sql.raw(OFFER_SPEAKERS.map((s) => `'${s}'`).join(", "))})`,
    ),
    check("negotiation_offers_seq_nonneg", sql`${t.seq} >= 0`),
  ],
);
