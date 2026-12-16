import { PGlite } from "@electric-sql/pglite";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate as migratePostgres } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import * as schema from "./schema";

const MIGRATIONS = new URL("../../drizzle", import.meta.url).pathname;

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

/**
 * Real Postgres in development and production; in-process PGlite (the same
 * Postgres, compiled to WASM) for tests, so they need no Docker and stay fast.
 * Both run the same migrations.
 */
export async function connect(url: string): Promise<Db> {
  if (url.startsWith("pglite://")) {
    const db = drizzlePglite(new PGlite(), { schema });
    await migratePglite(db, { migrationsFolder: MIGRATIONS });
    return db as unknown as Db;
  }
  const db = drizzlePostgres(postgres(url, { max: 10, onnotice: () => {} }), { schema });
  await migratePostgres(db, { migrationsFolder: MIGRATIONS });
  return db as unknown as Db;
}

let current: Db | null = null;

/** Opens the process-wide connection once, at startup (or per test file). */
export async function initDb(url: string) {
  current = await connect(url);
  return current;
}

/** The process-wide database. Modules call this instead of passing a handle through every function. */
export function db(): Db {
  if (!current) throw new Error("Database not initialised: call initDb() at startup");
  return current;
}
