import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rebaseOpenPr, type OpenPr } from "../factory/pr-rebase";

async function sh(cwd: string, ...cmd: string[]) {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")} failed: ${err || out}`);
  return out.trim();
}

/** Bare origin + clone with main and a PR branch, so rebase/push behave like GitHub. */
async function twin() {
  const root = mkdtempSync(join(tmpdir(), "pr-rebase-"));
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  await sh(root, "git", "init", "-q", "--bare", origin);
  await sh(root, "git", "clone", "-q", origin, repo);
  writeFileSync(join(repo, "a.txt"), "base\n");
  await sh(repo, "git", "add", "-A");
  await sh(repo, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  await sh(repo, "git", "branch", "-M", "main");
  await sh(repo, "git", "push", "-q", "-u", "origin", "main");
  return { root, origin, repo, worktrees: join(root, "wt") };
}

const pr = (head: string): OpenPr => ({ number: 1, url: "https://example/pr/1", headRefName: head, baseRefName: "main", title: "feat" });

describe("PR rebase agent", () => {
  let t: Awaited<ReturnType<typeof twin>>;
  beforeEach(async () => {
    t = await twin();
  }, 30_000);

  test("a branch already on main is up-to-date", async () => {
    await sh(t.repo, "git", "checkout", "-qb", "card/a");
    writeFileSync(join(t.repo, "b.txt"), "feature\n");
    await sh(t.repo, "git", "add", "-A");
    await sh(t.repo, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "feature");
    await sh(t.repo, "git", "push", "-q", "-u", "origin", "card/a");
    await sh(t.repo, "git", "checkout", "-q", "main");

    const result = await rebaseOpenPr(pr("card/a"), { repo: t.repo, worktrees: t.worktrees, comment: false });
    expect(result.status).toBe("up-to-date");
  });

  test("a branch behind main is rebased and force-with-lease pushed", async () => {
    await sh(t.repo, "git", "checkout", "-qb", "card/b");
    writeFileSync(join(t.repo, "feat.txt"), "feat\n");
    await sh(t.repo, "git", "add", "-A");
    await sh(t.repo, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "feat");
    await sh(t.repo, "git", "push", "-q", "-u", "origin", "card/b");
    const before = await sh(t.repo, "git", "rev-parse", "HEAD");

    await sh(t.repo, "git", "checkout", "-q", "main");
    writeFileSync(join(t.repo, "main.txt"), "later\n");
    await sh(t.repo, "git", "add", "-A");
    await sh(t.repo, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "main moved");
    await sh(t.repo, "git", "push", "-q", "origin", "main");

    const result = await rebaseOpenPr(pr("card/b"), { repo: t.repo, worktrees: t.worktrees, comment: false });
    expect(result.status).toBe("rebased");
    if (result.status !== "rebased") return;
    expect(result.before).toBe(before);
    expect(result.after).not.toBe(before);
    // Remote tip is the rebased commit and contains main's file.
    const remoteTip = await sh(t.repo, "git", "rev-parse", "origin/card/b");
    expect(remoteTip).toBe(result.after);
    expect(await sh(t.repo, "git", "merge-base", "origin/card/b", "origin/main")).toBe(await sh(t.repo, "git", "rev-parse", "origin/main"));
  }, 30_000);

  test("a conflicting rebase aborts and reports the files", async () => {
    await sh(t.repo, "git", "checkout", "-qb", "card/c");
    writeFileSync(join(t.repo, "a.txt"), "from card\n");
    await sh(t.repo, "git", "add", "-A");
    await sh(t.repo, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "card edit");
    await sh(t.repo, "git", "push", "-q", "-u", "origin", "card/c");

    await sh(t.repo, "git", "checkout", "-q", "main");
    writeFileSync(join(t.repo, "a.txt"), "from main\n");
    await sh(t.repo, "git", "add", "-A");
    await sh(t.repo, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "main edit");
    await sh(t.repo, "git", "push", "-q", "origin", "main");

    const result = await rebaseOpenPr(pr("card/c"), { repo: t.repo, worktrees: t.worktrees, comment: false });
    expect(result).toEqual({ status: "conflict", files: ["a.txt"] });
    // No rebase left mid-flight on the remote tip.
    expect(await sh(t.repo, "git", "rev-parse", "origin/card/c")).toBe(await sh(t.repo, "git", "rev-parse", "card/c"));
  }, 30_000);
});
