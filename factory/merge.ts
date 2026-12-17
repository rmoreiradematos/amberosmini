/**
 * `bun run factory:merge <branch>`: merges a card branch into main with its
 * migration. Card branches carry no migrations (two cards built in parallel
 * would both claim 0001 and fight over drizzle/meta/_journal.json), so the
 * migration is generated here, after the rebase, numbered after whatever main
 * already has:
 *
 *   1. drop anything under drizzle/ the branch carries, then rebase it on main
 *   2. drizzle-kit generate, in the card's worktree
 *   3. bun run check, with that migration in place
 *   4. commit the migration on the branch and merge it into main (--no-ff)
 *
 * Any failure stops before main moves. The main checkout must be on main with
 * no uncommitted changes, since the merge happens there.
 */
import { resolve } from "node:path";
import type { Git } from "./git";
import { generateMigration, MIGRATIONS, migrationName } from "./migrations";
import type { Check } from "./pipeline";

export type MergeDeps = { repo: string; base: string; git: Git; check: Check; log?: (m: string) => void };
export type Merged = { sha: string; migrations: string[]; dropped: string[] };

async function sh(cwd: string, ...cmd: string[]) {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")} failed (${code}): ${err.trim() || out.trim()}`);
  return out.trim();
}
const as = ["-c", "user.name=Factory", "-c", "user.email=factory@localhost"];
const dirty = (dir: string) => sh(dir, "git", "status", "--porcelain", "--untracked-files=no");

export async function mergeCard(branch: string, d: MergeDeps): Promise<Merged> {
  const log = d.log ?? (() => {});
  if (!(await d.git.exists(branch))) throw new Error(`No branch ${branch}.`);
  const head = await sh(d.repo, "git", "rev-parse", "--abbrev-ref", "HEAD");
  if (head !== d.base) throw new Error(`The checkout at ${d.repo} is on ${head}; the merge happens there, so check out ${d.base} first.`);
  if (await dirty(d.repo)) throw new Error(`The checkout at ${d.repo} has uncommitted changes; commit or set them aside first.`);

  const dir = await d.git.worktree(branch);
  if (await dirty(dir)) throw new Error(`The worktree of ${branch} (${dir}) has uncommitted changes.`);

  // 1. Migrations the branch carries would collide with main's. Replaying the commits that added them
  //    would conflict even if a later commit removed them, so such a branch becomes one commit without them.
  //    Net-zero vs fork (added then removed) still needs the squash — revert alone sees no files.
  const fork = await sh(dir, "git", "merge-base", "HEAD", d.base);
  const subjects = await sh(dir, "git", "log", "--reverse", "--format=%s", `${fork}..HEAD`);
  const carried = [...new Set((await sh(dir, "git", "log", "--name-only", "--pretty=format:", `${fork}..HEAD`, "--", `${MIGRATIONS}/`)).split("\n").filter(Boolean))].sort();
  const reverted = await d.git.revert(dir, `${MIGRATIONS}/`);
  const dropped = [...new Set([...reverted, ...carried])].sort();
  if (dropped.length) {
    await sh(dir, "git", "reset", "-q", "--soft", fork);
    await d.git.commitAll(dir, `${subjects.split("\n")[0] || branch}\n\n${subjects}\n\nWithout the migrations the branch carried; they are generated at merge:\n${dropped.join("\n")}`);
    log(`  dropped ${dropped.length} file(s) under ${MIGRATIONS}/ from ${branch}`);
  }
  try {
    await sh(dir, "git", ...as, "rebase", d.base);
  } catch (e) {
    await sh(dir, "git", "rebase", "--abort").catch(() => {});
    throw new Error(`${branch} doesn't rebase cleanly on ${d.base}; resolve it by hand.\n${(e as Error).message}`);
  }
  log(`  rebased ${branch} on ${d.base}`);

  // 2–3. The migration, numbered after main's, then the checks with it in place.
  //    Any failure here (generate throw or check) must leave drizzle/ clean — otherwise the next
  //    factory:merge aborts on porcelain and the worktree stays in an orphaned post-rebase state.
  const cleanMigrations = async () => {
    await sh(dir, "git", "checkout", "--", MIGRATIONS).catch(() => {});
    await sh(dir, "git", "clean", "-fdq", "--", MIGRATIONS);
  };
  let files: string[];
  try {
    files = (await generateMigration(dir, { name: migrationName(branch) })).map((f) => `${MIGRATIONS}/${f}`);
    log(files.length ? `  generated ${files.join(", ")}` : "  no schema change, no migration");
    const check = await d.check(dir);
    if (!check.ok) throw new Error(`\`bun run check\` fails on ${branch} rebased on ${d.base}; nothing was merged.\n${check.output.slice(-3000)}`);
  } catch (e) {
    await cleanMigrations();
    throw e;
  }

  // 4. The migration is committed on the branch and lands on main with the merge.
  if (files.length) await d.git.commitAll(dir, `Migration for ${branch}\n\n${files.join("\n")}`);
  await sh(d.repo, "git", ...as, "merge", "--no-ff", "-m", `Merge ${branch}`, branch);
  const sha = await sh(d.repo, "git", "rev-parse", "--short", "HEAD");
  log(`  ✓ merged ${branch} into ${d.base} (${sha})`);
  return { sha, migrations: files, dropped };
}

if (import.meta.main) {
  const branch = process.argv[2];
  if (!branch) {
    console.error("Usage: bun run factory:merge <branch>");
    process.exit(1);
  }
  const { localGit } = await import("./git");
  const { bunCheck } = await import("./check");
  const repo = resolve(import.meta.dir, "..");
  const base = process.env.FACTORY_BASE_BRANCH ?? "main";
  try {
    const r = await mergeCard(branch, { repo, base, git: localGit(repo, { base, worktrees: resolve(repo, "..", "amberosmini-worktrees") }), check: bunCheck, log: console.log });
    console.log(`Merged ${branch} into ${base} at ${r.sha}${r.migrations.length ? ` with ${r.migrations.join(", ")}` : ""}. Push ${base} when you're ready.`);
  } catch (e) {
    console.error(`✗ ${(e as Error).message}`);
    process.exit(1);
  }
}
