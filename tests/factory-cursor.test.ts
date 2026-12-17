import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent, AgentRequest, AgentRun } from "../factory/agent";
import { cursorAgent, parseCursorOutput, resetUsage, withFallback } from "../factory/cursor";

beforeEach(() => resetUsage());

const req = (over: Partial<AgentRequest> = {}): AgentRequest => ({ cwd: tmpdir(), prompt: "Do the card.", system: "You are an engineer.", tools: ["Read", "Edit", "Write"], model: "opus", maxTurns: 10, ...over });

/** A fake CLI that records its arguments and prints what the test wants. */
function fakeCli(name: string, stdout: string, exit = 0) {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  const bin = join(dir, name);
  const argsFile = join(dir, "args.txt");
  writeFileSync(bin, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > ${argsFile}\ncat <<'OUT'\n${stdout}\nOUT\nexit ${exit}\n`, { mode: 0o755 });
  return { bin, args: () => readFileSync(argsFile, "utf8").trim().split("\n") };
}

describe("cursor agent", () => {
  test("grok (Grok Build, formerly Cursor): print mode, JSON, auto-approve only for a role that writes, system prompt on top", async () => {
    const cli = fakeCli("grok", JSON.stringify({ result: "Done: added the parser.", session_id: "s-1" }));
    const run = await cursorAgent({ bin: cli.bin, model: "grok-4.7" })(req());
    expect(run).toMatchObject({ ok: true, text: "Done: added the parser.", sessionId: "s-1" });
    const args = cli.args();
    expect(args.slice(0, 1)).toEqual(["-p"]);
    // The prompt spans several lines in the recorded args: check the joined text.
    const text = args.join("\n");
    expect(args[1]).toStartWith("You are an engineer.");
    expect(text.indexOf("Do the card.")).toBeGreaterThan(text.indexOf("You are an engineer."));
    expect(args).toContain("--always-approve");
    expect(args).toContain("--no-auto-update");
    expect(args.slice(args.indexOf("-m"), args.indexOf("-m") + 2)).toEqual(["-m", "grok-4.7"]);

    await cursorAgent({ bin: cli.bin })(req({ tools: ["Read", "Glob", "Grep"], resume: "s-1" }));
    expect(cli.args()).not.toContain("--always-approve"); // a reviewer can't apply edits
    expect(cli.args().slice(-2)).toEqual(["-r", "s-1"]);
  });

  test("the older `agent` CLI gets its own flags", async () => {
    const cli = fakeCli("agent", JSON.stringify({ type: "result", result: "ok", session_id: "x" }));
    await cursorAgent({ bin: cli.bin, model: "auto" })(req({ resume: "x" }));
    const args = cli.args();
    expect(args).toContain("--force");
    expect(args).toContain("--trust"); // each card is a new worktree: no trust prompt in a headless run
    expect(args).not.toContain("--always-approve");
    expect(args.slice(-4)).toEqual(["--model", "auto", "--resume", "x"]);
  });

  test("a read-only role on the `agent` CLI trusts the worktree but can't write", async () => {
    const cli = fakeCli("agent", JSON.stringify({ result: "ok" }));
    await cursorAgent({ bin: cli.bin })(req({ tools: ["Read", "Glob", "Grep"] }));
    expect(cli.args()).toContain("--trust");
    expect(cli.args()).not.toContain("--force");
  });

  test("output: the last JSON line wins; errors and usage limits are recognised", () => {
    expect(parseCursorOutput('{"type":"progress"}\n{"result":"final","chatId":"c"}', "", 0)).toMatchObject({ ok: true, text: "final", sessionId: "c" });
    expect(parseCursorOutput('{"is_error":true,"result":"boom"}', "", 1)).toMatchObject({ ok: false, text: "boom" });
    const limited = parseCursorOutput("", "You've hit your usage limit · resets 3am", 1);
    expect(limited.ok).toBe(false);
    expect(limited.limited).toBeDefined();
    expect(parseCursorOutput("", "Error: not logged in", 1).limited).toBeUndefined();
  });
});

describe("fallback between agents", () => {
  const ok = (text: string, sessionId?: string): AgentRun => ({ ok: true, text, costUsd: 0.1, turns: 1, sessionId });
  const out: AgentRun = { ok: false, text: "limit", costUsd: 0, turns: 0, limited: { resetsAt: Date.now() + 3_600_000 } };

  test("when Claude is out, Cursor takes over; Claude isn't asked again until it resets", async () => {
    let claudeCalls = 0;
    const claude: Agent = async () => (claudeCalls++, out);
    const cursor: Agent = async () => ok("cursor did it", "c-1");
    const agent = withFallback([{ name: "claude", agent: claude }, { name: "cursor", agent: cursor }]);
    expect(await agent(req())).toMatchObject({ ok: true, text: "cursor did it", sessionId: "cursor:c-1" });
    await agent(req());
    expect(claudeCalls).toBe(1);
  });

  test("a resume goes back to the agent that made the session; another agent starts fresh in the worktree", async () => {
    const seen: (string | undefined)[] = [];
    const claude: Agent = async () => out;
    const cursor: Agent = async (r) => (seen.push(r.resume), ok("x", "c-2"));
    const agent = withFallback([{ name: "claude", agent: claude }, { name: "cursor", agent: cursor }]);
    await agent(req({ resume: "claude:sess-9" }));
    await agent(req({ resume: "cursor:c-2" }));
    expect(seen).toEqual([undefined, "c-2"]);
  });

  test("every agent out: the run reports the limit with the earliest reset, so the card pauses", async () => {
    const soon = Date.now() + 600_000;
    const agent = withFallback([
      { name: "claude", agent: async () => out },
      { name: "cursor", agent: async () => ({ ...out, limited: { resetsAt: soon } }) },
    ]);
    const run = await agent(req());
    expect(run.ok).toBe(false);
    expect(run.limited?.resetsAt).toBe(soon);
  });
});

test("the real `agent` output (Cursor CLI 2026.12.15) parses", () => {
  const line = '{"type":"result","subtype":"success","is_error":false,"duration_ms":4064,"duration_api_ms":4064,"result":"ok","session_id":"a2c32c2b-242c-4a0d-8853-2ee12d9a1d61","request_id":"014d5211-a99b-49db-ac2c-888bd950e67d","usage":{"inputTokens":12245,"outputTokens":92,"cacheReadTokens":5120,"cacheWriteTokens":0,"reasoningTokens":91}}';
  expect(parseCursorOutput(`${line}\n`, "", 0)).toMatchObject({ ok: true, text: "ok", sessionId: "a2c32c2b-242c-4a0d-8853-2ee12d9a1d61" });
});
