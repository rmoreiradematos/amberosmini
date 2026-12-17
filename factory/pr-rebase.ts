/**
 * PR rebase agent: watches open pull requests and keeps their branches on top of
 * the base (usually origin/main). No LLM — only git + `gh`, same login as you.
 *
 *   bun run factory:rebase          watch (polls every FACTORY_REBASE_POLL_SECONDS)
 *   bun run factory:rebase --once   one pass over open PRs, then exit
 *
 * On conflict it aborts the rebase and comments on the PR with the files; it
 * never force-pushes over someone else's newer tip (`--force-with-lease`).
 */
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

export type OpenPr = { number: number; url: string; headRefName: string; baseRefName: string; title: string };

export type RebaseResult =
  | { status: "up-to-date" }
  | { status: "rebased"; before: string; after: string }
  | { status: "conflict"; files: string[] }
  | { status: "skipped"; reason: string };

export type RebaseDeps = {
  /** Repo that has the remotes (usually the main checkout). */
  repo: string;
  remote?: string;
  gh?: string;
  /** Where temporary worktrees for rebases live. */
  worktrees?: string;
  log?: (m: string) => void;
  /** When false, still rebases/pushes but does not comment on conflicts. */
  comment?: boolean;
};

async function run(cwd: string, cmd: string[], stdin?: string) {
  const p = Bun.spawn(cmd, { cwd, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { ok: code === 0, out: out.trim(), err: err.trim(), code };
}

const sh = async (cwd: string, ...cmd: string[]) => {
  const r = await run(cwd, cmd);
  if (!r.ok) throw new Error(`${cmd.join(" ")} failed (${r.code}): ${r.err || r.out}`);
  return r.out;
};

/** Open PRs against `base` on this repo (via `gh`). */
export async function listOpenPrs(repo: string, opts: { base?: string; gh?: string } = {}): Promise<OpenPr[]> {
  const gh = opts.gh ?? "gh";
  const base = opts.base ?? "main";
  const r = await run(repo, [gh, "pr", "list", "--base", base, "--state", "open", "--json", "number,url,headRefName,baseRefName,title"]);
  if (!r.ok) throw new Error(`gh pr list failed: ${r.err || r.out}`);
  return JSON.parse(r.out || "[]") as OpenPr[];
}

/**
 * Rebases one PR head onto `remote/base` and force-with-lease pushes when it moved.
 * Uses a disposable worktree so the main checkout is never touched.
 */
export async function rebaseOpenPr(pr: OpenPr, d: RebaseDeps): Promise<RebaseResult> {
  const remote = d.remote ?? "origin";
  const gh = d.gh ?? "gh";
  const log = d.log ?? (() => {});
  const baseRef = `${remote}/${pr.baseRefName}`;
  const workRoot = d.worktrees ?? join(d.repo, "..", "amberosmini-worktrees", "pr-rebase");
  mkdirSync(workRoot, { recursive: true });
  const dir = join(workRoot, pr.headRefName.replace(/[^a-z0-9._-]+/gi, "-").slice(0, 80) || `pr-${pr.number}`);

  await sh(d.repo, "git", "fetch", "--quiet", remote, pr.baseRefName, pr.headRefName).catch(async () => {
    // Head may only exist as a PR ref.
    await sh(d.repo, "git", "fetch", "--quiet", remote, pr.baseRefName);
    await sh(d.repo, "git", "fetch", "--quiet", remote, `pull/${pr.number}/head:${pr.headRefName}`);
  });

  const baseSha = await sh(d.repo, "git", "rev-parse", baseRef);
  const headSha = await sh(d.repo, "git", "rev-parse", `refs/remotes/${remote}/${pr.headRefName}`).catch(() => sh(d.repo, "git", "rev-parse", pr.headRefName));
  const mergeBase = await sh(d.repo, "git", "merge-base", headSha, baseSha);
  if (mergeBase === baseSha) return { status: "up-to-date" };

  if (existsSync(dir)) await run(d.repo, ["git", "worktree", "remove", "--force", dir]);
  await sh(d.repo, "git", "worktree", "prune");
  // Detached HEAD: the card branch is often already checked out in another worktree, so we
  // never touch that ref locally — rebase here, then push the new tip to the remote name.
  await sh(d.repo, "git", "worktree", "add", "--force", "--detach", dir, headSha);

  try {
    const rebase = await run(dir, ["git", "rebase", baseSha]);
    if (!rebase.ok) {
      const files = (await run(dir, ["git", "diff", "--name-only", "--diff-filter=U"])).out.split("\n").filter(Boolean);
      await run(dir, ["git", "rebase", "--abort"]);
      if (d.comment !== false) {
        const body = `♻️ **Rebase agent**: couldn't rebase onto \`${pr.baseRefName}\` — conflict${files.length ? ` in:\n${files.map((f) => `- \`${f}\``).join("\n")}` : "."}\n\nFix the conflict locally, or move the Notion card back to To Do and let the factory retry.`;
        await run(dir, [gh, "pr", "comment", String(pr.number), "--body-file", "-"], body);
      }
      log(`  ✗ #${pr.number} conflict${files.length ? `: ${files.join(", ")}` : ""}`);
      return { status: "conflict", files };
    }

    const after = await sh(dir, "git", "rev-parse", "HEAD");
    if (after === headSha) return { status: "up-to-date" };

    const push = await run(dir, ["git", "push", "--force-with-lease", remote, `HEAD:refs/heads/${pr.headRefName}`]);
    if (!push.ok) {
      log(`  ✗ #${pr.number} push failed: ${push.err || push.out}`);
      return { status: "skipped", reason: push.err || push.out };
    }
    if (d.comment !== false) {
      await run(dir, [gh, "pr", "comment", String(pr.number), "--body-file", "-"], `♻️ **Rebase agent**: rebased onto \`${pr.baseRefName}\` (\`${headSha.slice(0, 7)}\` → \`${after.slice(0, 7)}\`).`);
    }
    log(`  ✓ #${pr.number} ${pr.headRefName} (${headSha.slice(0, 7)} → ${after.slice(0, 7)})`);
    return { status: "rebased", before: headSha, after };
  } finally {
    await run(d.repo, ["git", "worktree", "remove", "--force", dir]);
    await run(d.repo, ["git", "worktree", "prune"]);
  }
}

/** One pass: every open PR against the base, oldest first. */
export async function rebaseOpenPrs(d: RebaseDeps & { base?: string }): Promise<{ pr: OpenPr; result: RebaseResult }[]> {
  const base = d.base ?? "main";
  const prs = await listOpenPrs(d.repo, { base, gh: d.gh });
  const out: { pr: OpenPr; result: RebaseResult }[] = [];
  for (const pr of prs) {
    d.log?.(`→ #${pr.number} ${pr.title}`);
    try {
      out.push({ pr, result: await rebaseOpenPr(pr, d) });
    } catch (e) {
      const reason = (e as Error).message.slice(0, 500);
      d.log?.(`  ✗ #${pr.number} ${reason}`);
      out.push({ pr, result: { status: "skipped", reason } });
    }
  }
  return out;
}

if (import.meta.main) {
  const repo = resolve(import.meta.dir, "..");
  const poll = Number(process.env.FACTORY_REBASE_POLL_SECONDS ?? 60);
  const deps: RebaseDeps & { base?: string } = {
    repo,
    remote: process.env.FACTORY_REMOTE ?? "origin",
    gh: process.env.GH_BIN ?? "gh",
    base: process.env.FACTORY_BASE_BRANCH ?? "main",
    worktrees: resolve(repo, "..", "amberosmini-worktrees", "pr-rebase"),
    comment: process.env.FACTORY_REBASE_COMMENT !== "false",
    log: (m) => console.log(`[${new Date().toLocaleTimeString()}] ${m}`),
  };
  console.log(`♻️ PR rebase agent watching open PRs against ${deps.base} (remote ${deps.remote}).`);
  const once = async () => {
    const results = await rebaseOpenPrs(deps);
    const n = results.filter((r) => r.result.status === "rebased").length;
    const c = results.filter((r) => r.result.status === "conflict").length;
    console.log(`Done: ${results.length} PR(s), ${n} rebased, ${c} conflict(s).`);
    return results.length;
  };
  if (process.argv.includes("--once")) await once();
  else {
    for (;;) {
      try {
        await once();
      } catch (e) {
        console.error(`Rebase pass failed: ${(e as Error).message}`);
      }
      await Bun.sleep(poll * 1000);
    }
  }
}
