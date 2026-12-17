import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate as migratePostgres } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import * as schema from "./schema";

/** Prefer the repo folder so a bundled server still finds the SQL files. */
function migrationsFolder(): string {
  const fromCwd = join(process.cwd(), "drizzle");
  if (existsSync(fromCwd)) return fromCwd;
  return fileURLToPath(new URL("../../drizzle", import.meta.url));
}

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

/**
 * Real Postgres in development and production; in-process PGlite (the same
 * Postgres, compiled to WASM) for tests, so they need no Docker and stay fast.
 * Both run the same migrations.
 */
export async function connect(url: string): Promise<Db> {
  const folder = migrationsFolder();
  if (url.startsWith("pglite:")) {
    const { PGlite } = await import("@electric-sql/pglite");
    const { drizzle: drizzlePglite } = await import("drizzle-orm/pglite");
    const { migrate: migratePglite } = await import("drizzle-orm/pglite/migrator");
    const path = url.slice("pglite://".length);
    const dataDir = path === "" || path === "memory" ? undefined : path;
    const db = drizzlePglite(new PGlite(dataDir), { schema });
    if (existsSync(folder)) await migratePglite(db, { migrationsFolder: folder });
    return db as unknown as Db;
  }
  const unpooled = process.env.DATABASE_URL_UNPOOLED?.trim();
  const pooled = process.env.DATABASE_URL?.trim();
  const connectionString = unpooled && pooled && url === pooled ? unpooled : url;
  const db = drizzlePostgres(postgres(connectionString, { max: 5, prepare: false, onnotice: () => {} }), { schema });
  if (existsSync(folder)) await migratePostgres(db, { migrationsFolder: folder });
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
