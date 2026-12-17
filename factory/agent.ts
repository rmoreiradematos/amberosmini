/**
 * Runs Claude Code headless in a worktree. Permissions are an allowlist
 * (dontAsk mode): anything not listed is refused, never prompted, so an
 * unattended run can edit code and run the checks but can't commit, push,
 * install packages or reach the network.
 */
export type AgentRun = {
  ok: boolean;
  text: string;
  costUsd: number;
  turns: number;
  /** The Claude Code session, so an interrupted run can be resumed with its whole context. */
  sessionId?: string;
  /** Set when the run stopped because the plan's usage limit was reached. */
  limited?: { resetsAt?: number };
};
export type AgentRequest = { cwd: string; prompt: string; system: string; tools: string[]; model: string; maxTurns: number; resume?: string };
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

const LIMIT = /usage limit|limit reached|hit your [\w -]{0,20}limit|out of (extra )?usage|rate.?limit/i;

/**
 * When the usage limit resets, from what Claude Code prints: "…limit reached|1797480000"
 * (epoch seconds) or "…resets 3am" / "resets 3:30pm". Undefined when it doesn't say.
 */
export function limitResetsAt(text: string, now = new Date()): number | undefined {
  const epoch = text.match(/\|(\d{10})\b/);
  if (epoch) return Number(epoch[1]) * 1000;
  const clock = text.match(/resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (!clock) return undefined;
  let h = Number(clock[1]) % 12;
  if (clock[3]!.toLowerCase() === "pm") h += 12;
  const at = new Date(now);
  at.setHours(h, Number(clock[2] ?? 0), 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at.getTime();
}

export function isUsageLimit(text: string) {
  return LIMIT.test(text);
}

export function claudeCode(bin = "claude"): Agent {
  return async ({ cwd, prompt, system, tools, model, maxTurns, resume }) => {
    const args = [bin, "-p", prompt, "--output-format", "json", "--permission-mode", "dontAsk", "--allowedTools", ...tools, "--max-turns", String(maxTurns), "--model", model];
    if (system) args.push("--append-system-prompt", system);
    if (resume) args.push("--resume", resume);
    const p = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    try {
      const r = JSON.parse(out) as { result?: string; is_error?: boolean; total_cost_usd?: number; num_turns?: number; subtype?: string; session_id?: string };
      const text = r.result ?? r.subtype ?? "";
      const failed = code !== 0 || !!r.is_error;
      return {
        ok: !failed,
        text,
        costUsd: r.total_cost_usd ?? 0,
        turns: r.num_turns ?? 0,
        sessionId: r.session_id,
        limited: failed && isUsageLimit(`${text}\n${err}`) ? { resetsAt: limitResetsAt(`${text}\n${err}`) } : undefined,
      };
    } catch {
      const text = `claude exited ${code}: ${(err || out).slice(0, 2000)}`;
      return { ok: false, text, costUsd: 0, turns: 0, limited: isUsageLimit(err || out) ? { resetsAt: limitResetsAt(err || out) } : undefined };
    }
  };
}
