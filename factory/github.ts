/**
 * Pull requests on GitHub, through the git remote and the `gh` CLI, so the
 * factory uses the same login as the person running it and holds no token.
 */
export interface PullRequests {
  /** Pushes the branch and opens its pull request, or updates the one already open. Returns its URL. */
  open(req: { dir: string; branch: string; title: string; body: string }): Promise<{ url: string; created: boolean }>;
  /** Adds a comment to the branch's pull request. */
  comment(req: { dir: string; branch: string; body: string }): Promise<void>;
}

async function run(cwd: string, cmd: string[], stdin?: string) {
  const p = Bun.spawn(cmd, { cwd, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { ok: code === 0, out: out.trim(), err: err.trim() };
}

export function githubCli(opts: { base: string; remote?: string; gh?: string }): PullRequests {
  const remote = opts.remote ?? "origin";
  const gh = opts.gh ?? "gh";
  return {
    async open({ dir, branch, title, body }) {
      // The factory owns card branches; a retry may rewrite them, so push with a lease rather than a blind force.
      const push = await run(dir, ["git", "push", "--force-with-lease", "-u", remote, branch]);
      if (!push.ok) throw new Error(`git push failed: ${push.err || push.out}`);

      const existing = await run(dir, [gh, "pr", "view", branch, "--json", "url,state", "--jq", 'select(.state == "OPEN") | .url']);
      if (existing.ok && existing.out) {
        const edit = await run(dir, [gh, "pr", "edit", branch, "--title", title, "--body-file", "-"], body);
        if (!edit.ok) throw new Error(`gh pr edit failed: ${edit.err}`);
        return { url: existing.out, created: false };
      }
      const create = await run(dir, [gh, "pr", "create", "--base", opts.base, "--head", branch, "--title", title, "--body-file", "-"], body);
      if (!create.ok) throw new Error(`gh pr create failed: ${create.err || create.out}`);
      const url = create.out.split("\n").find((l) => l.startsWith("https://")) ?? create.out;
      return { url, created: true };
    },
    async comment({ dir, branch, body }) {
      const r = await run(dir, [gh, "pr", "comment", branch, "--body-file", "-"], body);
      if (!r.ok) throw new Error(`gh pr comment failed: ${r.err}`);
    },
  };
}
