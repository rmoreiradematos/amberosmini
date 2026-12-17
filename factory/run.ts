/**
 * The software factory. Move a card (a page in a Notion database) from
 * Triage to To Do and it comes back in Review as a commit on its own branch:
 * coded by an agent, checked, reviewed by a second agent, passed through the
 * mandatory security review, and opened as a pull request. AmberCop turns
 * repeated mistakes into rules. When the plan's usage limit stops an agent,
 * the factory waits for the reset and resumes that card where it stopped.
 *
 *   bun run factory          watch the board (polls every FACTORY_POLL_SECONDS)
 *   bun run factory --once   process what is in To Do now, then exit
 *   bun run factory:rules    show what AmberCop has learned
 *   bun run factory:previews list the running previews (--stop-previews stops them all)
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { claudeCode, type Agent } from "./agent";
import { bunCheck } from "./check";
import { cursorAgent, withFallback } from "./cursor";
import { Cop } from "./cop";
import { githubCli } from "./github";
import { parseBacklog } from "./backlog";
import { localGit } from "./git";
import type { Card } from "./board";
import { finishReviewCards, processCard, type Check, type Deps, type Progress, type ProgressStore, type ReviewState } from "./pipeline";
import { notionBoard } from "./notion";
import { runPreviewE2e } from "./e2e";
import { localRuntime, previewManager } from "./preview";
import { cloudflareSecurity } from "./security";

const Config = z.object({
  NOTION_TOKEN: z.string().min(1, "Set NOTION_TOKEN in .env (see factory/README.md)"),
  NOTION_DATABASE: z.string().min(1, "Set NOTION_DATABASE in .env: the database link or id"),
  NOTION_STATUS_PROPERTY: z.string().default("Status"),
  FACTORY_LIST_TODO: z.string().default("To Do"),
  FACTORY_LIST_TRIAGE: z.string().default("Triage"),
  FACTORY_LIST_DOING: z.string().default("Doing"),
  FACTORY_LIST_REVIEW: z.string().default("Review"),
  FACTORY_LIST_BLOCKED: z.string().default("Blocked"),
  FACTORY_BASE_BRANCH: z.string().default("main"),
  FACTORY_POLL_SECONDS: z.coerce.number().default(20),
  FACTORY_MAX_FIX_ROUNDS: z.coerce.number().default(2),
  FACTORY_CODER_MODEL: z.string().default("opus"),
  FACTORY_REVIEWER_MODEL: z.string().default("sonnet"),
  CLAUDE_BIN: z.string().default("claude"),
  /**
   * Which agent does each job: "claude", "cursor", or a fallback list like "claude,cursor"
   * (the next one takes over when the first is out of usage). Cursor's CLI is `grok` since it
   * became Grok Build; older installs have `agent`.
   */
  FACTORY_CODER_AGENT: z.string().default("claude,cursor"),
  FACTORY_REVIEWER_AGENT: z.string().default("claude"),
  FACTORY_SECURITY_AGENT: z.string().default("claude"),
  CURSOR_BIN: z.string().optional(),
  /** A Cursor model name; empty uses the CLI's default. */
  CURSOR_MODEL: z.string().optional(),
  FACTORY_PREVIEWS: z.stringbool().default(true),
  FACTORY_OPEN_PR: z.stringbool().default(true),
  FACTORY_REMOTE: z.string().default("origin"),
  GH_BIN: z.string().default("gh"),
  /** The security review is mandatory; turning it off is for debugging the factory only. */
  FACTORY_SECURITY: z.stringbool().default(true),
  FACTORY_SECURITY_MODEL: z.string().default("opus"),
  FACTORY_SECURITY_FAIL_ON: z.enum(["critical", "high", "medium", "low", "never"]).default("high"),
  /** How often to check again when the usage limit didn't say when it resets. */
  FACTORY_LIMIT_RETRY_MINUTES: z.coerce.number().default(30),
  FACTORY_PREVIEW_SLOTS: z.coerce.number().int().min(1).max(9).default(3),
  /** How many To Do cards to process at once (each in its own worktree). Default 3. */
  FACTORY_PARALLEL: z.coerce.number().int().min(1).max(9).default(3),
  /** After a preview starts, run Playwright smoke against it (PREVIEW_URL). */
  FACTORY_E2E: z.stringbool().default(true),
  DATABASE_URL: z.string().default("postgres://postgres:postgres@localhost:5432/amberosmini"),
});

