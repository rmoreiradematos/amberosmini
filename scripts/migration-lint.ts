import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Destructive migration lint. Renaming a column in a Drizzle schema generates
 * DROP + ADD, and the data is gone. Migrations follow expand/contract instead:
 * add the new shape, migrate the data, remove the old shape in a later card.
 * A migration that really must be destructive says so with
 * `-- destructive: <reason>`, and the reason is printed by the check.
 */
export const EXPAND_CONTRACT = "expand first, migrate data, contract in a later card";

export type Finding = { rule: string; statement: string };
export type Lint = { findings: Finding[]; override?: string };
export type Migration = { file: string; sql: string };

const BLOCKED: { rule: string; test: (clean: string) => boolean }[] = [
  { rule: "DROP TABLE", test: (s) => /\bDROP\s+TABLE\b/i.test(s) },
  { rule: "DROP COLUMN", test: (s) => /\bDROP\s+COLUMN\b/i.test(s) },
  { rule: "RENAME", test: (s) => /\bRENAME\b/i.test(s) },
  { rule: "ALTER ... TYPE", test: (s) => /\bALTER\s+COLUMN\s+\S+\s+(SET\s+DATA\s+)?TYPE\b/i.test(s) },
  { rule: "SET NOT NULL", test: (s) => /\bSET\s+NOT\s+NULL\b/i.test(s) },
  {
    rule: "ADD COLUMN NOT NULL without DEFAULT",
    // Identity and serial columns fill themselves, so existing rows get a value.
    test: (s) =>
      s
        .split(/\bADD\s+COLUMN\b/i)
        .slice(1)
        .some((col) => /\bNOT\s+NULL\b/i.test(col) && !/\b(DEFAULT|GENERATED|SERIAL|BIGSERIAL|SMALLSERIAL)\b/i.test(col)),
  },
];

/**
 * Splits SQL into statements. `text` is the statement without comments, for the
 * report; `clean` also blanks string literals and quoted identifiers, so a column
 * named "rename_reason" or a default of 'drop table' doesn't trip a rule.
 */
function statements(sql: string): { text: string; clean: string }[] {
  const out: { text: string; clean: string }[] = [];
  let text = "";
  let clean = "";
  const push = () => {
    if (clean.trim()) out.push({ text: text.replace(/\s+/g, " ").trim(), clean });
    text = clean = "";
  };
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    const two = sql.slice(i, i + 2);
    if (two === "--" || two === "/*") {
      const end = two === "--" ? sql.indexOf("\n", i) : sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : two === "--" ? end : end + 2;
      text += " ";
      clean += " ";
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === c && sql[j + 1] !== c)) j += sql[j] === c ? 2 : 1;
      text += sql.slice(i, j + 1);
      clean += c + c;
      i = j + 1;
      continue;
    }
    text += c;
    clean += c;
    i++;
    if (c === ";") push();
  }
  push();
  return out;
}

export function lintMigration(sql: string): Lint {
  const findings: Finding[] = [];
  for (const s of statements(sql)) {
    for (const b of BLOCKED) if (b.test(s.clean)) findings.push({ rule: b.rule, statement: s.text });
  }
  const override = /^[ \t]*--[ \t]*destructive:[ \t]*(\S.*?)\s*$/im.exec(sql)?.[1];
  return override ? { findings, override } : { findings };
}

/** The checked-out `drizzle/*.sql` files that the base branch doesn't have yet, committed or not. */
export async function pendingMigrations(repo: string, base: string): Promise<Migration[]> {
  const dir = join(repo, "drizzle");
  if (!existsSync(dir)) return [];
  const local = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => `drizzle/${f}`);
  const p = Bun.spawn(["git", "ls-tree", "--name-only", base, "drizzle/"], { cwd: repo, stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  // Without a base branch to compare against, every migration counts as new.
  const onBase = new Set(code === 0 ? out.split("\n").filter(Boolean) : []);
  return local.filter((f) => !onBase.has(f)).map((file) => ({ file, sql: readFileSync(join(repo, file), "utf8") }));
}

/** Lints each migration; fails on any destructive one without an override. */
export function checkMigrations(migrations: Migration[], base = "main"): { ok: boolean; output: string } {
  const lines: string[] = [];
  let ok = true;
  for (const m of migrations) {
    const { findings, override } = lintMigration(m.sql);
    if (!findings.length) continue;
    const list = findings.map((f) => `    ${f.rule}: ${f.statement}`);
    if (override) {
      lines.push(`  ${m.file}: destructive migration allowed: ${override}`, ...list);
    } else {
      ok = false;
      lines.push(`  ${m.file}: destructive migration blocked`, ...list);
    }
  }
  const head = `Migrations: ${migrations.length} not yet on ${base}`;
  if (ok) return { ok, output: [head + (lines.length ? "" : ", none destructive."), ...lines].join("\n") };
  return {
    ok,
    output: [
      head,
      ...lines,
      `Migrations ${EXPAND_CONTRACT}. Only when the card asks for a destructive change, add \`-- destructive: <reason>\` to the migration.`,
    ].join("\n"),
  };
}
