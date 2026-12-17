import { CODER_TOOLS, REVIEWER_TOOLS, type Agent } from "./agent";
import { signatureOfCheck, type Cop } from "./cop";
import type { Git } from "./git";
import type { Board, Card } from "./board";
import type { PullRequests } from "./github";
import type { PreviewManager } from "./preview";

export type Lists = { todo: string; doing: string; review: string; blocked: string };
export type Check = (dir: string) => Promise<{ ok: boolean; output: string }>;
export type Finding = { severity: "blocking" | "nit"; category: string; file?: string; message: string };
export type Deps = { board: Board; agent: Agent; git: Git; cop: Cop; check: Check; lists: Lists; models: { coder: string; reviewer: string }; maxFixRounds: number; log?: (msg: string) => void; preview?: PreviewManager; prs?: PullRequests };

const CODER_SYSTEM = `You are an engineer in a software factory. A card on the team's Notion board is your ticket.
- Read docs/PLAN.md and docs/DECISIONS.md first; follow the module boundaries and conventions you find in the code.
- Write the test first when you add or change behaviour; tests live in tests/.
- Never edit or delete an existing test to make it pass. If one is wrong, stop and say why.
- Change only what the card asks for.
- Run \`bun run check\` before you finish. Don't commit; the factory commits.
- End with a short summary: what you changed, how you tested it, anything left open.`;

const REVIEWER_SYSTEM = `You review a change made by another agent for a card. You can't edit files.
Look at \`git diff\` (staged and unstaged) and the card. Answer with JSON only, no prose:
{"approve": boolean, "findings": [{"severity": "blocking" | "nit", "category": string, "file": string, "message": string}]}
Use category from: rewrote-test, missing-test, boundary-violation, type-safety, scope-creep, missing-migration, destructive-migration, bug, naming, other.
Blocking means it must be fixed before a person reviews it: a bug, a missing test for new behaviour, an existing test weakened, a module boundary crossed.`;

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

/** Tests that existed on the base branch and were changed: the factory reports them even if the reviewer misses it. */
export function changedExistingTests(changed: string[], added: Set<string>) {
  return changed.filter((f) => /^tests\/|\.test\.ts$/.test(f) && !added.has(f));
}

