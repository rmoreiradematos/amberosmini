import { initDb } from "../server/db/client";
import { env } from "../server/env";
import { loadCatalogCsv, readCatalogFixture } from "../server/modules/catalog/load";

/** Loads fixtures/catalog/products.csv into catalog.products. Safe to run again. */
await initDb(env.DATABASE_URL);
const n = await loadCatalogCsv(await readCatalogFixture());
console.log(`Catalog: ${n} products`);
process.exit(0);
