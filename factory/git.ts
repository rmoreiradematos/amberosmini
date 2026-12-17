import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";

/** Git operations the factory runs. Every card gets its own worktree and branch, so the main checkout is never touched. */
export interface Git {
  /** Creates the worktree on a new branch from the base branch and returns its path. */
  worktree(branch: string): Promise<string>;
  /** Files changed in the worktree versus the base branch, and which of them are new. */
  changes(dir: string): Promise<{ changed: string[]; added: string[] }>;
  diffStat(dir: string): Promise<string>;
  commitAll(dir: string, message: string): Promise<string>;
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

export function localGit(repo: string, opts: { base: string; worktrees: string }): Git {
  const pathFor = (branch: string) => join(opts.worktrees, branch.replace(/[^a-z0-9-]+/gi, "-"));
  return {
    async worktree(branch) {
      const dir = pathFor(branch);
      if (!existsSync(dir)) {
        const known = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo }).exitCode === 0;
        await sh(repo, "git", "worktree", "add", ...(known ? [dir, branch] : ["-b", branch, dir, opts.base]));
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
      const lines = (await sh(dir, "git", "diff", "--cached", "--name-status", opts.base)).split("\n").filter(Boolean);
      const files = lines.map((l) => ({ status: l[0], file: l.split("\t").pop()! }));
      return { changed: files.map((f) => f.file), added: files.filter((f) => f.status === "A").map((f) => f.file) };
    },
    async diffStat(dir) {
      await sh(dir, "git", "add", "-A");
      return sh(dir, "git", "diff", "--cached", "--stat", opts.base);
    },
    async commitAll(dir, message) {
      await sh(dir, "git", "add", "-A");
      await sh(dir, "git", "-c", "user.name=Factory", "-c", "user.email=factory@localhost", "commit", "-m", message);
      return sh(dir, "git", "rev-parse", "--short", "HEAD");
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
