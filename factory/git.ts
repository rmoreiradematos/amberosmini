import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";

/** Git operations the factory runs. Every card gets its own worktree and branch, so the main checkout is never touched. */
export interface Git {
  /**
   * The card's worktree, created on a new branch from the base when needed. With `fresh`, a card that
   * is starting over gets the latest base: its branch is first updated from the remote, a
   * branch with no commits of its own (leftovers of an interrupted run) is recreated from it, and a
   * branch with commits that is behind the base is rebased onto it.
   */
  worktree(branch: string, opts?: { fresh?: boolean }): Promise<string>;
  /** Files changed in the worktree versus the base branch, and which of them are new. */
  changes(dir: string): Promise<{ changed: string[]; added: string[] }>;
  diffStat(dir: string): Promise<string>;
  commitAll(dir: string, message: string): Promise<string>;
  /**
   * Puts every file under `path` back as it was where the branch left the base
   * branch, committed changes included (the next commit carries the revert).
   * Returns the files it reverted.
   */
  revert(dir: string, path: string): Promise<string[]>;
  remove(branch: string): Promise<void>;
  /** Whether the branch exists in the repo. */
  exists(branch: string): Promise<boolean>;
}

async function sh(cwd: string, ...cmd: string[]) {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")} failed (${code}): ${err.trim() || out.trim()}`);
  return out.trim();
}

/**
 * `base` is the ref cards start from and are compared with, e.g. `origin/main`. With `remote`, the
 * factory fetches it before a card starts, so cards build on what was merged on GitHub, not on a
 * stale local branch.
 */
export function localGit(repo: string, opts: { base: string; worktrees: string; remote?: string; log?: (m: string) => void }): Git {
  const pathFor = (branch: string) => join(opts.worktrees, branch.replace(/[^a-z0-9-]+/gi, "-"));
  const hasBranch = (branch: string) => Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo }).exitCode === 0;
  /** Compare with where the card forked from the base, so later merges into the base don't show up as the card's changes. */
  const forkPoint = (dir: string) => sh(dir, "git", "merge-base", "HEAD", opts.base);
  const ownCommits = async (branch: string) => Number(await sh(repo, "git", "rev-list", "--count", `${opts.base}..${branch}`));
  const isBehindBase = async (dir: string) => (await sh(dir, "git", "merge-base", "HEAD", opts.base)) !== (await sh(dir, "git", "rev-parse", opts.base));
  const rebase = async (dir: string) => {
    try {
      await sh(dir, "git", "rebase", opts.base);
    } catch {
      const conflicted = (await sh(dir, "git", "diff", "--name-only", "--diff-filter=U").catch(() => "")).split("\n").filter(Boolean);
      await sh(dir, "git", "rebase", "--abort").catch(() => {});
      throw new Error(`Rebase onto ${opts.base} conflicted:${conflicted.length ? ` ${conflicted.join(", ")}` : ""}`);
    }
  };
  /** Parallel cards all fetch origin/main; serialize so two fetches don't race the ref lock. */
  let fetchChain: Promise<void> = Promise.resolve();
  const fetchBase = () => {
    if (!opts.remote) return Promise.resolve();
    const [remote, ...rest] = opts.base.split("/");
    const run = async () => {
      await sh(repo, "git", "fetch", "--quiet", remote!, rest.join("/")).catch((e: Error) =>
        opts.log?.(`  couldn't fetch ${opts.base}, using the last one fetched: ${e.message.split("\n")[0]}`),
      );
    };
    fetchChain = fetchChain.then(run, run);
    return fetchChain;
  };
  return {
    async worktree(branch, { fresh = false } = {}) {
      const dir = pathFor(branch);
      if (fresh) {
        if (opts.remote) await fetchBase();
        if (hasBranch(branch) && (await ownCommits(branch)) === 0) {
          // No commits of its own: only leftovers of an interrupted run on an old base. Start again from the latest.
          if (existsSync(dir)) await sh(repo, "git", "worktree", "remove", "--force", dir);
          await sh(repo, "git", "worktree", "prune");
          await sh(repo, "git", "branch", "-D", branch);
          opts.log?.(`  ${branch}: recreated from ${opts.base}`);
        }
      }
      if (!existsSync(dir)) {
        await sh(repo, "git", "worktree", "prune");
        await sh(repo, "git", "worktree", "add", ...(hasBranch(branch) ? [dir, branch] : ["-b", branch, dir, opts.base]));
      }
      if (fresh && hasBranch(branch) && (await ownCommits(branch)) > 0 && (await isBehindBase(dir))) {
        await rebase(dir);
        opts.log?.(`  ${branch}: rebased onto ${opts.base}`);
      }
      // Share dependencies with the main checkout instead of installing per card.
      const modules = join(dir, "node_modules");
      if (!existsSync(modules) && existsSync(join(repo, "node_modules"))) symlinkSync(join(repo, "node_modules"), modules, "dir");
      // The challenge data is gitignored, so a fresh worktree lacks it: link each ignored fixture from the main checkout.
      const ignored = (await sh(repo, "git", "ls-files", "--others", "--ignored", "--exclude-standard", "--", "fixtures")).split("\n").filter(Boolean);
      for (const file of ignored) {
        const target = join(dir, file);
        if (existsSync(target)) continue;
        mkdirSync(dirname(target), { recursive: true });
        symlinkSync(join(repo, file), target);
      }
      return dir;
    },
    async changes(dir) {
      await sh(dir, "git", "add", "-A");
      const lines = (await sh(dir, "git", "diff", "--cached", "--name-status", await forkPoint(dir))).split("\n").filter(Boolean);
      const files = lines.map((l) => ({ status: l[0], file: l.split("\t").pop()! }));
      return { changed: files.map((f) => f.file), added: files.filter((f) => f.status === "A").map((f) => f.file) };
    },
    async diffStat(dir) {
      await sh(dir, "git", "add", "-A");
      return sh(dir, "git", "diff", "--cached", "--stat", await forkPoint(dir));
    },
    async commitAll(dir, message) {
      await sh(dir, "git", "add", "-A");
      // Nothing new since the last commit (a retry that only confirmed its WIP): keep that commit.
      if (await sh(dir, "git", "status", "--porcelain")) await sh(dir, "git", "-c", "user.name=Factory", "-c", "user.email=factory@localhost", "commit", "-m", message);
      return sh(dir, "git", "rev-parse", "--short", "HEAD");
    },
    async revert(dir, path) {
      // The fork point, not the base's tip: the base may have moved on since the branch was made.
      const fork = await sh(dir, "git", "merge-base", "HEAD", opts.base);
      await sh(dir, "git", "add", "-A");
      const files = (await sh(dir, "git", "diff", "--cached", "--no-renames", "--name-only", fork, "--", path)).split("\n").filter(Boolean);
      for (const file of files) {
        const before = Bun.spawnSync(["git", "cat-file", "-e", `${fork}:${file}`], { cwd: dir }).exitCode === 0;
        if (before) await sh(dir, "git", "checkout", fork, "--", file);
        else await sh(dir, "git", "rm", "-qf", "--", file);
      }
      return files;
    },
    async exists(branch) {
      const p = Bun.spawn(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo, stdout: "ignore", stderr: "ignore" });
      return (await p.exited) === 0;
    },
    async remove(branch) {
      const dir = pathFor(branch);
      if (existsSync(dir)) await sh(repo, "git", "worktree", "remove", "--force", dir);
    },
  };
}
