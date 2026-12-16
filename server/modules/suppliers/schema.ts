import { integer, jsonb, pgSchema, real, text } from "drizzle-orm/pg-core";

/** The suppliers module owns this Postgres schema (ADR-008). */
export const suppliersSchema = pgSchema("suppliers");

export type PriceTier = "cheapest" | "mid" | "premium";
/** A payment term as instalments: 33/33/33 → three of a third; 100% upfront → one, at order. */
export type Instalment = { pct: number; when: "order" | "production" | "shipment" | "delivery" };

/**
 * The three suppliers of the challenge. Supplier 1 is whoever sent the uploaded
 * quotation; 2 and 3 are simulated by agents. Quality, price position, lead
 * time and payment terms are fixed by the brief; the negotiation can move them.
 */
export const suppliers = suppliersSchema.table("suppliers", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  role: text("role").$type<"quoting" | "simulated">().notNull(),
  quality: real("quality").notNull(),
  priceTier: text("price_tier").$type<PriceTier>().notNull(),
  leadTimeDays: integer("lead_time_days").notNull(),
  paymentTerms: text("payment_terms").notNull(),
  instalments: jsonb("instalments").$type<Instalment[]>().notNull(),
});
