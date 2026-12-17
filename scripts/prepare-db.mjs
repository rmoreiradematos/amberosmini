/**
 * Applies Drizzle migrations and loads the catalog when the app host provides
 * Postgres. Skips when DATABASE_URL is unset (local builds, first platform
 * build). Never prints the connection string.
 */
import { readFile } from "node:fs/promises";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const url = process.env.DATABASE_URL_UNPOOLED?.trim() || process.env.DATABASE_URL?.trim() || "";
if (url === "" || url.startsWith("pglite:")) {
  console.log("prepare-db: no hosted Postgres URL, skipping migrate and seed");
  process.exit(0);
}

const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });

function parseCatalogCsv(text) {
  const [header, ...lines] = text.trim().split(/\r?\n/);
  if (header !== "brand,sku,name,color") throw new Error(`Unexpected catalog header: ${header}`);
  return lines.filter(Boolean).map((line) => {
    const [brand, sku, name, color] = line.split(",");
    if (!brand || !sku || !color || name === undefined) throw new Error(`Malformed catalog line: ${line}`);
    return { brand, sku, name: name === "" ? null : name, color };
  });
}

try {
  await sql`select pg_advisory_lock(7272742)`;
  const db = drizzle(sql);
  await migrate(db, { migrationsFolder: "drizzle" });
  console.log("prepare-db: migrations applied");

  const rows = parseCatalogCsv(await readFile("fixtures/catalog/products.csv", "utf8"));
  const chunk = 500;
  for (let i = 0; i < rows.length; i += chunk) {
    const batch = rows.slice(i, i + chunk);
    await sql`
      insert into catalog.products ${sql(batch, "brand", "sku", "name", "color")}
      on conflict (brand, sku) do update set name = excluded.name, color = excluded.color
    `;
  }
  const [{ n }] = await sql`select count(*)::int as n from catalog.products`;
  console.log(`prepare-db: catalog ${n} products`);
} finally {
  await sql`select pg_advisory_unlock(7272742)`.catch(() => undefined);
  await sql.end({ timeout: 5 });
}
