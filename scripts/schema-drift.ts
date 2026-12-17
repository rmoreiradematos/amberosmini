import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

/**
 * Schema drift check. PGlite tests migrate from scratch, so a schema change
 * without its migration passes every test and then breaks the real Postgres.
 * We run `drizzle-kit generate` into a copy of `drizzle/`: if it writes a
 * migration, the schema has changes the committed migrations don't have.
 */
export type Drift = { ok: boolean; output: string; files: string[] };

const SQL_FILE = /\.sql$/;

/** Copies a folder recursively. */
export function copyDir(from: string, to: string) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    if (statSync(src).isDirectory()) copyDir(src, join(to, name));
    else copyFileSync(src, join(to, name));
  }
}

/** `pgSchema("x")` in each `server/modules/<m>/schema.ts` → that file, so a statement on `"x".…` names its file. */
export function schemaFiles(repo: string): Map<string, string> {
  const out = new Map<string, string>();
  const modules = join(repo, "server/modules");
  if (!existsSync(modules)) return out;
  for (const m of readdirSync(modules).sort()) {
    const file = join(modules, m, "schema.ts");
    if (!existsSync(file)) continue;
    for (const [, name] of readFileSync(file, "utf8").matchAll(/pgSchema\(\s*["'`]([^"'`]+)["'`]\s*\)/g)) {
      if (name) out.set(name, relative(repo, file));
    }
  }
  return out;
}

/** The Postgres schema each statement acts on: `CREATE SCHEMA "x"` or the first `"x"."table"`. */
export function statementSchemas(sql: string): { schema: string; statement: string }[] {
  return sql
    .split(/-->\s*statement-breakpoint|;\s*\n/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .map((statement) => {
      const named = /\bSCHEMA\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?"([^"]+)"/i.exec(statement) ?? /"([^"]+)"\s*\.\s*"/.exec(statement);
      return { schema: named?.[1] ?? "public", statement };
    });
}

async function run(cmd: string[], cwd: string, timeoutMs: number) {
  const p = Bun.spawn(cmd, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => p.kill(), timeoutMs);
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { code, out: `${stdout}${stderr}`.trim() };
}

/** Generates into a temporary folder and fails if a migration comes out, naming the schema files that drifted. */
export async function schemaDrift(repo: string, timeoutMs = 60_000): Promise<Drift> {
  const tmp = mkdtempSync(join(tmpdir(), "schema-drift-"));
  try {
    const out = join(tmp, "drizzle");
    const committed = join(repo, "drizzle");
    if (existsSync(committed)) copyDir(committed, out);
    else mkdirSync(out);
    const before = new Set(readdirSync(out).filter((f) => SQL_FILE.test(f)));

    // The repo's own config, run from the temporary folder: drizzle-kit reads `out`
    // relative to the working directory, so the schema paths are made absolute instead.
    const config = join(tmp, "drizzle.config.ts");
    writeFileSync(
      config,
      [
        `import { resolve } from "node:path";`,
        `import base from ${JSON.stringify(join(repo, "drizzle.config.ts"))};`,
        `const repo = ${JSON.stringify(repo)};`,
        `const schema = Array.isArray(base.schema) ? base.schema.map((s) => resolve(repo, s)) : resolve(repo, base.schema);`,
        `export default { ...base, schema, out: "./drizzle" };`,
        "",
      ].join("\n"),
    );
    const gen = await run([join(repo, "node_modules/.bin/drizzle-kit"), "generate", `--config=${config}`], tmp, timeoutMs);
    const generated = readdirSync(out).filter((f) => SQL_FILE.test(f) && !before.has(f)).sort();
    // drizzle-kit exits 0 on some errors, so "no migration" only counts when it says so.
    if (gen.code !== 0 || (!generated.length && !/No schema changes/i.test(gen.out))) {
      return {
        ok: false,
        files: [],
        output: `Schema drift: drizzle-kit generate failed (exit ${gen.code}); it may need an answer, e.g. for a rename.\n${gen.out}\nRun \`bun run db:generate\` and commit the migration with the schema change.`,
      };
    }

    if (!generated.length) return { ok: true, files: [], output: "Schema drift: none, every schema change has its migration." };

    const owners = schemaFiles(repo);
    const bySchemaFile = new Map<string, string[]>();
    for (const f of generated) {
      for (const { schema, statement } of statementSchemas(readFileSync(join(out, f), "utf8"))) {
        const file = owners.get(schema) ?? `(no schema file declares pgSchema("${schema}"))`;
        bySchemaFile.set(file, [...(bySchemaFile.get(file) ?? []), statement]);
      }
    }
    const files = [...bySchemaFile.keys()].sort();
    return {
      ok: false,
      files,
      output: [
        "Schema drift: the schema has changes no committed migration has.",
        ...files.flatMap((file) => [`  ${file}`, ...(bySchemaFile.get(file) ?? []).map((s) => `    ${s}`)]),
        "Run `bun run db:generate` and commit the migration with the schema change.",
      ].join("\n"),
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
