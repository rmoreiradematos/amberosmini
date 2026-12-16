import { asc, eq, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { suppliers, type Instalment } from "./schema";

export type Supplier = typeof suppliers.$inferSelect;

/** The brief's three suppliers. Seeded on startup; safe to run again. */
export const DEFAULT_SUPPLIERS: Supplier[] = [
  { id: "sup_1", name: "Supplier 1", role: "quoting", quality: 4.0, priceTier: "cheapest", leadTimeDays: 50, paymentTerms: "33/33/33", instalments: thirds() },
  { id: "sup_2", name: "Supplier 2", role: "simulated", quality: 4.7, priceTier: "premium", leadTimeDays: 25, paymentTerms: "40/60", instalments: [{ pct: 40, when: "order" }, { pct: 60, when: "shipment" }] },
  { id: "sup_3", name: "Supplier 3", role: "simulated", quality: 4.0, priceTier: "mid", leadTimeDays: 15, paymentTerms: "100% upfront", instalments: [{ pct: 100, when: "order" }] },
];

function thirds(): Instalment[] {
  return [
    { pct: 33.34, when: "order" },
    { pct: 33.33, when: "production" },
    { pct: 33.33, when: "shipment" },
  ];
}

export async function seed() {
  await db()
    .insert(suppliers)
    .values(DEFAULT_SUPPLIERS)
    .onConflictDoUpdate({
      target: suppliers.id,
      set: {
        quality: sql`excluded.quality`,
        priceTier: sql`excluded.price_tier`,
        leadTimeDays: sql`excluded.lead_time_days`,
        paymentTerms: sql`excluded.payment_terms`,
        instalments: sql`excluded.instalments`,
      },
    });
}

export const list = () => db().select().from(suppliers).orderBy(asc(suppliers.id));

export async function get(id: string): Promise<Supplier | null> {
  const [s] = await db().select().from(suppliers).where(eq(suppliers.id, id));
  return s ?? null;
}
