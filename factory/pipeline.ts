import { CODER_TOOLS, REVIEWER_TOOLS, type Agent } from "./agent";
import { signatureOfCheck, type Cop } from "./cop";
import type { Git } from "./git";
import { MIGRATIONS } from "./migrations";
import type { Board, Card } from "./board";
import type { PullRequests } from "./github";
import type { PreviewManager } from "./preview";
import type { SecurityResult, SecurityReview } from "./security";

export type Lists = { todo: string; doing: string; review: string; blocked: string };
export type Check = (dir: string) => Promise<{ ok: boolean; output: string }>;
export type Finding = { severity: "blocking" | "nit"; category: string; file?: string; message: string };
export type Deps = {
  board: Board; agent: Agent; git: Git; cop: Cop; check: Check; lists: Lists; models: { coder: string; reviewer: string }; maxFixRounds: number; log?: (msg: string) => void; preview?: PreviewManager; prs?: PullRequests;
  prOpened?: (cardId: string, url: string, security?: ReviewState["security"]) => void;
  /** Per-role agents; each falls back to `agent`. */
  coderAgent?: Agent;
  reviewerAgent?: Agent;
  /** Mandatory when set: no pull request without a passing security review. */
  security?: SecurityReview;
  /** Where a card stopped, so a run cut short by the usage limit picks up from there. */
  progress?: ProgressStore;
  base?: string;
  /** Optional Playwright smoke against the preview URL (local or Cursor/cloud PREVIEW_URL). */
  e2e?: (url: string, dir: string) => Promise<{ ok: boolean; output: string }>;
};

export type Stage = "build" | "checks" | "review" | "commit" | "security";
export type Progress = { done: Stage[]; sessionId?: string; summary?: string; sha?: string; reviewNits?: string[]; cost?: number; pausedUntil?: number; lastBlock?: string };
export interface ProgressStore {
  get(cardId: string): Progress | undefined;
  set(cardId: string, p: Progress): void;
  clear(cardId: string): void;
}

/** The plan's usage limit stopped an agent: the card waits in Doing and resumes from `progress`. */
export class UsageLimitError extends Error {
  constructor(public resetsAt?: number) {
    super(`Claude's usage limit was reached${resetsAt ? `; it resets at ${new Date(resetsAt).toLocaleString()}` : ""}.`);
  }
}

const memoryProgress = (): ProgressStore => {
  const m = new Map<string, Progress>();
  return { get: (id) => m.get(id), set: (id, p) => void m.set(id, p), clear: (id) => void m.delete(id) };
};

const CODER_SYSTEM = `You are an engineer in a software factory. A card on the team's Notion board is your ticket.
- Read docs/PLAN.md and docs/DECISIONS.md first; follow the module boundaries and conventions you find in the code.
- Write the test first when you add or change behaviour; tests live in tests/.
- Never edit or delete an existing test to make it pass. If one is wrong, stop and say why.
- Change only what the card asks for.
- Don't leave scratch, debug or temporary files behind; delete anything you created only to investigate.
- Never add or change files under drizzle/: migrations are generated when the card is merged (\`bun run factory:merge\`), so two cards never claim the same migration number. Change the Drizzle schema only. If your tests need the new tables, \`bunx drizzle-kit generate\` may run locally, but the factory reverts everything under drizzle/ before it commits.
- Run \`bun run check\` before you finish. Don't commit; the factory commits.
- End with a short summary: what you changed, how you tested it, anything left open.`;

const REVIEWER_SYSTEM = `You review a change made by another agent for a card. You can't edit files.
Look at \`git diff\` (staged and unstaged) and the card. Answer with JSON only, no prose:
{"approve": boolean, "findings": [{"severity": "blocking" | "nit", "category": string, "file": string, "message": string}]}
Use category from: rewrote-test, missing-test, boundary-violation, type-safety, scope-creep, missing-migration, destructive-migration, bug, naming, other.
Blocking means it must be fixed before a person reviews it: a bug, a missing test for new behaviour, an existing test weakened, a module boundary crossed, a stray scratch or debug file.
The factory already ran \`bun run check\` (typecheck and every test) and it passed. Don't block because you couldn't run tests yourself; judge the code. Notes that don't need a change are nits.
Card branches carry no migrations: files under drizzle/ are generated when the card is merged, so a schema change without one is expected, not a missing-migration.`;

const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);

export const branchFor = (card: Card) => `card/${card.shortLink}-${slug(card.name)}`;

function ticket(card: Card) {
  return `CARD: ${card.name}\n${card.url}\n\n${card.desc.trim() || "(no description)"}`;
}

