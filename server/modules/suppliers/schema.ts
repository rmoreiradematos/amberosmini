import { sql } from "drizzle-orm";
import { check, integer, jsonb, pgSchema, real, text } from "drizzle-orm/pg-core";

/** The suppliers module owns this Postgres schema (ADR-008). */
export const suppliersSchema = pgSchema("suppliers");

export const SUPPLIER_ROLES = ["quoting", "simulated"] as const;
export type SupplierRole = (typeof SUPPLIER_ROLES)[number];

export const PRICE_TIERS = ["cheapest", "mid", "premium"] as const;
export type PriceTier = (typeof PRICE_TIERS)[number];

/** Quality is a 1–5 scale (same range the brief and personas use). */
export const QUALITY_MIN = 1;
export const QUALITY_MAX = 5;

/** A payment term as instalments: 33/33/33 → three of a third; 100% upfront → one, at order. */
export type Instalment = { pct: number; when: "order" | "production" | "shipment" | "delivery" };

/**
 * The three suppliers of the challenge. Supplier 1 is whoever sent the uploaded
 * quotation; 2 and 3 are simulated by agents. Quality, price position, lead
 * time and payment terms are fixed by the brief; the negotiation can move them.
 */
export const suppliers = suppliersSchema.table(
  "suppliers",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    role: text("role").$type<SupplierRole>().notNull(),
    quality: real("quality").notNull(),
    priceTier: text("price_tier").$type<PriceTier>().notNull(),
    leadTimeDays: integer("lead_time_days").notNull(),
    paymentTerms: text("payment_terms").notNull(),
    instalments: jsonb("instalments").$type<Instalment[]>().notNull(),
  },
  (t) => [
    check("suppliers_role", sql`${t.role} in (${sql.raw(SUPPLIER_ROLES.map((r) => `'${r}'`).join(", "))})`),
    check("suppliers_price_tier", sql`${t.priceTier} in (${sql.raw(PRICE_TIERS.map((p) => `'${p}'`).join(", "))})`),
    check(
      "suppliers_quality_scale",
      sql`${t.quality} >= ${sql.raw(String(QUALITY_MIN))} and ${t.quality} <= ${sql.raw(String(QUALITY_MAX))}`,
    ),
    check("suppliers_lead_time_positive", sql`${t.leadTimeDays} > 0`),
  ],
);
