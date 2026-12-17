import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ruleFor, signatureOfCheck } from "../factory/cop";
import { checkMigrations, lintMigration, pendingMigrations } from "../scripts/migration-lint";

const rules = (sql: string) => lintMigration(sql).findings.map((f) => f.rule);

describe("migration lint: blocked statements", () => {
  test("DROP TABLE", () => {
    expect(rules(`DROP TABLE "catalog"."products";`)).toEqual(["DROP TABLE"]);
    expect(rules(`drop table if exists quotes.lines cascade;`)).toEqual(["DROP TABLE"]);
  });

  test("DROP COLUMN", () => {
    expect(rules(`ALTER TABLE "catalog"."products" DROP COLUMN "name";`)).toEqual(["DROP COLUMN"]);
  });

  test("RENAME, of a column or of a table", () => {
    expect(rules(`ALTER TABLE "catalog"."products" RENAME COLUMN "name" TO "title";`)).toEqual(["RENAME"]);
    expect(rules(`ALTER TABLE "catalog"."products" RENAME TO "items";`)).toEqual(["RENAME"]);
  });

  test("ALTER ... TYPE", () => {
    expect(rules(`ALTER TABLE "suppliers"."suppliers" ALTER COLUMN "quality" SET DATA TYPE integer;`)).toEqual(["ALTER ... TYPE"]);
    expect(rules(`ALTER TABLE suppliers.suppliers ALTER COLUMN quality TYPE integer USING quality::integer;`)).toEqual(["ALTER ... TYPE"]);
  });

  test("SET NOT NULL", () => {
    expect(rules(`ALTER TABLE "catalog"."products" ALTER COLUMN "name" SET NOT NULL;`)).toEqual(["SET NOT NULL"]);
  });

  test("ADD COLUMN ... NOT NULL without a default", () => {
    expect(rules(`ALTER TABLE "catalog"."products" ADD COLUMN "family" text NOT NULL;`)).toEqual(["ADD COLUMN NOT NULL without DEFAULT"]);
  });

  test("every blocked statement in a drizzle file is reported, one per statement", () => {
    const sql = [
      `ALTER TABLE "catalog"."products" ADD COLUMN "title" text;`,
      `ALTER TABLE "catalog"."products" DROP COLUMN "name";`,
      `DROP TABLE "assistant"."files";`,
    ].join("\n--> statement-breakpoint\n");
    const r = lintMigration(sql);
    expect(r.findings.map((f) => f.rule)).toEqual(["DROP COLUMN", "DROP TABLE"]);
    expect(r.findings[0]!.statement).toBe(`ALTER TABLE "catalog"."products" DROP COLUMN "name";`);
  });
});

describe("migration lint: allowed statements", () => {
  test("expand steps pass", () => {
    expect(rules(`CREATE TABLE "quotes"."lines" ("id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL, "sku" text NOT NULL);`)).toEqual([]);
    expect(rules(`ALTER TABLE "catalog"."products" ADD COLUMN "family" text;`)).toEqual([]);
    expect(rules(`ALTER TABLE "catalog"."products" ADD COLUMN "active" boolean DEFAULT true NOT NULL;`)).toEqual([]);
    expect(rules(`ALTER TABLE "catalog"."products" ADD COLUMN "seq" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY NOT NULL;`)).toEqual([]);
    expect(rules(`CREATE INDEX "products_sku_idx" ON "catalog"."products" USING btree ("sku");`)).toEqual([]);
    expect(rules(`ALTER TABLE "catalog"."products" ALTER COLUMN "name" DROP NOT NULL;`)).toEqual([]);
  });

  test("keywords inside identifiers, strings and comments don't count", () => {
    expect(rules(`ALTER TABLE "t" ADD COLUMN "rename_reason" text DEFAULT 'drop table' NOT NULL;`)).toEqual([]);
    expect(rules(`-- we used to DROP TABLE here\nCREATE TABLE "a"."b" ("id" text);`)).toEqual([]);
    expect(rules(`/* DROP COLUMN x */ CREATE TABLE "a"."b" ("id" text);`)).toEqual([]);
  });

  test("the init migration on main is clean", async () => {
    expect(lintMigration(await Bun.file(join(import.meta.dir, "../drizzle/0000_init.sql")).text()).findings).toEqual([]);
  });
});

describe("migration lint: override", () => {
  const sql = `-- destructive: card 42 drops the legacy name column after the backfill\nALTER TABLE "catalog"."products" DROP COLUMN "name";`;

  test("a `-- destructive: <reason>` comment allows the migration and keeps the reason", () => {
    const r = lintMigration(sql);
    expect(r.findings.map((f) => f.rule)).toEqual(["DROP COLUMN"]);
    expect(r.override).toBe("card 42 drops the legacy name column after the backfill");
  });

  test("an empty reason is not an override", () => {
    expect(lintMigration(`-- destructive:\nDROP TABLE "a"."b";`).override).toBeUndefined();
  });

  test("the check fails without the override and prints the reason with it", () => {
    const blocked = checkMigrations([{ file: "drizzle/0001_x.sql", sql: `ALTER TABLE "catalog"."products" DROP COLUMN "name";` }]);
    expect(blocked.ok).toBe(false);
    expect(blocked.output).toContain("drizzle/0001_x.sql");
    expect(blocked.output).toContain("DROP COLUMN");
    expect(blocked.output).toContain("expand first, migrate data, contract in a later card");

    const allowed = checkMigrations([{ file: "drizzle/0001_x.sql", sql }]);
    expect(allowed.ok).toBe(true);
    expect(allowed.output).toContain("card 42 drops the legacy name column after the backfill");
  });

  test("clean or no migrations pass", () => {
    expect(checkMigrations([]).ok).toBe(true);
    expect(checkMigrations([{ file: "drizzle/0001_x.sql", sql: `CREATE TABLE "a"."b" ("id" text);` }]).ok).toBe(true);
  });
});

describe("migration lint: which migrations", () => {
  async function sh(cwd: string, ...cmd: string[]) {
    const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
    if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text());
  }

  test("only migrations not yet on main are linted, committed on the branch or not", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "migrations-")), "repo");
    await sh(tmpdir(), "git", "init", "-q", "-b", "main", dir);
    mkdirSync(join(dir, "drizzle/meta"), { recursive: true });
    writeFileSync(join(dir, "drizzle/0000_init.sql"), `DROP TABLE "old";`);
    writeFileSync(join(dir, "drizzle/meta/_journal.json"), "{}");
    await sh(dir, "git", "add", "-A");
    await sh(dir, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    await sh(dir, "git", "checkout", "-qb", "card/x");
    writeFileSync(join(dir, "drizzle/0001_committed.sql"), `CREATE TABLE "a" ("id" text);`);
    await sh(dir, "git", "add", "-A");
    await sh(dir, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "branch");
    writeFileSync(join(dir, "drizzle/0002_untracked.sql"), `DROP TABLE "a";`);

    const pending = await pendingMigrations(dir, "main");
    expect(pending.map((m) => m.file)).toEqual(["drizzle/0001_committed.sql", "drizzle/0002_untracked.sql"]);
    expect(pending[1]!.sql).toBe(`DROP TABLE "a";`);
  });
});

describe("AmberCop: destructive migrations", () => {
  test("a failed migration check has its own signature and rule", () => {
    const { output } = checkMigrations([{ file: "drizzle/0001_x.sql", sql: `DROP TABLE "a"."b";` }]);
    expect(signatureOfCheck(output)).toBe("destructive-migration");
    expect(ruleFor("destructive-migration")).toContain("expand first, migrate data, contract in a later card");
  });
});
