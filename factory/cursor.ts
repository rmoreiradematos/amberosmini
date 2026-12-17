import { isUsageLimit, limitResetsAt, type Agent, type AgentRun } from "./agent";

/**
 * Cursor as a factory agent, through its CLI. Since 30 Nov 2026 Cursor is
 * Grok Build and its CLI is `grok`; older installs have `agent` (alias
 * `cursor-agent`). Both are supported; the binary's name picks the flags.
 *
 *   grok  -p <prompt> --output-format json --no-auto-update [--always-approve] [-m model] [-r session]
 *   agent -p <prompt> --output-format json --trust [--force] [--model model] [--resume session]
 *
 * `--trust` because every card runs in a new worktree, and the CLI otherwise stops to ask whether
 * to trust a directory it hasn't seen. Trusting is about running in the folder at all; writing
 * still needs `--force`, which only a role that writes gets.
 *
 * Differences from Claude Code the factory has to live with:
 * - No tool allowlist. A role that may write (the coder) runs with auto-approve, so it can
 *   run any command; the factory's checks, reviewer and security review still gate the result.
 *   A read-only role (reviewer, security) runs without auto-approve, so edits and commands are
 *   not applied.
 * - No separate system prompt: it goes at the top of the prompt.
 * - Its own models: `model` here is a Cursor model name, not the Claude one the pipeline asks for.
 */
export function cursorAgent(opts: { bin?: string; model?: string } = {}): Agent {
  const bin = opts.bin ?? "grok";
  const grok = /(^|\/)grok$/.test(bin);
  return async ({ cwd, prompt, system, tools, maxTurns: _maxTurns, resume }) => {
    const writes = tools.some((t) => t === "Edit" || t === "Write");
    const text = system ? `${system}\n\n---\n\n${prompt}` : prompt;
    const args = grok
      ? [bin, "-p", text, "--output-format", "json", "--no-auto-update", ...(writes ? ["--always-approve"] : []), ...(opts.model ? ["-m", opts.model] : []), ...(resume ? ["-r", resume] : [])]
      : [bin, "-p", text, "--output-format", "json", "--trust", ...(writes ? ["--force"] : []), ...(opts.model ? ["--model", opts.model] : []), ...(resume ? ["--resume", resume] : [])];
    const p = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return parseCursorOutput(out, err, code);
  };
}

/** Reads the CLI's final JSON object (the last JSON line, if it printed more), tolerating field-name differences between versions. */
export function parseCursorOutput(out: string, err: string, code: number): AgentRun {
  const line = out
    .trim()
    .split("\n")
    .reverse()
    .find((l) => l.trim().startsWith("{"));
  let r: Record<string, unknown> = {};
  try {
    r = line ? (JSON.parse(line) as Record<string, unknown>) : {};
  } catch {}
  const pick = (...keys: string[]) => keys.map((k) => r[k]).find((v) => typeof v === "string") as string | undefined;
  const text = pick("result", "text", "message", "content", "output") ?? (line ? "" : out.trim()) ?? "";
  const sessionId = pick("session_id", "sessionId", "chatId", "chat_id");
  const failed = code !== 0 || r.is_error === true || r.subtype === "error";
  const all = `${text}\n${err}`;
  return {
    ok: !failed,
    text: failed && !text ? `cursor exited ${code}: ${(err || out).slice(0, 2000)}` : text,
    costUsd: typeof r.total_cost_usd === "number" ? r.total_cost_usd : 0,
    turns: typeof r.num_turns === "number" ? r.num_turns : 0,
    sessionId,
    limited: failed && isUsageLimit(all) ? { resetsAt: limitResetsAt(all) } : undefined,
  };
}

/**
 * Agents in order of preference: when one hits its usage limit the next takes over, and the
 * first is tried again once its limit resets. Session ids are tagged with the agent that made
 * them, so a resume only goes back to the same agent; another one continues from the worktree.
 * Only when every agent is out does the run report the limit (and the card pauses).
 */
/** When each agent's usage comes back, shared by every role, so the reviewer doesn't retry an agent the coder already found empty. */
const outUntil = new Map<string, number>();
export const resetUsage = () => outUntil.clear();

export function withFallback(agents: { name: string; agent: Agent }[], log?: (m: string) => void): Agent {
  return async (req) => {
    let earliest: number | undefined;
    const [owner, id] = req.resume?.includes(":") ? [req.resume.slice(0, req.resume.indexOf(":")), req.resume.slice(req.resume.indexOf(":") + 1)] : [undefined, req.resume];
    let cost = 0;
    for (const { name, agent } of agents) {
      const until = outUntil.get(name);
      if (until !== undefined && until > Date.now()) {
        earliest = earliest === undefined ? until : Math.min(earliest, until);
        continue;
      }
      const run = await agent({ ...req, resume: owner === undefined || owner === name ? id : undefined });
      cost += run.costUsd;
      if (!run.limited) return { ...run, costUsd: cost, sessionId: run.sessionId ? `${name}:${run.sessionId}` : undefined };
      const resets = run.limited.resetsAt ?? Date.now() + 30 * 60_000;
      outUntil.set(name, resets);
      earliest = earliest === undefined ? resets : Math.min(earliest, resets);
      log?.(`  ${name} is out of usage until ${new Date(resets).toLocaleTimeString()}; ${agents.at(-1)!.name === name ? "no agent left" : "switching to the next agent"}`);
    }
    return { ok: false, text: "Every agent is out of usage.", costUsd: cost, turns: 0, limited: { resetsAt: earliest } };
  };
}
