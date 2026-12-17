# The software factory

Move a card from **Triage** to **To Do**. A few minutes later it lands in **Review** as a commit on its own branch: written by an agent, checked by the test suite, reviewed by a second agent. You review the diff and merge. If something goes wrong it lands in **Blocked** with the reason.

The board is a **Notion database**. Each card is a page: its body is the spec, the factory comments on progress, and its final report is appended to the page, so every feature documents how it was built.

Inspired by how Amber builds (AmberFactory: ticket in, reviewed change out; AmberCop: learn from repeated mistakes), scaled down to one laptop.

## What happens to a card

```
To Do ─▶ Doing ─▶ worktree + branch card/<id>-<title>
                   │
                   ├─ 1. Coder agent (Claude Code, headless) implements the card
                   ├─ 2. bun run check  ── fails? the output goes back to the coder (2 rounds)
                   ├─ 3. Reviewer agent returns JSON findings ── blocking? one fix round, review again
                   ├─ 4. Commit on the branch, report on the card
                   ▼
                 Review   (or Blocked, with the reason and the work so far)
```

- **Up to `FACTORY_PARALLEL` cards at a time** (default 3), top of To Do first; each card still gets its own worktree and branch.
- **Your checkout is never touched.** Each card gets a git worktree in `../amberosmini-worktrees/`, sharing `node_modules` and the gitignored challenge files in `fixtures/` with the main checkout (as links).
- **The agents can't commit, push, install or reach the network.** Claude Code runs in `dontAsk` mode with an allowlist: read, edit, write, search, `bun run check`, `bun test …`, `bunx drizzle-kit generate …`, `git diff/status`. Anything else is refused, not prompted. The factory commits; you merge.
- **Edited existing tests are flagged on the card** even if the reviewer misses it, because "the agent rewrote the test until it passed" is the classic failure.
- **The report**, appended to the card's page: the coder's summary, checks, reviewer verdict and nits, changed files, how to review and merge, and the estimated cost.

## Which agent does the work: Claude or Cursor

Each job can use Claude Code, Cursor, or a fallback list: `FACTORY_CODER_AGENT`, `FACTORY_REVIEWER_AGENT`, `FACTORY_SECURITY_AGENT` take `claude`, `cursor`, or e.g. `cursor,claude` (the next one takes over when the first is out of usage, and the first is tried again once it resets; only when all are out does the card pause).

Cursor is now Grok Build: its CLI is `grok` (older installs have `agent`). The factory finds it on the PATH; `CURSOR_BIN` overrides it and `CURSOR_MODEL` picks a model. Log in once in a terminal before using it.

What changes with Cursor: it has no tool allowlist, so a coder on Cursor runs with auto-approve and can run any command in the worktree (the checks, the reviewer and the security review still gate everything). A reviewer on Cursor runs without auto-approve, so it can't apply edits. Keeping the reviewer and the security review on Claude is the safer default: the code is then never approved by the kind of agent that wrote it with fewer limits.

## Security review (mandatory)