const repo = resolve(import.meta.dir, "..");
const cop = new Cop(resolve(repo, ".factory"));

if (process.argv.includes("--rules")) {
  const rules = cop.rules();
  console.log(rules.length ? rules.map((r) => `• [${r.signature}] seen on ${r.seen} cards: ${r.rule}`).join("\n") : "AmberCop hasn't learned any rule yet.");
  console.log(`${cop.incidents().length} incidents recorded in .factory/incidents.jsonl`);
  process.exit(0);
}

const previews = previewManager({
  stateFile: resolve(repo, ".factory", "previews.json"),
  slots: Number(process.env.FACTORY_PREVIEW_SLOTS ?? 3),
  runtime: localRuntime({ databaseUrl: process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/amberosmini", logDir: resolve(repo, ".factory", "previews") }),
  log: (m) => console.log(`[${new Date().toLocaleTimeString()}] ${m}`),
});

if (process.argv.includes("--previews") || process.argv.includes("--stop-previews")) {
  const list = previews.list();
  if (process.argv.includes("--stop-previews")) for (const p of list) await previews.stop(p);
  else console.log(list.length ? list.map((p) => `• ${p.url}  ${p.cardName}  (${p.branch}, since ${p.startedAt.slice(0, 16).replace("T", " ")})`).join("\n") : "No previews running.");
  process.exit(0);
}

const cfg = Config.parse(process.env);

/** What cards start from and are compared with: the remote's base branch when pull requests are on, else the local one. */
const hasRemote = Bun.spawnSync(["git", "remote", "get-url", cfg.FACTORY_REMOTE], { cwd: repo }).exitCode === 0;
const baseRef = cfg.FACTORY_OPEN_PR && hasRemote ? `${cfg.FACTORY_REMOTE}/${cfg.FACTORY_BASE_BRANCH}` : cfg.FACTORY_BASE_BRANCH;

// The agents. Cursor's CLI: CURSOR_BIN, else `grok` (Grok Build), else the older `agent`.
const cursorBin = cfg.CURSOR_BIN || (Bun.which("grok") ? "grok" : Bun.which("agent") ? "agent" : "grok");
const agentsLog = (m: string) => console.log(`[${new Date().toLocaleTimeString()}] ${m}`);
const named: Record<string, Agent> = { claude: claudeCode(cfg.CLAUDE_BIN), cursor: cursorAgent({ bin: cursorBin, model: cfg.CURSOR_MODEL || undefined }) };
function agentFor(spec: string): Agent {
  const names = spec.split(",").map((s) => s.trim()).filter(Boolean);
  for (const n of names) if (!named[n]) throw new Error(`Unknown agent "${n}" in "${spec}": use claude, cursor or a list like claude,cursor`);
  return names.length === 1 ? named[names[0]!]! : withFallback(names.map((name) => ({ name, agent: named[name]! })), agentsLog);
}

const coderAgent = agentFor(cfg.FACTORY_CODER_AGENT);

const check: Check = bunCheck;

// Small JSON files in .factory/: what each card in Review already has, and where a paused card stopped.
function jsonFile<T>(name: string, fallback: T) {
  const file = resolve(repo, ".factory", name);
  return {
    read: (): T => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : fallback),
    write: (v: T) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(v, null, 2));
    },
  };
}
const reviewFile = jsonFile<Record<string, ReviewState | string>>("review-state.json", {});
// Older runs kept only the pull request URL per card, in prs.json.
const legacyPrs = jsonFile<Record<string, string>>("prs.json", {}).read();
const reviewState = new Map<string, ReviewState>(
  Object.entries({ ...legacyPrs, ...reviewFile.read() }).map(([id, v]) => [id, typeof v === "string" ? { pr: v } : v]),
);
const saveReviewState = () => reviewFile.write(Object.fromEntries(reviewState));

const progressFile = jsonFile<Record<string, Progress>>("progress.json", {});
const progress: ProgressStore = {
  get: (id) => progressFile.read()[id],
  set: (id, p) => progressFile.write({ ...progressFile.read(), [id]: p }),
  clear: (id) => {
    const all = progressFile.read();
    delete all[id];
    progressFile.write(all);
  },
};
const pausedFile = jsonFile<{ cardId?: string; resetsAt?: number }>("paused.json", {});