/** The reviewer must answer JSON; anything else counts as one blocking "other" finding. */
export function parseReview(text: string): { approve: boolean; findings: Finding[] } {
  const m = text.match(/\{[\s\S]*\}/);
  try {
    const r = JSON.parse(m?.[0] ?? "") as { approve?: boolean; findings?: Finding[] };
    const findings = Array.isArray(r.findings) ? r.findings.filter((f) => f && typeof f.message === "string") : [];
    return { approve: !!r.approve && !findings.some((f) => f.severity === "blocking"), findings };
  } catch {
    return { approve: false, findings: [{ severity: "blocking", category: "other", message: `Reviewer didn't return JSON: ${text.slice(0, 300)}` }] };
  }
}

const revertedNote = (files: string[]) =>
  `↩️ **Migrations reverted**: card branches don't carry files under drizzle/; the migration is generated when the card is merged. Reverted:\n${files.map((f) => `- ${f}`).join("\n")}`;

/** Tests that existed on the base branch and were changed: the factory reports them even if the reviewer misses it. */
export function changedExistingTests(changed: string[], added: Set<string>) {
  return changed.filter((f) => /^tests\/|\.test\.ts$/.test(f) && !added.has(f));
}

/**
 * One card, start to finish: build, checks, review, commit, security review,
 * preview, pull request. Each finished stage is recorded, so a card stopped by
 * the usage limit resumes where it was instead of starting over.
 */
