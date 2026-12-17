import { integer, jsonb, pgSchema, text, timestamp } from "drizzle-orm/pg-core";
import type { BaselineLine, Offer } from "./offer";

/** The negotiation module owns this Postgres schema (ADR-008). */
export const negotiationSchema = pgSchema("negotiation");

export type NegotiationStatus = "pending" | "running" | "completed" | "failed" | "converted";
export type Speaker = "brand" | "supplier" | "system";

/** One durable negotiation run (keyed by id for Inngest concurrency). */
export const negotiations = negotiationSchema.table("negotiations", {
  id: text("id").primaryKey(),
  status: text("status").$type<NegotiationStatus>().notNull().default("pending"),
  guidanceNote: text("guidance_note").notNull().default(""),
  baseline: jsonb("baseline").$type<BaselineLine[]>().notNull(),
  quotationId: text("quotation_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Live transcript lines, written as each agent turn finishes. */
export const negotiationMessages = negotiationSchema.table("messages", {
  id: text("id").primaryKey(),
  negotiationId: text("negotiation_id").notNull(),
  supplierId: text("supplier_id"),
  speaker: text("speaker").$type<Speaker>().notNull(),
  body: text("body").notNull(),
  seq: integer("seq").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Structured offers submitted through agent tools, one row per turn. */
export const negotiationOffers = negotiationSchema.table("offers", {
  id: text("id").primaryKey(),
  negotiationId: text("negotiation_id").notNull(),
  supplierId: text("supplier_id").notNull(),
  speaker: text("speaker").$type<"brand" | "supplier">().notNull(),
  round: integer("round").notNull(),
  offer: jsonb("offer").$type<Offer>().notNull(),
  seq: integer("seq").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
