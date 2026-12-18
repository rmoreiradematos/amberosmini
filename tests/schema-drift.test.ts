import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyDir, schemaDrift, schemaFiles, statementSchemas } from "../scripts/schema-drift";

const root = join(import.meta.dir, "..");

/** A copy of what drizzle-kit reads: config, migrations, schemas, and the repo's node_modules. */
function tempCopy(): string {
  const dir = join(mkdtempSync(join(tmpdir(), "drift-")), "repo");
  mkdirSync(join(dir, "server/db"), { recursive: true });
  copyFileSync(join(root, "drizzle.config.ts"), join(dir, "drizzle.config.ts"));
  copyDir(join(root, "drizzle"), join(dir, "drizzle"));
  copyFileSync(join(root, "server/db/schema.ts"), join(dir, "server/db/schema.ts"));
  for (const m of readdirSync(join(root, "server/modules"))) {
    const schema = join(root, "server/modules", m, "schema.ts");
    if (!existsSync(schema)) continue; // modules that don't own tables yet (e.g. quotes before its schema card)
    mkdirSync(join(dir, "server/modules", m), { recursive: true });
    copyFileSync(schema, join(dir, "server/modules", m, "schema.ts"));
  }
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  return dir;
}

const sqlFiles = (dir: string) => readdirSync(join(dir, "drizzle")).filter((f) => f.endsWith(".sql")).sort();

describe("schema drift", () => {
  test(
    "a schema change without its migration fails and names the schema file; generating the migration makes it pass",
    async () => {
      const dir = tempCopy();
      expect((await schemaDrift(dir)).ok).toBe(true);

      const file = join(dir, "server/modules/catalog/schema.ts");
      writeFileSync(file, readFileSync(file, "utf8").replace(`color: text("color").notNull(),`, `color: text("color").notNull(),\n    family: text("family"),`));
      const migrations = sqlFiles(dir);

      const drifted = await schemaDrift(dir);
      expect(drifted.ok).toBe(false);
      expect(drifted.files).toEqual(["server/modules/catalog/schema.ts"]);
      expect(drifted.output).toContain("server/modules/catalog/schema.ts");
      expect(drifted.output).toContain(`ADD COLUMN "family" text`);
      expect(drifted.output).not.toContain("suppliers/schema.ts");
      // The check generates into a temporary folder, never into drizzle/.
      expect(sqlFiles(dir)).toEqual(migrations);

      const gen = Bun.spawn([process.execPath, "x", "drizzle-kit", "generate"], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      expect(await gen.exited).toBe(0);
      expect(sqlFiles(dir).length).toBe(migrations.length + 1);

      const fixed = await schemaDrift(dir);
      expect(fixed.output).toBe("Schema drift: none, every schema change has its migration.");
      expect(fixed.ok).toBe(true);
    },
    120_000,
  );

  test(
    "a change drizzle-kit would ask about (a rename) fails instead of waiting for an answer",
    async () => {
      const dir = tempCopy();
      const file = join(dir, "server/modules/catalog/schema.ts");
      writeFileSync(file, readFileSync(file, "utf8").replace(`color: text("color").notNull(),`, `colour: text("colour").notNull(),`));
      const drifted = await schemaDrift(dir, 20_000);
      expect(drifted.ok).toBe(false);
      expect(drifted.output).toContain("bun run db:generate");
    },
    60_000,
  );

  test("each module's pgSchema maps to its schema file", () => {
    const files = schemaFiles(root);
    expect(files.get("catalog")).toBe("server/modules/catalog/schema.ts");
    expect(files.get("suppliers")).toBe("server/modules/suppliers/schema.ts");
    expect(files.get("quotes")).toBe("server/modules/quotes/schema.ts");
    expect(files.get("negotiation")).toBe("server/modules/negotiation/schema.ts");
    expect(files.get("purchasing")).toBe("server/modules/purchasing/schema.ts");
    expect(files.has("assistant")).toBe(false);
  });

  test("statements are attributed to the schema they act on, not the ones they reference", () => {
    const sql = [
      `CREATE SCHEMA "quotes";`,
      `CREATE TABLE "quotes"."lines" ("id" text, "product_id" uuid REFERENCES "catalog"."products"("id"));`,
      `CREATE INDEX "lines_idx" ON "quotes"."lines" USING btree ("id");`,
      `CREATE TABLE "loose" ("id" text);`,
    ].join("\n--> statement-breakpoint\n");
    expect(statementSchemas(sql).map((s) => s.schema)).toEqual(["quotes", "quotes", "quotes", "public"]);
  });
});
