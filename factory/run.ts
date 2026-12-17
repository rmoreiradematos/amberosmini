/**
 * The software factory. Move a card (a page in a Notion database) from
 * Triage to To Do and it comes back in Review as a commit on its own branch:
 * coded by an agent, checked, reviewed by a second agent. AmberCop turns
 * repeated mistakes into rules.
 *
 *   bun run factory          watch the board (polls every FACTORY_POLL_SECONDS)
 *   bun run factory --once   process what is in To Do now, then exit
 *   bun run factory:rules    show what AmberCop has learned
 *   bun run factory:previews list the running previews (--stop-previews stops them all)
 */
import { resolve } from "node:path";
import { z } from "zod";
import { claudeCode } from "./agent";
import { Cop } from "./cop";
import { githubCli } from "./github";
import { localGit } from "./git";
import { processCard, type Check, type Deps } from "./pipeline";
import { notionBoard } from "./notion";
import { localRuntime, previewManager } from "./preview";

const Config = z.object({
  NOTION_TOKEN: z.string().min(1, "Set NOTION_TOKEN in .env (see factory/README.md)"),
  NOTION_DATABASE: z.string().min(1, "Set NOTION_DATABASE in .env: the database link or id"),
  NOTION_STATUS_PROPERTY: z.string().default("Status"),
  FACTORY_LIST_TODO: z.string().default("To Do"),
  FACTORY_LIST_DOING: z.string().default("Doing"),
  FACTORY_LIST_REVIEW: z.string().default("Review"),
  FACTORY_LIST_BLOCKED: z.string().default("Blocked"),
  FACTORY_BASE_BRANCH: z.string().default("main"),
  FACTORY_POLL_SECONDS: z.coerce.number().default(20),
  FACTORY_MAX_FIX_ROUNDS: z.coerce.number().default(2),
  FACTORY_CODER_MODEL: z.string().default("opus"),
  FACTORY_REVIEWER_MODEL: z.string().default("sonnet"),
  CLAUDE_BIN: z.string().default("claude"),
  FACTORY_PREVIEWS: z.stringbool().default(true),
  FACTORY_OPEN_PR: z.stringbool().default(true),
  FACTORY_REMOTE: z.string().default("origin"),
  GH_BIN: z.string().default("gh"),
  FACTORY_PREVIEW_SLOTS: z.coerce.number().int().min(1).max(9).default(3),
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

const check: Check = async (dir) => {
  const p = Bun.spawn(["bun", "run", "check"], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, MODEL_BRAND: "fake", MODEL_SUPPLIER: "fake", MODEL_PARSER: "fake", MODEL_ASSISTANT: "fake", INNGEST_DEV: "true" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { ok: code === 0, output: `${out}\n${err}` };
};

const deps: Deps = {
  board: notionBoard({ token: cfg.NOTION_TOKEN, database: cfg.NOTION_DATABASE, statusProperty: cfg.NOTION_STATUS_PROPERTY }),
  agent: claudeCode(cfg.CLAUDE_BIN),
  git: localGit(repo, { base: cfg.FACTORY_BASE_BRANCH, worktrees: resolve(repo, "..", "amberosmini-worktrees") }),
  cop,
  check,
  lists: { todo: cfg.FACTORY_LIST_TODO, doing: cfg.FACTORY_LIST_DOING, review: cfg.FACTORY_LIST_REVIEW, blocked: cfg.FACTORY_LIST_BLOCKED },
  models: { coder: cfg.FACTORY_CODER_MODEL, reviewer: cfg.FACTORY_REVIEWER_MODEL },
  maxFixRounds: cfg.FACTORY_MAX_FIX_ROUNDS,
  preview: cfg.FACTORY_PREVIEWS ? previews : undefined,
  prs: cfg.FACTORY_OPEN_PR ? githubCli({ base: cfg.FACTORY_BASE_BRANCH, remote: cfg.FACTORY_REMOTE, gh: cfg.GH_BIN }) : undefined,
  log: (m) => console.log(`[${new Date().toLocaleTimeString()}] ${m}`),
};

/** One card at a time, top of the list first: the factory is a queue, not a swarm. */
async function tick() {
  // Previews live only while their card is in Review.
  if (deps.preview && deps.preview.list().length) {
    const inReview = new Set((await deps.board.cards(deps.lists.review)).map((c) => c.id));
    await deps.preview.reconcile(inReview);
  }
  const cards = await deps.board.cards(deps.lists.todo);
  for (const card of cards) await processCard(card, deps);
  return cards.length;
}

console.log(`🏭 Factory watching "${deps.lists.todo}" on Notion. Coder: ${cfg.FACTORY_CODER_MODEL} · reviewer: ${cfg.FACTORY_REVIEWER_MODEL} · previews: ${cfg.FACTORY_PREVIEWS ? `${cfg.FACTORY_PREVIEW_SLOTS} slots` : "off"} · pull requests: ${cfg.FACTORY_OPEN_PR ? cfg.FACTORY_REMOTE : "off"}.`);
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
