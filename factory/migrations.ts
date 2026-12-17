import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

/**
 * Migrations belong to `main`, not to card branches. Two cards built in
 * parallel would both generate `0001_*.sql` and fight over
 * `drizzle/meta/_journal.json`, so a card branch carries only its schema
 * change: the factory reverts anything under `drizzle/` before it commits,
 * the migration is generated when the card is merged (`bun run factory:merge`),
 * and checks and previews generate it on the fly without keeping it.
 */
export const MIGRATIONS = "drizzle";

async function sh(cwd: string, ...cmd: string[]) {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")} failed (${code}): ${err.trim() || out.trim()}`);
  return out.trim();
}

function copyTree(from: string, to: string) {
  mkdirSync(to, { recursive: true });
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (e.isDirectory()) copyTree(join(from, e.name), join(to, e.name));
    else copyFileSync(join(from, e.name), join(to, e.name));
  }
}

const sqlFiles = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".sql")) : []);

/**
 * Runs `drizzle-kit generate` in a project directory and returns the SQL files
 * it wrote (none when the schema didn't change). `out` writes them to another
 * folder instead of the project's own `drizzle/`.
 */
export async function generateMigration(dir: string, opts: { name?: string; out?: string } = {}): Promise<string[]> {
  const out = opts.out ?? join(dir, MIGRATIONS);
  const before = new Set(sqlFiles(out));
  const args = ["bunx", "drizzle-kit", "generate"];
  let config: string | undefined;
  if (opts.out) {
    // Same config as the project, another output folder: drizzle-kit takes `out` only from a config file.
    // Its paths resolve from the config's own folder, so the schema paths are made absolute.
    config = join(mkdtempSync(join(tmpdir(), "drizzle-config-")), "drizzle.config.ts");
    writeFileSync(
      config,
      [
        `import base from ${JSON.stringify(join(dir, "drizzle.config.ts"))};`,
        `const abs = (p: string) => (p.startsWith("/") ? p : ${JSON.stringify(`${dir}/`)} + p.replace(/^\\.\\//, ""));`,
        // drizzle-kit writes to `./${out}`, so `out` must be relative to the project.
        `export default { ...base, schema: [base.schema].flat().map(abs), out: ${JSON.stringify(relative(dir, opts.out))} };`,
        "",
      ].join("\n"),
    );
    args.push("--config", config);
  }
  if (opts.name) args.push("--name", opts.name);
  try {
    // drizzle-kit can exit 0 after an error, so its output is checked too.
    const p = Bun.spawn(args, { cwd: dir, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0 || /^\s*Error\b/m.test(err)) throw new Error(`drizzle-kit generate failed (${code}): ${(err.trim() || out.trim()).slice(0, 2000)}`);
  } finally {
    if (config) rmSync(join(config, ".."), { recursive: true, force: true });
  }
  return sqlFiles(out)
    .filter((f) => !before.has(f))
    .sort();
}

/** A migration name for a card branch: `card/s1-add-colour` → `s1_add_colour`. */
export const migrationName = (branch: string) =>
  branch
    .replace(/^card\//, "")
    .replace(/[^a-z0-9]+/gi, "_")
    .replace(/^_|_$/g, "")
    .toLowerCase()
    .slice(0, 40);

/**
 * The card's pending schema change as a migrations folder: the project's own
 * migrations plus the one generated from its schema, in a temporary folder, so
 * it can be applied to a database migrated from `main` without touching the
 * worktree. `files` is empty when the card doesn't change the schema.
 */
export async function pendingMigration(dir: string): Promise<{ folder: string; files: string[]; dispose: () => void }> {
  const folder = mkdtempSync(join(tmpdir(), "pending-migration-"));
  const dispose = () => rmSync(folder, { recursive: true, force: true });
  try {
    const own = join(dir, MIGRATIONS);
    if (existsSync(own)) copyTree(own, folder);
    const files = await generateMigration(dir, { name: "pending", out: folder });
    return { folder, files, dispose };
  } catch (e) {
    dispose();
    throw e;
  }
}

/**
 * Runs `fn` with the card's pending migration generated in the worktree, then
 * removes it again. Card branches carry no migration, but tests run on
 * migrations (PGlite migrates from `drizzle/`), so the checks need it. When
 * `drizzle/` already has uncommitted changes, they are used as they are.
 */
export async function withPendingMigration<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  if (!existsSync(join(dir, "drizzle.config.ts")) || (await sh(dir, "git", "status", "--porcelain", "--", MIGRATIONS))) return fn();
  try {
    await generateMigration(dir, { name: "pending" });
    return await fn();
  } finally {
    await sh(dir, "git", "checkout", "--", MIGRATIONS).catch(() => {});
    await sh(dir, "git", "clean", "-fdq", "--", MIGRATIONS);
  }
}
