import { initDb } from "../server/db/client";
import { resetNames } from "../server/modules/assistant/navigate";
import { loadCatalogCsv, readCatalogFixture } from "../server/modules/catalog/load";
import * as suppliers from "../server/modules/suppliers";

/** A fresh in-memory Postgres with the real catalog and the three suppliers. */
export async function freshDb() {
  const db = await initDb("pglite://memory");
  await suppliers.seed();
  await loadCatalogCsv(await readCatalogFixture());
  resetNames();
  return db;
}
