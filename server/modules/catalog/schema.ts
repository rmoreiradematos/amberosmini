import { pgSchema, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";

/** The catalog module owns this Postgres schema (ADR-008). */
export const catalog = pgSchema("catalog");

/** The brand's product catalog: the source of truth that quoted SKUs are matched against. */
export const products = catalog.table(
  "products",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    brand: text("brand").notNull(),
    sku: text("sku").notNull(),
    /** Empty for 130 malformed `as-…` rows in the source catalog; kept, not invented. */
    name: text("name"),
    color: text("color").notNull(),
  },
  (t) => [uniqueIndex("products_brand_sku").on(t.brand, t.sku)],
);