Every change goes through [Cloudflare's security-audit skill](https://github.com/cloudflare/security-audit-skill) in diff review mode before it can become a pull request: the skill builds a packet of its instructions and the change, one Claude Code session with read-only tools (Read, Glob, Grep: no shell, no writes, no network) reviews it, and the skill's own gate decides.

- **Pass** (or nothing to review): the result goes into the report and the pull request.
- **Blocking finding:** the coder gets one round to fix it, the fix is committed, and the review runs again. Still blocking, or a review that didn't complete: the card goes to Blocked and no pull request is opened. It fails closed.
- Cards that were already in Review get the review too before their pull request; for one that already had a pull request, the result is posted on it.
- The skill is cloned once into `.factory/security-audit-skill`, pinned to one commit, outside every worktree, so a change can't edit the instructions that review it.
- `FACTORY_SECURITY_MODEL` (default `opus`; the skill recommends the strongest model) and `FACTORY_SECURITY_FAIL_ON` (default `high`). A threat model file (`THREAT-MODEL.md`, see the skill's docs) makes the review sharper; write it as the owner.

## Cards start from what is on GitHub

Before a card starts (or starts over), the factory fetches `origin/main` and builds the card on it, so a card always sees the pull requests merged before it, even if the local checkout wasn't pulled. A card branch with no commits of its own (leftovers of an interrupted or blocked run on an older main) is recreated from the latest `origin/main`. A branch that already has commits but is behind `origin/main` is rebased onto it automatically; if that rebase conflicts, the card goes to Blocked with the conflicted files named so a retry can fix them. A card resumed after a usage-limit pause keeps its worktree exactly as it was. Diffs and the security review compare a card with the point where it forked, so later merges never show up as the card's changes.

When **To Do** is empty, the factory promotes one card from **Triage** per tick: the first whose title matches the next section in `docs/BACKLOG.md` (in file order), then processes it like any other card.

## When the usage limit runs out

Every finished stage of a card (build, checks, review, commit, security) is written to `.factory/progress.json`. When the plan's usage limit stops an agent, the card stays in Doing with a "⏸ Paused" comment, the factory stops taking new cards, waits until the reset time Claude reports (or `FACTORY_LIMIT_RETRY_MINUTES`, default 30, when it doesn't say), and resumes that card from the stage where it stopped. An interrupted build continues its own Claude Code session (`--resume`), with everything it had read and done. Restarting the factory keeps all of this: `.factory/paused.json` says which card to resume.

## Pull requests

When a card passes the checks, the reviewer and the security review, the factory pushes its branch and opens a pull request against `main` with the card's report as the description and a link back to the Notion card. Retrying a card updates the same pull request. A card that is blocked never gets one.

- Uses your own `git` remote and the GitHub CLI login: `brew install gh && gh auth login` once. The factory holds no GitHub token.
- If the push or `gh` fails, the card still goes to Review and the report says why.
- `FACTORY_OPEN_PR=false` turns it off; `FACTORY_REMOTE` (default `origin`) and `GH_BIN` change the remote and the CLI.

## Migrations are generated at merge time

Two cards built in parallel would both generate `0001_*.sql` and fight over `drizzle/meta/_journal.json`, so **card branches never carry files under `drizzle/`**. The coder prompt says so; the coder may still run `bunx drizzle-kit generate` so its tests see a schema change, but the factory reverts everything under `drizzle/` before it commits and says so on the card. The factory's own checks generate the pending migration for the run and remove it afterwards.

```bash
bun run factory:merge card/<id>-<title>
```

drops any migration the branch carries, rebases it on `main`, runs `drizzle-kit generate` (numbered after `main`'s, named after the branch), runs `bun run check` with it in place, commits the migration on the branch and merges it into `main` (`--no-ff`). Any failure stops before `main` moves. Run it from the main checkout, on `main` with no uncommitted changes, then push `main`.

## PR rebase agent

Open PRs fall behind `main` as other cards merge. A small companion keeps them rebased so you don't:

```bash
bun run factory:rebase          # watch (default every 60s)
bun run factory:rebase --once   # one pass, then exit
```

For each open PR against `main` it fetches, rebases onto `origin/main` in a disposable worktree under `../amberosmini-worktrees/pr-rebase/`, and pushes with `--force-with-lease`. Already up to date → skip. Conflict → abort, comment on the PR with the files, leave the remote tip alone. `FACTORY_REBASE_POLL_SECONDS` and `FACTORY_REBASE_COMMENT=false` tune the watch and the comments.

## Preview environments

When a card reaches Review, the factory starts the whole app from the card's branch so you can click through it before merging: its own ports, its own Postgres database (migrated and seeded like `main`, then the card's pending schema change applied on top, so the migration meets existing data) and its own Inngest dev server. A schema change that fails on that data means no preview, and the card says why. The link goes in the card's report and comment.

| Slot | Web | API | Inngest |
|---|---|---|---|
| 1 | http://localhost:5183 | :3010 | http://localhost:8298 |
| 2 | http://localhost:5193 | :3020 | http://localhost:8308 |
| 3 | http://localhost:5203 | :3030 | http://localhost:8318 |

- A preview stops when its card leaves Review (Done, To Do, Blocked) and its database is dropped.
- With every slot taken, the oldest preview makes room and its card gets a comment.
- `bun run factory:previews` lists them; `bun run factory:previews --stop-previews` stops them all. Logs are in `.factory/previews/`.
- `FACTORY_PREVIEWS=false` turns them off; `FACTORY_PREVIEW_SLOTS` (1–9, default 3) sets how many run at once.
- With `FACTORY_E2E=true` (default), the factory runs Playwright smoke (`e2e/smoke.spec.ts`) against the preview URL and records the result on the card. The same suite accepts any deploy: `PREVIEW_URL=https://… bun run e2e` (Cursor cloud preview, tunnel, or CI). First time: `bun run e2e:install`.
- Needs Postgres up (`bun run db:up`). Previews use the models in `.env`, so they stay free while those are `fake`.

## Documentation in Notion

`bun run docs:sync` mirrors `README.md`, `docs/PLAN.md`, `docs/DECISIONS.md` and this file into pages under the parent page (Overview, Plan, Decisions, Software factory). The repo stays the source of truth; run it after changing the docs.

## AmberCop

Every failed check and every blocking review finding is recorded as an incident with a signature: the kind of mistake (`typecheck`, `failing-test`, `rewrote-test`, `missing-test`, `boundary-violation`, `scope-creep`, `missing-migration`…). When the same signature appears on a **second card**, it becomes a rule, the card gets a 🚓 comment, and the rule is added to every coder prompt from then on.

```bash
bun run factory:rules     # what it has learned
```

Incidents and rules live in `.factory/` (gitignored).

## Setup

1. **A database** with a title property and a **Status** property, of type Status or Select, with the options `Triage`, `To Do`, `Doing`, `Review`, `Blocked`, `Done`, shown as a Board grouped by Status. (Ours is the "Factory board" inside the "AmberOS mini" page.)
2. **An internal integration** at https://www.notion.so/profile/integrations: New integration → copy the token. Under Capabilities, enable read, update and insert content, and read and insert comments.
3. **Share the parent page with it**: on "AmberOS mini", ⋯ → Connections → add the integration. The board and the doc pages inherit access. Without this the API sees nothing.
4. **`.env`**: `NOTION_TOKEN`, `NOTION_DATABASE` (the board's link or id) and `NOTION_DOCS_PAGE` (the parent page's link).

- **Claude Code** installed and signed in (`claude`, then `/login`). The factory uses your subscription's limits.
- **A git repo with a commit on `main`**: the worktrees branch from it.

```bash
bun run factory           # watch the board
bun run factory:once      # process what's in To Do now, then exit
```

## Writing a card the factory does well

The description is the spec. Say what should be true when it's done, and how to check it:

> **Match quoted SKUs to the catalog**
> Given a raw SKU from a quotation, return exact / corrected / ambiguous / unmatched with candidates and a reason (ADR-002).
> Done when: tests cover `0PP027 → OPP027`, `EKA03 → EKA003`, `AP004-GLW-28 → ambiguous`, `AQ009-0BS-XS → unmatched`.

Write the spec in the page body: headings, bullets and checklists all reach the agent. Small cards beat big ones: one module, one behaviour, one test file.

## Limits, on purpose

- Polls the board every 20 s instead of using webhooks, so it needs no public URL.
- No pull requests: the branch is the hand-off. Moving a card to Done doesn't merge or delete anything; `git worktree remove` cleans up.
- One worker. Parallel cards would need a lock per module and a merge queue; not worth it at this size.