export async function processCard(card: Card, d: Deps): Promise<"review" | "blocked" | "paused"> {
  const log = d.log ?? (() => {});
  const branch = branchFor(card);
  const store = d.progress ?? memoryProgress();
  const p: Progress = store.get(card.id) ?? { done: [] };
  const resuming = p.done.length > 0 || !!p.sessionId;
  // Why the last attempt was blocked, if it was: the retry starts from that attempt, not from nothing.
  const lastBlock = p.lastBlock;
  p.lastBlock = undefined;
  const save = () => store.set(card.id, p);
  const did = (stage: Stage) => p.done.includes(stage);
  const finish = (stage: Stage) => {
    if (!did(stage)) p.done.push(stage);
    p.sessionId = undefined;
    save();
  };
  p.cost ??= 0;

  await d.board.move(card.id, d.lists.doing);
  await d.board.comment(card.id, resuming ? `▶️ Resuming after the usage limit, from “${["build", "checks", "review", "commit", "security"].find((s) => !did(s as Stage)) ?? "pull request"}”.` : `🏭 Picked up by the factory. Working on branch \`${branch}\`.`);
  log(`${resuming ? "↻" : "→"} ${card.name} (${branch})`);

  let attemptDir: string | undefined;
  /** Nothing under drizzle/ reaches the card's branch; whatever the coder left there is reverted and said on the card. */
  let revertMigrations: (() => Promise<string[]>) | undefined;
  try {
    // A card starting over builds on the latest base; a resumed one keeps its worktree as it was.
    const dir = await d.git.worktree(branch, { fresh: !resuming });
    attemptDir = dir;
    const rules = d.cop.prompt();
    /** Every agent call goes through here: a usage limit saves the session and pauses the card. */
    const call = async (req: Parameters<Deps["agent"]>[0], agent: Agent = d.agent) => {
      const run = await agent(req);
      p.cost! += run.costUsd;
      if (run.limited) {
        p.sessionId = run.sessionId ?? p.sessionId;
        save();
        throw new UsageLimitError(run.limited.resetsAt);
      }
      return run;
    };
    revertMigrations = async () => {
      const files = await d.git.revert(dir, `${MIGRATIONS}/`);
      if (files.length) await d.board.comment(card.id, `${revertedNote(files)}\n\nMerge with \`bun run factory:merge ${branch}\`.`);
      return files;
    };
    const coder = (prompt: string, resume?: string) => call({ cwd: dir, prompt, system: [CODER_SYSTEM, rules].filter(Boolean).join("\n\n"), tools: CODER_TOOLS, model: d.models.coder, maxTurns: 60, resume }, d.coderAgent ?? d.agent);

    // 1. Build. An interrupted build continues its own session, with everything it had read and done.
    if (!did("build")) {
      const run = p.sessionId
        ? await coder(`You were stopped by the usage limit in the middle of this card. Continue from where you were; the worktree has your work so far. Finish the card and run \`bun run check\`.\n\n${ticket(card)}`, p.sessionId)
        : await coder(
            lastBlock
              ? `This card was tried before and blocked. The worktree has that attempt (committed as "WIP (blocked)"). Fix what blocked it rather than starting over, and make sure the whole card is done.\n\nWhy it was blocked:\n${lastBlock.slice(0, 4000)}\n\n${ticket(card)}`
              : ticket(card),
          );
      if (!run.ok) throw new Error(`The coder stopped: ${run.text.slice(0, 500)}`);
      p.summary = run.text;
      finish("build");
    }

    // 2. Checks, with fix rounds fed by the failure output. Running the checks costs nothing, so a resume runs them again.
    if (!did("checks")) {
      let check = await d.check(dir);
      for (let round = 1; !check.ok && round <= d.maxFixRounds; round++) {
        const rule = d.cop.record(card.shortLink, signatureOfCheck(check.output), check.output.slice(-400));
        if (rule) await d.board.comment(card.id, `🚓 AmberCop: “${rule.signature}” happened on ${rule.seen} cards. New rule for every card: ${rule.rule}`);
        log(`  checks failed, fix round ${round}`);
        await coder(`\`bun run check\` fails. Fix the cause, not the test.\n\n${check.output.slice(-6000)}\n\nThe card, again:\n${ticket(card)}`);
        check = await d.check(dir);
      }
      if (!check.ok) throw new Error(`Checks still fail after ${d.maxFixRounds} fix rounds:\n${check.output.slice(-1500)}`);
      finish("checks");
    }

    // 3. Review by a second agent, then one round to fix what it blocks on.
    if (!did("review")) {
      const reviewer = () => call({ cwd: dir, prompt: `Review the change for this card.\n\n${ticket(card)}`, system: REVIEWER_SYSTEM, tools: REVIEWER_TOOLS, model: d.models.reviewer, maxTurns: 25 }, d.reviewerAgent ?? d.agent);
      let review = parseReview((await reviewer()).text);
      const blocking = review.findings.filter((f) => f.severity === "blocking");
      for (const f of blocking) {
        const rule = d.cop.record(card.shortLink, f.category, f.message);
        if (rule) await d.board.comment(card.id, `🚓 AmberCop: “${rule.signature}” happened on ${rule.seen} cards. New rule for every card: ${rule.rule}`);
      }
      if (blocking.length) {
        log(`  review blocked (${blocking.length}), fixing`);
        await coder(`A reviewer blocked your change. Fix these, then run \`bun run check\`:\n${blocking.map((f) => `- [${f.category}] ${f.file ?? ""} ${f.message}`).join("\n")}`);
        const check = await d.check(dir);
        if (!check.ok) throw new Error(`Checks fail after the review fixes:\n${check.output.slice(-1500)}`);
        review = parseReview((await reviewer()).text);
        if (!review.approve) throw new Error(`The reviewer still blocks:\n${review.findings.map((f) => `- [${f.category}] ${f.message}`).join("\n")}`);
      }
      p.reviewNits = review.findings.filter((f) => f.severity === "nit").map((f) => f.message);
      finish("review");
    }

    // 4. Commit on the card's branch, without migrations: they are generated when it is merged.
    const reverted = await revertMigrations();
    const { changed, added } = await d.git.changes(dir);
    if (!did("commit")) {
      if (!changed.length) throw new Error("The coder finished without changing any file.");
      p.sha = await d.git.commitAll(dir, `${card.name}\n\nCard: ${card.url}`);
      finish("commit");
    }
    const stat = await d.git.diffStat(dir);
    const touchedTests = changedExistingTests(changed, new Set(added));

    // 5. The mandatory security review (Cloudflare security-audit, diff mode), with one round to fix what it blocks on.
    let security: SecurityResult | undefined;
    if (d.security && !did("security")) {
      log("  security review");
      security = await d.security({ dir, base: d.base ?? "main" });
      if (security.status === "limited") {
        p.cost! += security.costUsd;
        save();
        throw new UsageLimitError(security.resetsAt);
      }
      if (security.status === "blocked") {
        log("  security review blocked, fixing");
        await coder(`The security review blocked your change. Fix every blocking finding below (the real cause, not the check), then run \`bun run check\`.\n\n${security.comment.slice(0, 8000)}`);
        const check = await d.check(dir);
        if (!check.ok) throw new Error(`Checks fail after the security fixes:\n${check.output.slice(-1500)}`);
        p.cost! += security.costUsd;
        reverted.push(...(await revertMigrations()).filter((f) => !reverted.includes(f)));
        p.sha = await d.git.commitAll(dir, `Security review fixes\n\nCard: ${card.url}`).catch((e: Error) => {
          if (/nothing to commit/.test(e.message)) return p.sha!;
          throw e;
        });
        save();
        security = await d.security({ dir, base: d.base ?? "main" });
        if (security.status === "limited") throw new UsageLimitError(security.resetsAt);
      }
      if (security.status === "blocked" || security.status === "failed")
        throw new Error(`The security review ${security.status === "blocked" ? "still blocks" : "didn't complete, so the change can't go out"}:\n\n${security.comment.slice(0, 3000)}`);
      p.cost! += security.costUsd;
      finish("security");
    }
    const securityLine = security && security.status !== "limited" ? security.comment.trim() : did("security") ? "🛡️ **Security review** passed before the usage-limit pause." : "";

    // 6. A preview environment running this branch, so the card can be tested by clicking, not just read.
    let previewLine = "";
    if (d.preview) {
      log("  starting preview");
      const pv = await d.preview.start({ id: card.id, name: card.name }, branch, dir);
      if (pv.evicted) await d.board.comment(pv.evicted.cardId, `⏹ Preview stopped to free a slot for “${card.name}”. Move this card out of Review and back to get it again.`);
      previewLine = pv.preview
        ? `🔍 **Preview** ${pv.preview.url} · API :${pv.preview.ports.api} · Inngest ${`http://localhost:${pv.preview.ports.inngest}`} · its own database (${pv.preview.db})${pv.preview.migrations?.length ? `, migrated and seeded like main, then the card's schema change applied on that data (${pv.preview.migrations.join(", ")})` : ""}. It stops when the card leaves Review.`
        : `⚠️ **Preview** didn't start: ${pv.error}`;
      // Optional Playwright smoke against the preview. Cursor/cloud agents use the same PREVIEW_URL.
      if (pv.preview && d.e2e) {
        log(`  e2e against ${pv.preview.url}`);
        const e2e = await d.e2e(pv.preview.url, dir);
        previewLine += e2e.ok
          ? `\n🎭 **E2E** smoke passed against \`${pv.preview.url}\`.`
          : `\n⚠️ **E2E** smoke failed against \`${pv.preview.url}\`:\n\`\`\`\n${e2e.output.slice(0, 1500)}\n\`\`\``;
      }
    }
    const nits = p.reviewNits ?? [];
    const body = [
      `✅ Ready for your review · branch \`${branch}\` · commit ${p.sha}`,
      previewLine,
      `**What the coder says**\n${(p.summary ?? "").slice(0, 3000)}`,
      `**Checks** \`bun run check\` passed.`,
      `**Reviewer** approved${nits.length ? ` with ${nits.length} nit${nits.length === 1 ? "" : "s"}:\n${nits.map((n) => `- ${n}`).join("\n")}` : "."}`,
      securityLine,
      touchedTests.length ? `⚠️ **Existing tests changed** (check these first):\n${touchedTests.map((f) => `- ${f}`).join("\n")}` : "",
      reverted.length ? revertedNote(reverted) : "",
      `**Files**\n\`\`\`\n${stat}\n\`\`\``,
      `Review: \`git diff main...${branch}\` · Merge: \`bun run factory:merge ${branch}\` (rebases on main, generates the migration, runs the checks) · Cost: $${p.cost!.toFixed(2)}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    // 7. Everything passed, including security: open the pull request for a person to merge.
    let prLine = "";
    if (d.prs) {
      try {
        const pr = await d.prs.open({ dir, branch, title: card.name, body: `${body}\n\n---\nNotion card: ${card.url}\n\n_Opened by the AmberOS software factory._` });
        prLine = `🔀 **Pull request** ${pr.url}`;
        d.prOpened?.(card.id, pr.url, security && security.status !== "limited" ? security.status : did("security") ? "pass" : undefined);
        log(`  ${pr.created ? "opened" : "updated"} ${pr.url}`);
      } catch (e) {
        prLine = `⚠️ **Pull request** not opened: ${(e as Error).message.slice(0, 500)}. The commit is on \`${branch}\`; push it by hand.`;
      }
    }
    const report = [body.split("\n\n")[0], prLine, ...body.split("\n\n").slice(1)].filter(Boolean).join("\n\n");
    if (d.board.report) {
      await d.board.report(card.id, report);
      await d.board.comment(card.id, `✅ Ready for your review on \`${branch}\` (${p.sha}).${previewLine.startsWith("🔍") ? ` Try it: ${previewLine.match(/http:\/\/localhost:\d+/)![0]}` : ""}${prLine.startsWith("🔀") ? ` PR: ${prLine.replace("🔀 **Pull request** ", "")}` : ""} The full report is at the end of this page.`);
    } else await d.board.comment(card.id, report);
    await d.board.move(card.id, d.lists.review);
    store.clear(card.id);
    log(`  ✓ review (${p.sha})`);
    return "review";
  } catch (e) {
    if (e instanceof UsageLimitError) {
      p.pausedUntil = e.resetsAt;
      save();
      const when = e.resetsAt ? new Date(e.resetsAt).toLocaleString() : "when the limit resets";
      await d.board.comment(card.id, `⏸ Paused: ${e.message} The factory resumes this card from where it stopped ${e.resetsAt ? `at ${when}` : when}. Nothing to do.`);
      log(`  ⏸ paused by the usage limit (resets ${when})`);
      return "paused";
    }
    const message = (e as Error).message;
    // Keep the attempt: commit whatever the agents wrote, so a retry continues from it instead of throwing it away.
    if (attemptDir) {
      try {
        await revertMigrations?.();
        if ((await d.git.changes(attemptDir)).changed.length) await d.git.commitAll(attemptDir, `WIP (blocked): ${card.name}\n\n${message.split("\n")[0]!.slice(0, 200)}\n\nCard: ${card.url}`);
      } catch {}
    }
    store.set(card.id, { done: [], lastBlock: message });
    await d.board.comment(card.id, `⛔ Blocked: ${message}\n\nThe work so far is on \`${branch}\`. Edit the card and move it back to To Do to retry.`);
    await d.board.move(card.id, d.lists.blocked);
    log(`  ✗ blocked: ${message.split("\n")[0]}`);
    return "blocked";
  }
}

