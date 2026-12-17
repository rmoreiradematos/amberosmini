import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
beforeEach(async () => {
  r = await repo();
});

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
    const prs = { open: async (req: { dir: string; branch: string; title: string; body: string }) => (opened.push(req), { url: "https://github.com/acme/repo/pull/7", created: true }) };
    const { d, comments } = deps({ agent: scripted([approve]), prs });
    expect(await processCard(card(1), d)).toBe("review");
    expect(opened[0]).toMatchObject({ branch: branchFor(card(1)), title: "Add feature 1" });
    expect(opened[0]!.body).toContain("Notion card: https://notion.so/s1");
    expect(comments.c1!.join("\n")).toContain("🔀 **Pull request** https://github.com/acme/repo/pull/7");
  });

  test("a card that fails review never gets a pull request", async () => {
    let calls = 0;
    const prs = { open: async () => (calls++, { url: "x", created: true }) };
    const block = JSON.stringify({ approve: false, findings: [{ severity: "blocking", category: "bug", message: "Broken." }] });
    const { d } = deps({ agent: scripted([block, block]), prs });
    expect(await processCard(card(2), d)).toBe("blocked");
    expect(calls).toBe(0);
  });

  test("a failed push or gh call doesn't block the card; the report says what happened", async () => {
    const prs = { open: async () => { throw new Error("gh pr create failed: not logged in"); } };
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
