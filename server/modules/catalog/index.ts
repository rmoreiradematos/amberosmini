import { and, asc, eq, ilike, isNotNull, or, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { env } from "../../env";
import type { MatchableProduct } from "./match";
import { products } from "./schema";

/**
 * Catalog: the brand's products, the source of truth for quoted SKUs.
 * Every read is scoped to the brand using the app (ADR-002).
 */
export type Product = typeof products.$inferSelect;
export { match, normaliseSku, MATCH_STATUSES, type MatchResult, type MatchStatus, type MatchableProduct } from "./match";

/** Every catalog row the SKU matcher may use (brand-scoped). */
export async function matchableProducts(): Promise<MatchableProduct[]> {
  return db().select({ brand: products.brand, sku: products.sku, name: products.name }).from(products).where(mine());
}

const mine = () => eq(products.brand, env.BRAND);

export async function getBySku(sku: string): Promise<Product | null> {
  const [p] = await db().select().from(products).where(and(mine(), eq(products.sku, sku)));
  return p ?? null;
}

/** SKUs or product names containing the text, most specific first. */
export async function search(text: string, limit = 50): Promise<Product[]> {
  const q = text.trim();
  if (!q) return db().select().from(products).where(mine()).orderBy(asc(products.sku)).limit(limit);
  return db()
    .select()
    .from(products)
    .where(and(mine(), or(ilike(products.sku, `%${q}%`), ilike(products.name, `%${q}%`))))
    .orderBy(sql`${products.sku} ilike ${`${q}%`} desc`, asc(products.sku))
    .limit(limit);
}

/** One row per product name (a style), with how many SKUs it has. */
export async function styles(): Promise<{ name: string; skus: number }[]> {
  return db()
    .select({ name: sql<string>`${products.name}`, skus: sql<number>`count(*)::int` })
    .from(products)
    .where(and(mine(), isNotNull(products.name)))
    .groupBy(products.name)
    .orderBy(asc(products.name));
}

export async function count(): Promise<number> {
  const [r] = await db().select({ n: sql<number>`count(*)::int` }).from(products).where(mine());
  return r?.n ?? 0;
}