/** One factory process at a time so two runs don't pick up cards in parallel. */
function acquireFactoryLock() {
  const lockFile = resolve(repo, ".factory", "factory.lock");
  mkdirSync(dirname(lockFile), { recursive: true });
  if (existsSync(lockFile)) {
    try {
      const { pid, startedAt } = JSON.parse(readFileSync(lockFile, "utf8")) as { pid: number; startedAt: string };
      process.kill(pid, 0);
      console.error(`Another factory is already running (pid ${pid}, started ${startedAt}). Stop it first or remove a stale ${lockFile}.`);
      process.exit(1);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
    }
  }
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  const release = () => {
    try {
      unlinkSync(lockFile);
    } catch {}
  };
  process.on("exit", release);
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => (release(), process.exit(sig === "SIGINT" ? 130 : 143)));
}
acquireFactoryLock();

const deps: Deps = {
  board: notionBoard({ token: cfg.NOTION_TOKEN, database: cfg.NOTION_DATABASE, statusProperty: cfg.NOTION_STATUS_PROPERTY }),
  agent: coderAgent,
  coderAgent,
  reviewerAgent: agentFor(cfg.FACTORY_REVIEWER_AGENT),
  // Cards start from the base branch as it is on GitHub (fetched before each card), not from the local checkout.
  git: localGit(repo, { base: baseRef, remote: cfg.FACTORY_OPEN_PR ? cfg.FACTORY_REMOTE : undefined, worktrees: resolve(repo, "..", "amberosmini-worktrees"), log: (m) => console.log(`[${new Date().toLocaleTimeString()}] ${m}`) }),
  cop,
  check,
  lists: { todo: cfg.FACTORY_LIST_TODO, doing: cfg.FACTORY_LIST_DOING, review: cfg.FACTORY_LIST_REVIEW, blocked: cfg.FACTORY_LIST_BLOCKED },
  models: { coder: cfg.FACTORY_CODER_MODEL, reviewer: cfg.FACTORY_REVIEWER_MODEL },
  maxFixRounds: cfg.FACTORY_MAX_FIX_ROUNDS,
  preview: cfg.FACTORY_PREVIEWS ? previews : undefined,
  e2e: cfg.FACTORY_E2E ? (url, dir) => runPreviewE2e({ url, cwd: repo, timeoutMs: 120_000 }) : undefined,
  prOpened: (cardId, url, security) => (reviewState.set(cardId, { pr: url, security }), saveReviewState()),
  security: cfg.FACTORY_SECURITY ? cloudflareSecurity({ home: resolve(repo, ".factory"), agent: agentFor(cfg.FACTORY_SECURITY_AGENT), model: cfg.FACTORY_SECURITY_MODEL, failOn: cfg.FACTORY_SECURITY_FAIL_ON }) : undefined,
  progress,
  base: baseRef,
  prs: cfg.FACTORY_OPEN_PR ? githubCli({ base: cfg.FACTORY_BASE_BRANCH, remote: cfg.FACTORY_REMOTE, gh: cfg.GH_BIN }) : undefined,
  log: (m) => console.log(`[${new Date().toLocaleTimeString()}] ${m}`),
};

/** When To Do is empty, promote the first Triage card that matches the next BACKLOG section (in file order). */
async function promoteNextFromTriage(): Promise<Card | undefined> {
  const backlog = parseBacklog(readFileSync(resolve(repo, "docs/BACKLOG.md"), "utf8"));
  const triage = await deps.board.cards(cfg.FACTORY_LIST_TRIAGE);
  const byTitle = new Map(triage.map((c) => [c.name, c]));
  for (const item of backlog) {
    const card = byTitle.get(item.title);
    if (card) {
      await deps.board.move(card.id, deps.lists.todo);
      await deps.board.comment(card.id, "📋 Promoted from Triage by backlog order (`docs/BACKLOG.md`).");
      deps.log?.(`Promoted “${card.name}” from ${cfg.FACTORY_LIST_TRIAGE} to ${deps.lists.todo}.`);
      return card;
    }
  }
  return undefined;
}

