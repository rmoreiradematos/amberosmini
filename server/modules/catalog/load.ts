import { sql } from "drizzle-orm";
import { db } from "../../db/client";
import { products } from "./schema";

export type CatalogRow = { brand: string; sku: string; name: string | null; color: string };

/** Parses the catalog CSV (brand,sku,name,color) without touching the database. */
export function parseCatalogCsv(text: string): CatalogRow[] {
  const [header, ...lines] = text.trim().split(/\r?\n/);
  if (header !== "brand,sku,name,color") throw new Error(`Unexpected catalog header: ${header}`);
  return lines.map((line) => {
    const [brand, sku, name, color] = line.split(",");
    if (!brand || !sku || !color || name === undefined) throw new Error(`Malformed catalog line: ${line}`);
    return { brand, sku, name: name || null, color };
  });
}

/**
 * Loads the catalog CSV (brand,sku,name,color). The source has 130 malformed
 * rows with no name: kept as they are, never invented. Safe to run again.
 */
export async function loadCatalogCsv(text: string) {
  const rows = parseCatalogCsv(text);
  for (let i = 0; i < rows.length; i += 1000) {
    await db()
      .insert(products)
      .values(rows.slice(i, i + 1000))
      .onConflictDoUpdate({ target: [products.brand, products.sku], set: { name: sql`excluded.name`, color: sql`excluded.color` } });
  }
  return rows.length;
}

/** The challenge catalog. It is gitignored, so a fresh clone has to be given it. */
export async function readCatalogFixture() {
  const file = Bun.file(new URL("../../../fixtures/catalog/products.csv", import.meta.url));
  if (!(await file.exists())) throw new Error("fixtures/catalog/products.csv is missing. The challenge data is not in git: copy products.csv there (see README).");
  return file.text();
}