/** What the factory already did for a card in Review: its pull request and its security review. */
export type ReviewState = { pr?: string; security?: "pass" | "skipped" | "blocked" | "failed" };

/**
 * Cards in Review that are missing what every pull request must have: the
 * security review, then the pull request itself. This covers cards that
 * reached Review before these steps existed, and pushes that failed.
 * Returns "paused" when the usage limit stops the security review.
 */
export async function finishReviewCards(cards: Card[], d: Deps, state: Map<string, ReviewState>): Promise<"ok" | "paused"> {
  const log = d.log ?? (() => {});
  for (const card of cards) {
    const st = state.get(card.id) ?? {};
    const needsSecurity = !!d.security && !st.security;
    const needsPr = !!d.prs && st.pr === undefined;
    if (!needsSecurity && !needsPr) continue;
    const branch = branchFor(card);
    if (!(await d.git.exists(branch))) continue;
    const dir = await d.git.worktree(branch);

    let securityComment = "";
    if (needsSecurity) {
      log(`  🛡️ security review for “${card.name}”`);
      const r = await d.security!({ dir, base: d.base ?? "main" });
      if (r.status === "limited") {
        await d.board.comment(card.id, "⏸ The security review was stopped by the usage limit. The factory runs it again when the limit resets.");
        return "paused";
      }
      st.security = r.status;
      securityComment = r.comment.trim();
      state.set(card.id, st);
      if (st.pr) await d.prs?.comment({ dir, branch, body: securityComment }).catch(() => {});
      if (r.status === "blocked" || r.status === "failed") {
        await d.board.comment(card.id, `⛔ Blocked by the mandatory security review:\n\n${securityComment.slice(0, 3000)}\n\nFix it (move the card back to To Do) before this can be merged.`);
        await d.board.move(card.id, d.lists.blocked);
        log(`  ✗ security blocked “${card.name}”`);
        continue;
      }
      await d.board.comment(card.id, securityComment.slice(0, 3000));
    }

    if (needsPr) {
      try {
        const stat = await d.git.diffStat(dir);
        const pr = await d.prs!.open({ dir, branch, title: card.name, body: `✅ Approved by the factory · branch \`${branch}\`\n\n${securityComment}\n\nThe full report (what changed, checks, review, preview) is on the Notion card: ${card.url}\n\n**Files**\n\`\`\`\n${stat}\n\`\`\`\n\n_Opened by the AmberOS software factory._` });
        st.pr = pr.url;
        await d.board.comment(card.id, `🔀 Pull request ${pr.created ? "opened" : "found"}: ${pr.url}`);
        log(`  🔀 ${card.name}: ${pr.url}`);
      } catch (e) {
        st.pr = ""; // don't retry every tick; the comment says how to fix it
        await d.board.comment(card.id, `⚠️ Couldn't open the pull request: ${(e as Error).message.slice(0, 500)}`);
      }
      state.set(card.id, st);
    }
  }
  return "ok";
}