/** Waits for the usage limit to reset: until the time Claude gave, or FACTORY_LIMIT_RETRY_MINUTES. */
async function waitForReset(resetsAt?: number) {
  const until = resetsAt ? resetsAt + 60_000 : Date.now() + cfg.FACTORY_LIMIT_RETRY_MINUTES * 60_000;
  console.log(`[${new Date().toLocaleTimeString()}] ⏸ usage limit: waiting until ${new Date(until).toLocaleTimeString()}, then resuming where the factory stopped.`);
  while (Date.now() < until) await Bun.sleep(Math.min(60_000, until - Date.now()));
}

/** Up to FACTORY_PARALLEL cards at once: resume Doing first, then To Do, then promote from Triage. */
async function tick(): Promise<number> {
  // A card the usage limit paused comes first, from the stage where it stopped.
  const paused = pausedFile.read();
  if (paused.cardId) {
    if (paused.resetsAt === undefined || paused.resetsAt > Date.now()) await waitForReset(paused.resetsAt);
    const card = (await deps.board.cards(deps.lists.doing)).find((c) => c.id === paused.cardId);
    pausedFile.write({});
    if (card && (await processCard(card, deps)) === "paused") {
      pausedFile.write({ cardId: card.id, resetsAt: progress.get(card.id)?.pausedUntil });
      return 0;
    }
  }

  const review = await deps.board.cards(deps.lists.review);
  // Previews live only while their card is in Review.
  if (deps.preview && deps.preview.list().length) await deps.preview.reconcile(new Set(review.map((c) => c.id)));
  // Every card in Review must have passed the security review and have a pull request.
  const finished = await finishReviewCards(review, deps, reviewState);
  saveReviewState();
  if (finished === "paused") {
    await waitForReset(undefined);
    return 0;
  }

  // Doing first: a killed factory leaves cards mid-flight; resume them instead of stranding the board.
  const doing = await deps.board.cards(deps.lists.doing);
  const todo = await deps.board.cards(deps.lists.todo);
  const cards = [...doing, ...todo].slice(0, cfg.FACTORY_PARALLEL);
  if (!cards.length) {
    const promoted = await promoteNextFromTriage();
    if (!promoted) return 0;
    if ((await processCard(promoted, deps)) === "paused") {
      pausedFile.write({ cardId: promoted.id, resetsAt: progress.get(promoted.id)?.pausedUntil });
      return 0;
    }
    return 1;
  }
  const results = await Promise.all(cards.map((card) => processCard(card, deps)));
  const pausedIdx = results.findIndex((r) => r === "paused");
  if (pausedIdx >= 0) {
    pausedFile.write({ cardId: cards[pausedIdx]!.id, resetsAt: progress.get(cards[pausedIdx]!.id)?.pausedUntil });
    return 0;
  }
  return cards.length;
}

console.log(
  `🏭 Factory watching "${deps.lists.todo}" on Notion · parallel: ${cfg.FACTORY_PARALLEL}. Coder: ${cfg.FACTORY_CODER_AGENT} · reviewer: ${cfg.FACTORY_REVIEWER_AGENT} · security agent: ${cfg.FACTORY_SECURITY_AGENT}${/cursor/.test(cfg.FACTORY_CODER_AGENT + cfg.FACTORY_REVIEWER_AGENT + cfg.FACTORY_SECURITY_AGENT) ? ` (cursor = ${cursorBin})` : ""} · security: ${cfg.FACTORY_SECURITY ? `Cloudflare security-audit (${cfg.FACTORY_SECURITY_MODEL}, blocks on ${cfg.FACTORY_SECURITY_FAIL_ON})` : "OFF"} · previews: ${cfg.FACTORY_PREVIEWS ? `${cfg.FACTORY_PREVIEW_SLOTS} slots` : "off"} · pull requests: ${cfg.FACTORY_OPEN_PR ? cfg.FACTORY_REMOTE : "off"}.`,
);
if (process.argv.includes("--once")) {
  console.log(`Processed ${await tick()} card(s).`);
} else {
  for (;;) {
    try {
      await tick();
    } catch (e) {
      console.error(`Board unreachable: ${(e as Error).message}`);
    }
    await Bun.sleep(cfg.FACTORY_POLL_SECONDS * 1000);
  }
}