/** One card, start to finish. Returns where the card ended. */
export async function processCard(card: Card, d: Deps): Promise<"review" | "blocked"> {
  const log = d.log ?? (() => {});
  const branch = branchFor(card);
  let cost = 0;
  await d.board.move(card.id, d.lists.doing);
  await d.board.comment(card.id, `🏭 Picked up by the factory. Working on branch \`${branch}\`.`);
  log(`→ ${card.name} (${branch})`);

  try {
    const dir = await d.git.worktree(branch);
    const rules = d.cop.prompt();
    const coder = (prompt: string) => d.agent({ cwd: dir, prompt, system: [CODER_SYSTEM, rules].filter(Boolean).join("\n\n"), tools: CODER_TOOLS, model: d.models.coder, maxTurns: 60 });

    // 1. Build.
    let run = await coder(ticket(card));
    cost += run.costUsd;
    const summary = run.text;
    if (!run.ok) throw new Error(`The coder stopped: ${run.text.slice(0, 500)}`);

    // 2. Checks, with fix rounds fed by the failure output.
    let check = await d.check(dir);
    for (let round = 1; !check.ok && round <= d.maxFixRounds; round++) {
      const rule = d.cop.record(card.shortLink, signatureOfCheck(check.output), check.output.slice(-400));
      if (rule) await d.board.comment(card.id, `🚓 AmberCop: “${rule.signature}” happened on ${rule.seen} cards. New rule for every card: ${rule.rule}`);
      log(`  checks failed, fix round ${round}`);
      run = await coder(`\`bun run check\` fails. Fix the cause, not the test.\n\n${check.output.slice(-6000)}\n\nThe card, again:\n${ticket(card)}`);
      cost += run.costUsd;
      check = await d.check(dir);
    }
    if (!check.ok) throw new Error(`Checks still fail after ${d.maxFixRounds} fix rounds:\n${check.output.slice(-1500)}`);

    // 3. Review by a second agent, then one round to fix what it blocks on.
    const reviewer = () => d.agent({ cwd: dir, prompt: `Review the change for this card.\n\n${ticket(card)}`, system: REVIEWER_SYSTEM, tools: REVIEWER_TOOLS, model: d.models.reviewer, maxTurns: 25 });
    let rv = await reviewer();
    cost += rv.costUsd;
    let review = parseReview(rv.text);
    const blocking = review.findings.filter((f) => f.severity === "blocking");
    for (const f of blocking) {
      const rule = d.cop.record(card.shortLink, f.category, f.message);
      if (rule) await d.board.comment(card.id, `🚓 AmberCop: “${rule.signature}” happened on ${rule.seen} cards. New rule for every card: ${rule.rule}`);
    }
    if (blocking.length) {
      log(`  review blocked (${blocking.length}), fixing`);
      run = await coder(`A reviewer blocked your change. Fix these, then run \`bun run check\`:\n${blocking.map((f) => `- [${f.category}] ${f.file ?? ""} ${f.message}`).join("\n")}`);
      cost += run.costUsd;
      check = await d.check(dir);
      if (!check.ok) throw new Error(`Checks fail after the review fixes:\n${check.output.slice(-1500)}`);
      rv = await reviewer();
      cost += rv.costUsd;
      review = parseReview(rv.text);
      if (!review.approve) throw new Error(`The reviewer still blocks:\n${review.findings.map((f) => `- [${f.category}] ${f.message}`).join("\n")}`);
    }

    // 4. Commit on the card's branch and hand over to a person.
    const { changed, added } = await d.git.changes(dir);
    if (!changed.length) throw new Error("The coder finished without changing any file.");
    const stat = await d.git.diffStat(dir);
    const touchedTests = changedExistingTests(changed, new Set(added));
    const sha = await d.git.commitAll(dir, `${card.name}\n\nCard: ${card.url}`);
    const nits = review.findings.filter((f) => f.severity === "nit");

    // 5. A preview environment running this branch, so the card can be tested by clicking, not just read.
    let previewLine = "";
    if (d.preview) {
      log("  starting preview");
      const pv = await d.preview.start({ id: card.id, name: card.name }, branch, dir);
      if (pv.evicted) await d.board.comment(pv.evicted.cardId, `⏹ Preview stopped to free a slot for “${card.name}”. Move this card out of Review and back to get it again.`);
      previewLine = pv.preview
        ? `🔍 **Preview** ${pv.preview.url} · API :${pv.preview.ports.api} · Inngest ${`http://localhost:${pv.preview.ports.inngest}`} · its own database (${pv.preview.db}). It stops when the card leaves Review.`
        : `⚠️ **Preview** didn't start: ${pv.error}`;
    }
    const body = [
      `✅ Ready for your review · branch \`${branch}\` · commit ${sha}`,
      previewLine,
      `**What the coder says**\n${summary.slice(0, 3000)}`,
      `**Checks** \`bun run check\` passed.`,
      `**Reviewer** approved${nits.length ? ` with ${nits.length} nit${nits.length === 1 ? "" : "s"}:\n${nits.map((f) => `- ${f.message}`).join("\n")}` : "."}`,
      touchedTests.length ? `⚠️ **Existing tests changed** (check these first):\n${touchedTests.map((f) => `- ${f}`).join("\n")}` : "",
      `**Files**\n\`\`\`\n${stat}\n\`\`\``,
      `Review: \`git diff main...${branch}\` · Merge: \`git merge ${branch}\` · Cost: $${cost.toFixed(2)}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    // 6. Everything passed and the reviewer approved: open the pull request for a person to merge.
    let prLine = "";
    if (d.prs) {
      try {
        const pr = await d.prs.open({ dir, branch, title: card.name, body: `${body}\n\n---\nNotion card: ${card.url}\n\n_Opened by the AmberOS software factory._` });
        prLine = `🔀 **Pull request** ${pr.url}`;
        log(`  ${pr.created ? "opened" : "updated"} ${pr.url}`);
      } catch (e) {
        prLine = `⚠️ **Pull request** not opened: ${(e as Error).message.slice(0, 500)}. The commit is on \`${branch}\`; push it by hand.`;
      }
    }
    const report = [body.split("\n\n")[0], prLine, ...body.split("\n\n").slice(1)].filter(Boolean).join("\n\n");
    if (d.board.report) {
      await d.board.report(card.id, report);
      await d.board.comment(card.id, `✅ Ready for your review on \`${branch}\` (${sha}).${previewLine.startsWith("🔍") ? ` Try it: ${previewLine.match(/http:\/\/localhost:\d+/)![0]}` : ""}${prLine.startsWith("🔀") ? ` PR: ${prLine.replace("🔀 **Pull request** ", "")}` : ""} The full report is at the end of this page.`);
    } else await d.board.comment(card.id, report);
    await d.board.move(card.id, d.lists.review);
    log(`  ✓ review (${sha})`);
    return "review";
  } catch (e) {
    const message = (e as Error).message;
    await d.board.comment(card.id, `⛔ Blocked: ${message}\n\nThe work so far is on \`${branch}\`. Edit the card and move it back to To Do to retry.`);
    await d.board.move(card.id, d.lists.blocked);
    log(`  ✗ blocked: ${message.split("\n")[0]}`);
    return "blocked";
  }
}
