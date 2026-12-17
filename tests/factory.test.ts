import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent, AgentRequest } from "../factory/agent";
import { Cop } from "../factory/cop";
import { localGit } from "../factory/git";
import { branchFor, parseReview, processCard, type Deps } from "../factory/pipeline";
import type { Board, Card } from "../factory/board";

/** An in-memory board. */
function fakeBoard() {
  const where = new Map<string, string>();
  const comments: Record<string, string[]> = {};
  const board: Board = {
    cards: async () => [],
    move: async (id, list) => void where.set(id, list),
    comment: async (id, text) => void (comments[id] ??= []).push(text),
  };
  return { board, where, comments };
}

async function sh(cwd: string, ...cmd: string[]) {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text());
  return (await new Response(p.stdout).text()).trim();
}

/** A real git repo with one commit on main, and a place for worktrees. */
async function repo() {
  const root = mkdtempSync(join(tmpdir(), "factory-"));
  const dir = join(root, "repo");
  await sh(root, "git", "init", "-q", "-b", "main", dir);
  writeFileSync(join(dir, "README.md"), "# test\n");
  await Bun.$`mkdir -p ${dir}/tests && echo 'expect(1).toBe(1)' > ${dir}/tests/old.test.ts`.quiet();
  await sh(dir, "git", "add", "-A");
  await sh(dir, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  return { dir, worktrees: join(root, "worktrees") };
}

const card = (n: number, name = `Add feature ${n}`): Card => ({ id: `c${n}`, shortLink: `s${n}`, name, desc: "Do the thing.", url: `https://notion.so/s${n}` });
const approve = JSON.stringify({ approve: true, findings: [{ severity: "nit", category: "naming", message: "Consider a shorter name." }] });

let r: Awaited<ReturnType<typeof repo>>;
// Generous: these tests make real git repos, and the factory's own check runs them while agents work.
beforeEach(async () => {
  r = await repo();
}, 30_000);

function deps(over: Partial<Deps> & { agent: Agent }) {
  const b = fakeBoard();
  const d: Deps = {
    board: b.board,
    git: localGit(r.dir, { base: "main", worktrees: r.worktrees }),
    cop: new Cop(join(r.dir, ".factory")),
    check: async () => ({ ok: true, output: "" }),
    lists: { todo: "To Do", doing: "Doing", review: "Review", blocked: "Blocked" },
    models: { coder: "opus", reviewer: "sonnet" },
    maxFixRounds: 2,
    ...over,
  };
  return { d, ...b };
}

/** A scripted agent: the coder writes a file; the reviewer answers with the next scripted JSON. */
function scripted(reviews: string[], onCoder?: (req: AgentRequest, n: number) => void): Agent & { calls: AgentRequest[] } {
  const calls: AgentRequest[] = [];
  let coderRuns = 0;
  const agent = (async (req: AgentRequest) => {
    calls.push(req);
    if (req.system.startsWith("You review")) return { ok: true, text: reviews.shift() ?? approve, costUsd: 0.01, turns: 1 };
    coderRuns++;
    writeFileSync(join(req.cwd, `feature-${coderRuns}.ts`), `export const v = ${coderRuns};\n`);
    onCoder?.(req, coderRuns);
    return { ok: true, text: "Added the feature and a test.", costUsd: 0.1, turns: 3 };
  }) as Agent & { calls: AgentRequest[] };
  agent.calls = calls;
  return agent;
}

describe("factory", () => {
  test("a card ends in Review with a commit on its own branch and a report", async () => {
    const agent = scripted([approve]);
    const { d, where, comments } = deps({ agent });
    expect(await processCard(card(1), d)).toBe("review");
    expect(where.get("c1")).toBe("Review");
    const report = comments.c1!.at(-1)!;
    expect(report).toContain("Ready for your review");
    expect(report).toContain("Consider a shorter name.");
    expect(await sh(r.dir, "git", "log", "--format=%s", branchFor(card(1)), "-1")).toBe("Add feature 1");
    expect(await sh(r.dir, "git", "status", "--porcelain")).toBe(""); // the main checkout is untouched
  });

  test("failing checks get fix rounds; a mistake seen on two cards becomes a rule in every prompt", async () => {
    // Every card's first check fails with a type error; the fix round makes it pass.
    const failedOnce = new Set<string>();
    const checkOncePerCard = async (dir: string) => {
      if (failedOnce.has(dir)) return { ok: true, output: "" };
      failedOnce.add(dir);
      return { ok: false, output: "src/x.ts(1,1): error TS2322: Type 'string' is not assignable" };
    };
    const agent = scripted([approve, approve, approve]);
    const { d, comments } = deps({ agent, check: checkOncePerCard });

    expect(await processCard(card(1), d)).toBe("review");
    expect(d.cop.rules()).toEqual([]);
    expect(await processCard(card(2), d)).toBe("review");
    expect(d.cop.rules().map((x) => x.signature)).toEqual(["typecheck"]);
    expect(comments.c2!.some((c) => c.includes("AmberCop"))).toBe(true);

    await processCard(card(3), d);
    const lastCoder = agent.calls.filter((c) => !c.system.startsWith("You review")).at(-1)!;
    expect(lastCoder.system).toContain("Run `bun run typecheck` before you finish");
  });

  test("a blocking review finding is fixed and re-reviewed; an edited existing test is flagged", async () => {
    const block = JSON.stringify({ approve: false, findings: [{ severity: "blocking", category: "rewrote-test", file: "tests/old.test.ts", message: "Weakened an assertion." }] });
    const agent = scripted([block, approve], (req, n) => {
      if (n === 1) writeFileSync(join(req.cwd, "tests/old.test.ts"), "expect(1).toBeTruthy()\n");
    });
    const { d, where, comments } = deps({ agent });
    expect(await processCard(card(1), d)).toBe("review");
    expect(where.get("c1")).toBe("Review");
    expect(comments.c1!.at(-1)).toContain("Existing tests changed");
    expect(comments.c1!.at(-1)).toContain("tests/old.test.ts");
    expect(d.cop.incidents().map((i) => i.signature)).toEqual(["rewrote-test"]);
  });

  test("checks that keep failing block the card and say why", async () => {
    const agent = scripted([]);
    const { d, where, comments } = deps({ agent, check: async () => ({ ok: false, output: "(fail) adds totals" }) });
    expect(await processCard(card(1), d)).toBe("blocked");
    expect(where.get("c1")).toBe("Blocked");
    expect(comments.c1!.at(-1)).toContain("Checks still fail after 2 fix rounds");
    expect(agent.calls.filter((c) => !c.system.startsWith("You review"))).toHaveLength(3);
  });

  test("a coder that changes nothing blocks the card", async () => {
    const agent = (async () => ({ ok: true, text: "Nothing to do.", costUsd: 0, turns: 1 })) as Agent;
    const { d, where } = deps({ agent: async (req) => (req.system.startsWith("You review") ? { ok: true, text: approve, costUsd: 0, turns: 1 } : agent(req)) });
    expect(await processCard(card(1), d)).toBe("blocked");
    expect(where.get("c1")).toBe("Blocked");
  });

  test("a reviewer that doesn't answer JSON counts as blocking", () => {
    expect(parseReview("Looks good to me!")).toMatchObject({ approve: false, findings: [{ severity: "blocking", category: "other" }] });
    expect(parseReview('Sure: {"approve": true, "findings": []}').approve).toBe(true);
  });

  test("worktrees see the gitignored fixtures without committing them", async () => {
    writeFileSync(join(r.dir, ".gitignore"), "fixtures/data.csv\n");
    await Bun.$`mkdir -p ${r.dir}/fixtures && echo 'a,b' > ${r.dir}/fixtures/data.csv`.quiet();
    await sh(r.dir, "git", "add", "-A");
    await sh(r.dir, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "ignore data");
    const git = localGit(r.dir, { base: "main", worktrees: r.worktrees });
    const dir = await git.worktree("card/data");
    expect(readFileSync(join(dir, "fixtures/data.csv"), "utf8")).toBe("a,b\n");
    expect((await git.changes(dir)).changed).toEqual([]);
  });

  test("AmberCop's files live outside the worktrees", () => {
    const cop = new Cop(join(r.dir, ".factory"));
    cop.record("s1", "missing-test", "no test");
    expect(readFileSync(join(r.dir, ".factory/incidents.jsonl"), "utf8")).toContain("missing-test");
  });
});

describe("factory previews", () => {
  test("a card in Review gets a preview link in its report", async () => {
    const { mkdtempSync: tmp } = await import("node:fs");
    const { previewManager } = await import("../factory/preview");
    const running = new Set<number>();
    let pid = 0;
    const preview = previewManager({
      stateFile: join(tmp(join(tmpdir(), "pv-")), "p.json"),
      slots: 2,
      runtime: { createDb: async (n) => n, dropDb: async () => {}, seed: async () => {}, launch: () => (running.add(++pid), pid), waitFor: async () => true, alive: (p) => running.has(p), kill: (p) => void running.delete(p) },
    });
    const { d, comments, where } = deps({ agent: scripted([approve]), preview });
    expect(await processCard(card(1), d)).toBe("review");
    expect(where.get("c1")).toBe("Review");
    expect(comments.c1!.join("\n")).toContain("🔍 **Preview** http://localhost:5183");
    expect(preview.list()[0]!.branch).toBe(branchFor(card(1)));
  });
});

describe("factory pull requests", () => {
  test("an approved card is pushed and gets a pull request linked from the card", async () => {
    const opened: { branch: string; title: string; body: string }[] = [];
    const prs = { open: async (req: { dir: string; branch: string; title: string; body: string }) => (opened.push(req), { url: "https://github.com/acme/repo/pull/7", created: true }), comment: async () => {} };
    const { d, comments } = deps({ agent: scripted([approve]), prs });
    expect(await processCard(card(1), d)).toBe("review");
    expect(opened[0]).toMatchObject({ branch: branchFor(card(1)), title: "Add feature 1" });
    expect(opened[0]!.body).toContain("Notion card: https://notion.so/s1");
    expect(comments.c1!.join("\n")).toContain("🔀 **Pull request** https://github.com/acme/repo/pull/7");
  });

  test("a card that fails review never gets a pull request", async () => {
    let calls = 0;
    const prs = { open: async () => (calls++, { url: "x", created: true }), comment: async () => {} };
    const block = JSON.stringify({ approve: false, findings: [{ severity: "blocking", category: "bug", message: "Broken." }] });
    const { d } = deps({ agent: scripted([block, block]), prs });
    expect(await processCard(card(2), d)).toBe("blocked");
    expect(calls).toBe(0);
  });

  test("a failed push or gh call doesn't block the card; the report says what happened", async () => {
    const prs = { open: async () => { throw new Error("gh pr create failed: not logged in"); }, comment: async () => {} };
    const { d, comments } = deps({ agent: scripted([approve]), prs });
    expect(await processCard(card(3), d)).toBe("review");
    expect(comments.c3!.join("\n")).toContain("not opened: gh pr create failed: not logged in");
  });

  test("githubCli pushes the branch and opens the PR, then updates it on the next run", async () => {
    const { githubCli } = await import("../factory/github");
    const remote = join(r.dir, "..", "remote.git");
    await sh(r.dir, "git", "init", "-q", "--bare", remote);
    await sh(r.dir, "git", "remote", "add", "origin", remote);
    await sh(r.dir, "git", "push", "-q", "origin", "main");
    const git = localGit(r.dir, { base: "main", worktrees: r.worktrees });
    const dir = await git.worktree("card/s9-pr");
    writeFileSync(join(dir, "x.ts"), "export const x = 1;\n");
    await git.commitAll(dir, "x");
    // A fake gh: remembers the PR in a file, like GitHub would.
    const state = join(r.dir, "..", "pr.txt");
    const fakeGh = join(r.dir, "..", "gh");
    writeFileSync(fakeGh, `#!/bin/sh\ncat > /dev/null\nif [ "$2" = view ]; then [ -f ${state} ] && cat ${state}; exit 0; fi\nif [ "$2" = create ]; then echo https://github.com/acme/repo/pull/1 | tee ${state}; fi\nexit 0\n`, { mode: 0o755 });
    const prs = githubCli({ base: "main", gh: fakeGh });
    expect(await prs.open({ dir, branch: "card/s9-pr", title: "t", body: "b" })).toEqual({ url: "https://github.com/acme/repo/pull/1", created: true });
    expect(await sh(r.dir, "git", "--git-dir", remote, "branch", "--list", "card/s9-pr")).toContain("card/s9-pr");
    expect(await prs.open({ dir, branch: "card/s9-pr", title: "t", body: "b" })).toEqual({ url: "https://github.com/acme/repo/pull/1", created: false });
  });
});

describe("cards already in Review", () => {
  test("each gets the security review first, then its pull request, once", async () => {
    const { finishReviewCards } = await import("../factory/pipeline");
    const opened: string[] = [];
    const prComments: string[] = [];
    const prs = { open: async (req: { branch: string; body: string }) => (opened.push(req.body), { url: "https://github.com/acme/repo/pull/3", created: true }), comment: async (r: { body: string }) => void prComments.push(r.body) };
    let reviews = 0;
    const security = async () => (reviews++, { status: "pass" as const, comment: "🛡️ No blocking findings.", costUsd: 0.2 });
    const { d, comments } = deps({ agent: scripted([approve]) });
    await processCard(card(1), d); // reached Review before PRs and security existed
    Object.assign(d, { prs, security });
    const state = new Map();
    const ghost = card(2); // in Review but never built: no branch
    expect(await finishReviewCards([card(1), ghost], d, state)).toBe("ok");
    await finishReviewCards([card(1), ghost], d, state);
    expect(reviews).toBe(1);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toContain("🛡️ No blocking findings.");
    expect(state.get("c1")).toEqual({ security: "pass", pr: "https://github.com/acme/repo/pull/3" });
    expect(comments.c1!.at(-1)).toBe("🔀 Pull request opened: https://github.com/acme/repo/pull/3");
    expect(comments.c2).toBeUndefined();
  });

  test("a card with a PR but no security review gets one, posted on the PR; a blocking result moves it to Blocked", async () => {
    const { finishReviewCards } = await import("../factory/pipeline");
    const prComments: string[] = [];
    const prs = { open: async () => ({ url: "x", created: true }), comment: async (r: { body: string }) => void prComments.push(r.body) };
    const security = async () => ({ status: "blocked" as const, comment: "🛡️ 1 blocking finding: SQL injection in quotes.ts:12", costUsd: 0.2 });
    const { d, where } = deps({ agent: scripted([approve]) });
    await processCard(card(1), d);
    Object.assign(d, { prs, security });
    const state = new Map([["c1", { pr: "https://github.com/acme/repo/pull/1" }]]);
    await finishReviewCards([card(1)], d, state);
    expect(prComments[0]).toContain("SQL injection");
    expect(where.get("c1")).toBe("Blocked");
  });
});

describe("security review (mandatory)", () => {
  const pass = { status: "pass" as const, comment: "🛡️ **Security review** no blocking findings.", costUsd: 0.1 };
  const blocked = { status: "blocked" as const, comment: "🛡️ 1 blocking finding: path traversal in upload.ts:9", costUsd: 0.1 };

  test("a passing review goes into the report and the pull request", async () => {
    const opened: string[] = [];
    const prs = { open: async (r: { body: string }) => (opened.push(r.body), { url: "u", created: true }), comment: async () => {} };
    const { d, comments } = deps({ agent: scripted([approve]), prs, security: async () => pass });
    expect(await processCard(card(1), d)).toBe("review");
    expect(opened[0]).toContain("no blocking findings");
    expect(comments.c1!.join("\n")).toContain("🛡️ **Security review**");
  });

  test("a blocking finding gets one fix round, a new commit, and a second review", async () => {
    const results = [blocked, pass];
    const calls: string[] = [];
    const agent = scripted([approve], (req) => calls.push(req.prompt.slice(0, 40)));
    const { d } = deps({ agent, security: async () => results.shift()! });
    expect(await processCard(card(1), d)).toBe("review");
    expect(calls.some((c) => c.startsWith("The security review blocked"))).toBe(true);
    const log = await sh(r.dir, "git", "log", "--format=%s", branchFor(card(1)));
    expect(log.split("\n")[0]).toBe("Security review fixes");
  });

  test("still blocked, or a review that didn't complete, blocks the card: no pull request", async () => {
    for (const second of [blocked, { status: "failed" as const, comment: "review not completed", costUsd: 0 }]) {
      let prs = 0;
      const results = [blocked, second];
      const { d, where } = deps({ agent: scripted([approve]), security: async () => results.shift()!, prs: { open: async () => (prs++, { url: "u", created: true }), comment: async () => {} } });
      const c = card(Math.floor(Math.random() * 1e6));
      expect(await processCard(c, d)).toBe("blocked");
      expect(where.get(c.id)).toBe("Blocked");
      expect(prs).toBe(0);
    }
  });

  // Downloads the skill from GitHub: opt in with FACTORY_NETWORK_TESTS=1, so offline or busy runs of \`bun run check\` don't flake.
  test.skipIf(!process.env.FACTORY_NETWORK_TESTS)("the real Cloudflare skill: packet, read-only reviewer, gate", async () => {
    const { cloudflareSecurity } = await import("../factory/security");
    const git = localGit(r.dir, { base: "main", worktrees: r.worktrees });
    const dir = await git.worktree("card/sec-real");
    writeFileSync(join(dir, "upload.ts"), "export function read(p: string) { return Bun.file(p).text(); }\n");
    await git.commitAll(dir, "upload");
    const seen: { tools: string[]; prompt: string }[] = [];
    const finding = { title: "Path traversal", severity: "high", confidence: "high", change: "introduced", category: "path-traversal", file: "upload.ts", line: 1, attacker: "a user", path: "p reaches Bun.file", missing_control: "no path check", impact: "reads any file", fix: "resolve and check the root" };
    const answers = [JSON.stringify({ findings: [finding] }), JSON.stringify({ findings: [] })];
    const agent = (async (req: { tools: string[]; prompt: string }) => (seen.push(req), { ok: true, text: answers.shift()!, costUsd: 0.3, turns: 2 })) as never;
    const review = cloudflareSecurity({ home: join(r.dir, "..", "skill-home"), agent, model: "opus" });
    const first = await review({ dir, base: "main" });
    expect(first.status).toBe("blocked");
    expect((first as { comment: string }).comment).toContain("Path traversal");
    expect(seen[0]!.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(seen[0]!.prompt).toContain("upload.ts");
    expect((await review({ dir, base: "main" })).status).toBe("pass");
  }, 120_000);
});

describe("usage limit", () => {
  test("a limit in the middle of the build pauses the card; the next run continues the same session", async () => {
    const { limitResetsAt } = await import("../factory/agent");
    const reqs: { prompt: string; resume?: string; system: string }[] = [];
    let limitOnce = true;
    const base = scripted([approve]);
    const agent = (async (req: Parameters<typeof base>[0]) => {
      reqs.push(req);
      if (limitOnce && !req.system.startsWith("You review")) {
        limitOnce = false;
        return { ok: false, text: "Claude AI usage limit reached|1797480000", costUsd: 0.5, turns: 4, sessionId: "sess-1", limited: { resetsAt: limitResetsAt("Claude AI usage limit reached|1797480000") } };
      }
      return base(req);
    }) as typeof base;
    const progress = new Map<string, unknown>();
    const store = { get: (id: string) => progress.get(id) as never, set: (id: string, p: unknown) => void progress.set(id, structuredClone(p)), clear: (id: string) => void progress.delete(id) };
    const { d, where, comments } = deps({ agent, progress: store });
    expect(await processCard(card(1), d)).toBe("paused");
    expect(where.get("c1")).toBe("Doing");
    expect(comments.c1!.at(-1)).toContain("⏸ Paused");
    expect((progress.get("c1") as { sessionId: string; pausedUntil: number })).toMatchObject({ sessionId: "sess-1", pausedUntil: 1797480000000 });

    expect(await processCard(card(1), d)).toBe("review");
    const resumed = reqs[1]!;
    expect(resumed.resume).toBe("sess-1");
    expect(resumed.prompt).toContain("stopped by the usage limit");
    expect(comments.c1!.some((c) => c.startsWith("▶️ Resuming"))).toBe(true);
    expect(progress.has("c1")).toBe(false);
  });

  test("a limit during the review keeps the finished build and checks", async () => {
    let coderRuns = 0;
    let limitReview = true;
    const base = scripted([approve, approve]);
    const agent = (async (req: Parameters<typeof base>[0]) => {
      if (req.system.startsWith("You review") && limitReview) {
        limitReview = false;
        return { ok: false, text: "You've hit your limit · resets 3am", costUsd: 0, turns: 0, limited: {} };
      }
      if (!req.system.startsWith("You review")) coderRuns++;
      return base(req);
    }) as typeof base;
    const m = new Map<string, unknown>();
    const store = { get: (id: string) => m.get(id) as never, set: (id: string, p: unknown) => void m.set(id, structuredClone(p)), clear: (id: string) => void m.delete(id) };
    let checks = 0;
    const { d } = deps({ agent, progress: store, check: async () => (checks++, { ok: true, output: "" }) });
    expect(await processCard(card(1), d)).toBe("paused");
    expect(await processCard(card(1), d)).toBe("review");
    expect(coderRuns).toBe(1);
    expect(checks).toBe(1);
  });

  test("a limit during the security review pauses instead of blocking", async () => {
    const { d, where } = deps({ agent: scripted([approve]), security: async () => ({ status: "limited" as const, costUsd: 0 }) });
    expect(await processCard(card(1), d)).toBe("paused");
    expect(where.get("c1")).toBe("Doing");
  });

  test("reset times: epoch after a pipe, or a clock time", async () => {
    const { limitResetsAt, isUsageLimit } = await import("../factory/agent");
    expect(limitResetsAt("Claude AI usage limit reached|1797480000")).toBe(1797480000000);
    const now = new Date(2026, 11, 17, 1, 0);
    expect(new Date(limitResetsAt("5-hour limit reached ∙ resets 3am", now)!).getHours()).toBe(3);
    expect(new Date(limitResetsAt("resets 3:30pm", now)!).getMinutes()).toBe(30);
    expect(limitResetsAt("no time here")).toBeUndefined();
    expect(isUsageLimit("You've hit your limit · resets 3am")).toBe(true);
    expect(isUsageLimit("You've hit your 5-hour limit · resets 4:20am (America/Sao_Paulo)")).toBe(true);
    expect(new Date(limitResetsAt("You've hit your 5-hour limit · resets 4:20am (America/Sao_Paulo)", now)!).getMinutes()).toBe(20);
    expect(isUsageLimit("TypeError: x is undefined")).toBe(false);
  });
});

describe("commits in a real worktree", () => {
  test("a repo that gitignores node_modules (the symlinked one included) still commits", async () => {
    writeFileSync(join(r.dir, ".gitignore"), "node_modules\n");
    await sh(r.dir, "git", "add", "-A");
    await sh(r.dir, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "ignore deps");
    await Bun.$`mkdir -p ${r.dir}/node_modules`.quiet();
    const git = localGit(r.dir, { base: "main", worktrees: r.worktrees });
    const dir = await git.worktree("card/deps");
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    expect((await git.changes(dir)).changed).toEqual(["a.ts"]);
    expect(await git.commitAll(dir, "a")).toMatch(/^[0-9a-f]{7,}$/);
  });
});

describe("cards start from the latest base", () => {
  test("a stale branch with no commits of its own is recreated from the remote's latest main; one with commits is kept", async () => {
    const remote = join(r.dir, "..", "origin.git");
    await sh(r.dir, "git", "init", "-q", "--bare", remote);
    await sh(r.dir, "git", "remote", "add", "origin", remote);
    await sh(r.dir, "git", "push", "-q", "origin", "main");
    await sh(r.dir, "git", "fetch", "-q", "origin");
    const git = localGit(r.dir, { base: "origin/main", remote: "origin", worktrees: r.worktrees });

    // Overnight: two cards got worktrees on the old main; one has leftovers only, one committed.
    const stale = await git.worktree("card/a-stale");
    writeFileSync(join(stale, "leftover.ts"), "partial\n");
    const done = await git.worktree("card/b-done");
    writeFileSync(join(done, "b.ts"), "export const b = 1;\n");
    await git.commitAll(done, "b");

    // Meanwhile a PR is merged on GitHub (another clone pushes to the remote).
    const other = join(r.dir, "..", "other");
    await sh(r.dir, "git", "clone", "-q", "-b", "main", remote, other);
    writeFileSync(join(other, "merged.ts"), "export const merged = true;\n");
    await sh(other, "git", "add", "-A");
    await sh(other, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "merged PR");
    await sh(other, "git", "push", "-q", "origin", "main");

    const again = await git.worktree("card/a-stale", { fresh: true });
    expect(existsSync(join(again, "merged.ts"))).toBe(true); // built on what GitHub has now
    expect(existsSync(join(again, "leftover.ts"))).toBe(false);

    const kept = await git.worktree("card/b-done", { fresh: true });
    expect(await sh(kept, "git", "log", "-1", "--format=%s")).toBe("b"); // its commit is not thrown away
    expect(existsSync(join(kept, "merged.ts"))).toBe(true);
    expect(existsSync(join(kept, "b.ts"))).toBe(true);
    expect(await sh(kept, "git", "merge-base", "HEAD", "origin/main")).toBe(await sh(kept, "git", "rev-parse", "origin/main"));
    expect((await git.changes(kept)).changed).toEqual(["b.ts"]); // compared with where it forked, not with the newer main
  });

  test("a branch with commits that is behind origin/main is rebased onto it on a fresh worktree", async () => {
    const remote = join(r.dir, "..", "origin.git");
    await sh(r.dir, "git", "init", "-q", "--bare", remote);
    await sh(r.dir, "git", "remote", "add", "origin", remote);
    await sh(r.dir, "git", "push", "-q", "origin", "main");
    await sh(r.dir, "git", "fetch", "-q", "origin");
    const git = localGit(r.dir, { base: "origin/main", remote: "origin", worktrees: r.worktrees });

    const dir = await git.worktree("card/rebase-me");
    writeFileSync(join(dir, "mine.ts"), "export const mine = 1;\n");
    await git.commitAll(dir, "card work");

    const other = join(r.dir, "..", "other-rebase");
    await sh(r.dir, "git", "clone", "-q", "-b", "main", remote, other);
    writeFileSync(join(other, "merged.ts"), "export const merged = true;\n");
    await sh(other, "git", "add", "-A");
    await sh(other, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "merged PR");
    await sh(other, "git", "push", "-q", "origin", "main");

    const again = await git.worktree("card/rebase-me", { fresh: true });
    expect(existsSync(join(again, "merged.ts"))).toBe(true);
    expect(existsSync(join(again, "mine.ts"))).toBe(true);
    expect(await sh(again, "git", "merge-base", "HEAD", "origin/main")).toBe(await sh(again, "git", "rev-parse", "origin/main"));
  });

  test("a rebase conflict aborts and throws with conflicted file names; the card commit remains", async () => {
    const remote = join(r.dir, "..", "origin-conflict.git");
    await sh(r.dir, "git", "init", "-q", "--bare", remote);
    await sh(r.dir, "git", "remote", "add", "origin", remote);
    writeFileSync(join(r.dir, "shared.ts"), "export const v = 1;\n");
    await sh(r.dir, "git", "add", "-A");
    await sh(r.dir, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "shared");
    await sh(r.dir, "git", "push", "-q", "origin", "main");
    await sh(r.dir, "git", "fetch", "-q", "origin");
    const git = localGit(r.dir, { base: "origin/main", remote: "origin", worktrees: r.worktrees });

    const dir = await git.worktree("card/conflict");
    writeFileSync(join(dir, "shared.ts"), "export const v = 2;\n");
    await git.commitAll(dir, "card edit");

    const other = join(r.dir, "..", "other-conflict");
    await sh(r.dir, "git", "clone", "-q", "-b", "main", remote, other);
    writeFileSync(join(other, "shared.ts"), "export const v = 99;\n");
    await sh(other, "git", "add", "-A");
    await sh(other, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "main edit");
    await sh(other, "git", "push", "-q", "origin", "main");

    await expect(git.worktree("card/conflict", { fresh: true })).rejects.toThrow(/Rebase onto origin\/main conflicted:.*shared\.ts/);
    const wt = join(r.worktrees, "card-conflict");
    expect((await sh(r.dir, "git", "rev-list", "--count", "origin/main..card/conflict"))).toBe("1");
    const status = await sh(wt, "git", "status", "--porcelain");
    expect(status).not.toContain("rebase");
    expect(readFileSync(join(wt, "shared.ts"), "utf8")).toBe("export const v = 2;\n");
  });
});

describe("blocked cards", () => {
  test("a blocked attempt is committed as WIP, and the retry continues from it with the reason", async () => {
    const prompts: string[] = [];
    const block = JSON.stringify({ approve: false, findings: [{ severity: "blocking", category: "bug", message: "Off by one in the loop." }] });
    const m = new Map<string, unknown>();
    const store = { get: (id: string) => m.get(id) as never, set: (id: string, p: unknown) => void m.set(id, structuredClone(p)), clear: (id: string) => void m.delete(id) };
    const { d } = deps({ agent: scripted([block, block, approve], (req) => prompts.push(req.prompt)), progress: store });
    expect(await processCard(card(1), d)).toBe("blocked");
    const log1 = await sh(r.dir, "git", "log", "-1", "--format=%s", branchFor(card(1)));
    expect(log1).toBe("WIP (blocked): Add feature 1");

    expect(await processCard(card(1), d)).toBe("review");
    const retry = prompts.find((p) => p.startsWith("This card was tried before"))!;
    expect(retry).toContain("Off by one in the loop.");
    // The WIP commit is kept (the branch has commits of its own), so the earlier files are still there.
    expect(existsSync(join(r.worktrees, branchFor(card(1)).replace(/[^a-z0-9-]+/gi, "-"), "feature-1.ts"))).toBe(true);
    expect(m.has("c1")).toBe(false);
  });
});

describe("migrations are generated at merge time, not on card branches", () => {
  const commit = (dir: string, msg: string) => sh(dir, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", msg);
  // Two tables far enough apart that two cards can each change one without a git conflict.
  const SCHEMA = [
    `import { pgTable, serial, text } from "drizzle-orm/pg-core";`,
    `export const items = pgTable("items", { id: serial().primaryKey(), name: text() });`,
    "",
    "// Orders",
    "",
    `export const orders = pgTable("orders", { id: serial().primaryKey(), note: text() });`,
    "",
  ].join("\n");
  const addColumn = (dir: string, col: string, after = "name: text()") => {
    const file = join(dir, "schema.ts");
    writeFileSync(file, readFileSync(file, "utf8").replace(after, `${after}, ${col}: text()`));
  };
  const sqlFiles = (dir: string) => readdirSync(join(dir, "drizzle")).filter((f) => f.endsWith(".sql")).sort();

  /** Turns the test repo into a tiny Drizzle project: one schema, its first migration on main, the real drizzle-kit. */
  async function drizzleRepo() {
    const { generateMigration } = await import("../factory/migrations");
    writeFileSync(join(r.dir, ".gitignore"), "node_modules\n");
    symlinkSync(join(import.meta.dir, "..", "node_modules"), join(r.dir, "node_modules"), "dir");
    writeFileSync(join(r.dir, "drizzle.config.ts"), `export default { dialect: "postgresql", schema: "./schema.ts", out: "./drizzle" };\n`);
    writeFileSync(join(r.dir, "schema.ts"), SCHEMA);
    await generateMigration(r.dir, { name: "init" });
    await sh(r.dir, "git", "add", "-A");
    await commit(r.dir, "schema");
    return localGit(r.dir, { base: "main", worktrees: r.worktrees });
  }

  test("when a card is blocked, drizzle/ files the coder left are reverted before the WIP commit", async () => {
    const block = JSON.stringify({ approve: false, findings: [{ severity: "blocking", category: "missing-test", message: "Add a test." }] });
    const agent = scripted([block, block], (req) => {
      mkdirSync(join(req.cwd, "drizzle"), { recursive: true });
      writeFileSync(join(req.cwd, "drizzle/0001_x.sql"), "ALTER TABLE items ADD COLUMN color text;\n");
    });
    const { d, where, comments } = deps({ agent });
    expect(await processCard(card(1), d)).toBe("blocked");
    expect(where.get("c1")).toBe("Blocked");
    const branch = branchFor(card(1));
    const paths = (await sh(r.dir, "git", "diff", "--name-only", `main...${branch}`)).split("\n").filter(Boolean);
    expect(paths.some((p) => p.startsWith("drizzle/"))).toBe(false);
    expect(comments.c1!.join("\n")).toMatch(/Migrations reverted|drizzle\/0001_x\.sql/);
  });

  test("the coder prompt says so, and files the coder wrote under drizzle/ are reverted and reported on the card", async () => {
    mkdirSync(join(r.dir, "drizzle/meta"), { recursive: true });
    writeFileSync(join(r.dir, "drizzle/meta/_journal.json"), `{"entries":[]}\n`);
    await sh(r.dir, "git", "add", "-A");
    await commit(r.dir, "journal");
    const agent = scripted([approve], (req) => {
      writeFileSync(join(req.cwd, "drizzle/0001_mine.sql"), "ALTER TABLE items ADD COLUMN color text;\n");
      writeFileSync(join(req.cwd, "drizzle/meta/_journal.json"), `{"entries":[{"tag":"0001_mine"}]}\n`);
    });
    const { d, comments } = deps({ agent });
    expect(await processCard(card(1), d)).toBe("review");
    const coder = agent.calls.find((c) => !c.system.startsWith("You review"))!;
    expect(coder.system).toContain("Never add or change files under drizzle/");
    const branch = branchFor(card(1));
    expect((await sh(r.dir, "git", "diff", "--name-only", `main...${branch}`)).split("\n")).toEqual(["feature-1.ts"]);
    const said = comments.c1!.join("\n");
    expect(said).toContain("drizzle/0001_mine.sql");
    expect(said).toContain("drizzle/meta/_journal.json");
    expect(said).toContain(`bun run factory:merge ${branch}`);
  });

  test("two cards that both change the schema merge one after the other, each with its own migration", async () => {
    const { mergeCard } = await import("../factory/merge");
    const git = await drizzleRepo();
    // Both branches start from the same main. B even carries the 0001 migration it generated on its own branch.
    const a = await git.worktree("card/a-color");
    addColumn(a, "color");
    await git.commitAll(a, "color");
    const b = await git.worktree("card/b-size");
    addColumn(b, "size", "note: text()");
    const { generateMigration } = await import("../factory/migrations");
    await generateMigration(b, { name: "b_on_its_branch" });
    await git.commitAll(b, "size");

    const checked: string[][] = [];
    const check = async (dir: string) => (checked.push(sqlFiles(dir)), { ok: true, output: "" });
    const first = await mergeCard("card/a-color", { repo: r.dir, base: "main", git, check });
    const second = await mergeCard("card/b-size", { repo: r.dir, base: "main", git, check });

    expect(first.migrations).toEqual(["drizzle/0001_a_color.sql"]);
    expect(second.migrations).toEqual(["drizzle/0002_b_size.sql"]);
    expect(second.dropped).toContain("drizzle/0001_b_on_its_branch.sql");
    expect(sqlFiles(r.dir)).toEqual(["0000_init.sql", "0001_a_color.sql", "0002_b_size.sql"]);
    const journal = JSON.parse(readFileSync(join(r.dir, "drizzle/meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };
    expect(journal.entries.map((e) => e.tag)).toEqual(["0000_init", "0001_a_color", "0002_b_size"]);
    const second_sql = readFileSync(join(r.dir, "drizzle/0002_b_size.sql"), "utf8");
    expect(second_sql).toContain(`"size"`);
    expect(second_sql).not.toContain(`"color"`);
    const schema = readFileSync(join(r.dir, "schema.ts"), "utf8");
    expect(schema).toContain("name: text(), color: text()");
    expect(schema).toContain("note: text(), size: text()");
    // The checks ran on the rebased branch with its migration in place, before main moved.
    expect(checked).toEqual([
      ["0000_init.sql", "0001_a_color.sql"],
      ["0000_init.sql", "0001_a_color.sql", "0002_b_size.sql"],
    ]);
    expect(await sh(r.dir, "git", "log", "-1", "--format=%s", "main")).toBe("Merge card/b-size");
    expect(await sh(r.dir, "git", "status", "--porcelain")).toBe("");
  }, 60_000);

  test("a failing check stops the merge and leaves main as it was", async () => {
    const { mergeCard } = await import("../factory/merge");
    const git = await drizzleRepo();
    const a = await git.worktree("card/a-color");
    addColumn(a, "color");
    await git.commitAll(a, "color");
    const before = await sh(r.dir, "git", "rev-parse", "main");
    const check = async () => ({ ok: false, output: "(fail) totals" });
    await expect(mergeCard("card/a-color", { repo: r.dir, base: "main", git, check })).rejects.toThrow("(fail) totals");
    expect(await sh(r.dir, "git", "rev-parse", "main")).toBe(before);
    expect(sqlFiles(a)).toEqual(["0000_init.sql"]);
  }, 60_000);

  test("if generateMigration throws after the rebase, drizzle/ is cleaned so the next merge is not blocked by porcelain", async () => {
    const { mergeCard } = await import("../factory/merge");
    const migrations = await import("../factory/migrations");
    const git = await drizzleRepo();
    const a = await git.worktree("card/a-color");
    addColumn(a, "color");
    await git.commitAll(a, "color");
    const realGenerate = migrations.generateMigration.bind(migrations);
    const spy = spyOn(migrations, "generateMigration").mockImplementation(async (dir, opts) => {
      // Leave the same dirty drizzle/ state a failed drizzle-kit run can leave, then throw.
      await realGenerate(dir, opts);
      throw new Error("drizzle-kit generate failed (1): boom");
    });
    try {
      await expect(mergeCard("card/a-color", { repo: r.dir, base: "main", git, check: async () => ({ ok: true, output: "" }) })).rejects.toThrow(
        "drizzle-kit generate failed",
      );
      expect(await sh(a, "git", "status", "--porcelain")).toBe("");
    } finally {
      spy.mockRestore();
    }
    // Retry must not abort on porcelain left by the failure.
    const merged = await mergeCard("card/a-color", { repo: r.dir, base: "main", git, check: async () => ({ ok: true, output: "" }) });
    expect(merged.migrations).toEqual(["drizzle/0001_a_color.sql"]);
  }, 60_000);

  test("a branch that added then removed drizzle/ still squashes so rebase does not replay those commits", async () => {
    const { mergeCard } = await import("../factory/merge");
    const { generateMigration } = await import("../factory/migrations");
    const git = await drizzleRepo();
    // Branch: schema change, carry a migration, then delete it — net-zero drizzle/ vs fork, but history touched it.
    const a = await git.worktree("card/a-color");
    addColumn(a, "color");
    await git.commitAll(a, "color");
    await generateMigration(a, { name: "carried" });
    await git.commitAll(a, "carry migration");
    expect(await git.revert(a, "drizzle/")).toContain("drizzle/0001_carried.sql");
    await git.commitAll(a, "drop migration");
    const fork = await sh(a, "git", "merge-base", "HEAD", "main");
    expect(await sh(a, "git", "diff", "--name-only", fork, "--", "drizzle")).toBe("");
    // Main moves on with its own migration; replaying the branch's intermediate drizzle commits would conflict on the journal.
    addColumn(r.dir, "size", "note: text()");
    await generateMigration(r.dir, { name: "on_main" });
    await sh(r.dir, "git", "add", "-A");
    await commit(r.dir, "size on main");

    const result = await mergeCard("card/a-color", { repo: r.dir, base: "main", git, check: async () => ({ ok: true, output: "" }) });
    expect(result.migrations).toEqual(["drizzle/0002_a_color.sql"]);
    expect(result.dropped).toContain("drizzle/0001_carried.sql");
    expect(sqlFiles(r.dir)).toEqual(["0000_init.sql", "0001_on_main.sql", "0002_a_color.sql"]);
    expect(await sh(r.dir, "git", "status", "--porcelain")).toBe("");
  }, 60_000);

  test("checks see the card's pending migration without leaving it in the worktree", async () => {
    const { withPendingMigration } = await import("../factory/migrations");
    const git = await drizzleRepo();
    const a = await git.worktree("card/a-color");
    addColumn(a, "color");
    const seen = await withPendingMigration(a, async () => sqlFiles(a));
    expect(seen).toHaveLength(2);
    expect(sqlFiles(a)).toEqual(["0000_init.sql"]);
    expect(await sh(a, "git", "status", "--porcelain", "--", "drizzle")).toBe("");
  }, 60_000);

  test("the preview applies the card's schema change on top of main's migrated and seeded database", async () => {
    const { pendingMigration } = await import("../factory/migrations");
    const { PGlite } = await import("@electric-sql/pglite");
    const { drizzle } = await import("drizzle-orm/pglite");
    const { migrate } = await import("drizzle-orm/pglite/migrator");
    const git = await drizzleRepo();
    // Main's database, with data in it.
    const pg = new PGlite();
    await migrate(drizzle(pg), { migrationsFolder: join(r.dir, "drizzle") });
    await pg.exec(`INSERT INTO items (name) VALUES ('existing')`);
    // The card changes the schema and, as every card branch, carries no migration.
    const a = await git.worktree("card/a-color");
    addColumn(a, "color");
    await git.commitAll(a, "color");

    const pending = await pendingMigration(a);
    expect(pending.files).toHaveLength(1);
    await migrate(drizzle(pg), { migrationsFolder: pending.folder });
    pending.dispose();
    expect((await pg.query(`SELECT name, color FROM items`)).rows).toEqual([{ name: "existing", color: null }]);
    expect(existsSync(pending.folder)).toBe(false);
    expect(sqlFiles(a)).toEqual(["0000_init.sql"]);
  }, 60_000);

  test("the preview manager applies the pending change after seeding, and the report says which", async () => {
    const { previewManager } = await import("../factory/preview");
    const steps: string[] = [];
    let pid = 0;
    const preview = previewManager({
      stateFile: join(mkdtempSync(join(tmpdir(), "pv-")), "p.json"),
      slots: 1,
      runtime: {
        createDb: async (n) => (steps.push("createDb"), n),
        dropDb: async () => {},
        seed: async () => void steps.push("seed"),
        applyPending: async () => (steps.push("applyPending"), ["0001_pending.sql"]),
        launch: () => (steps.push("launch"), ++pid),
        waitFor: async () => true,
        alive: () => true,
        kill: () => {},
      },
    });
    const { d, comments } = deps({ agent: scripted([approve]), preview });
    expect(await processCard(card(1), d)).toBe("review");
    expect(steps.slice(0, 4)).toEqual(["createDb", "seed", "applyPending", "launch"]);
    expect(comments.c1!.join("\n")).toContain("0001_pending.sql");
  });

  test("a schema change that fails against main's data means no preview, and the card says why", async () => {
    const { previewManager } = await import("../factory/preview");
    const preview = previewManager({
      stateFile: join(mkdtempSync(join(tmpdir(), "pv-")), "p.json"),
      slots: 1,
      runtime: {
        createDb: async (n) => n,
        dropDb: async () => {},
        seed: async () => {},
        applyPending: async () => {
          throw new Error(`column "color" contains null values`);
        },
        launch: () => 1,
        waitFor: async () => true,
        alive: () => true,
        kill: () => {},
      },
    });
    const { d, comments } = deps({ agent: scripted([approve]), preview });
    expect(await processCard(card(1), d)).toBe("review");
    expect(comments.c1!.join("\n")).toContain(`Preview** didn't start: The card's schema change failed on main's data: column "color" contains null values`);
  });
});
