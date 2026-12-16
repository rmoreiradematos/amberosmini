/**
 * Runs Claude Code headless in a worktree. Permissions are an allowlist
 * (dontAsk mode): anything not listed is refused, never prompted, so an
 * unattended run can edit code and run the checks but can't commit, push,
 * install packages or reach the network.
 */
export type AgentRun = { ok: boolean; text: string; costUsd: number; turns: number };
export type AgentRequest = { cwd: string; prompt: string; system: string; tools: string[]; model: string; maxTurns: number };
export type Agent = (req: AgentRequest) => Promise<AgentRun>;

export const CODER_TOOLS = [
  "Read",
  "Edit",
  "Write",
  "Glob",
  "Grep",
  "Bash(bun run check)",
  "Bash(bun run typecheck)",
  "Bash(bun test *)",
  "Bash(bunx drizzle-kit generate *)",
  "Bash(git status *)",
  "Bash(git diff *)",
  "Bash(ls *)",
];

export const REVIEWER_TOOLS = ["Read", "Glob", "Grep", "Bash(git diff *)", "Bash(git status *)", "Bash(git log *)"];

export function claudeCode(bin = "claude"): Agent {
  return async ({ cwd, prompt, system, tools, model, maxTurns }) => {
    const args = [bin, "-p", prompt, "--output-format", "json", "--permission-mode", "dontAsk", "--allowedTools", ...tools, "--append-system-prompt", system, "--max-turns", String(maxTurns), "--model", model];
    const p = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    try {
      const r = JSON.parse(out) as { result?: string; is_error?: boolean; total_cost_usd?: number; num_turns?: number; subtype?: string };
      return { ok: code === 0 && !r.is_error, text: r.result ?? r.subtype ?? "", costUsd: r.total_cost_usd ?? 0, turns: r.num_turns ?? 0 };
    } catch {
      return { ok: false, text: `claude exited ${code}: ${(err || out).slice(0, 2000)}`, costUsd: 0, turns: 0 };
    }
  };
}
