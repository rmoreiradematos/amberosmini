# Decisions

Short architecture decision records. Each one states the decision, why, what it costs, and what would make us revisit it.

Narrative architecture (request paths, module map, scale): [ARCHITECTURE.md](./ARCHITECTURE.md). Database schemas and `.$type`/CHECK: [DATABASE.md](./DATABASE.md). Technology choices: [STACK.md](./STACK.md). Factory security layers and small-PR workflow: [factory/README.md](../factory/README.md).

## Shipped stages and ADRs

Build order follows [PLAN.md](./PLAN.md#stages). The table ties each shipped stage to the ADRs that govern it.

| Stage | Capability | ADRs |
|-------|------------|------|
| 0 | Shell, Postgres, Inngest, Mastra in a step, Chief of Staff / ⌘K over catalog | ADR-007, ADR-008, ADR-009, ADR-010 |
| 1 | Brand-scoped SKU matcher | ADR-002 |
| 2 | XLSX parser (grid, headers, tiers, swap detection) | ADR-001, ADR-007, ADR-028 |
| 3 | Upload, review UI, guidance note | ADR-001, ADR-002 |
| 4 | Supplier personas, brand agent, Inngest negotiation workflow | ADR-003, ADR-004, ADR-007 |
| 5 | Curveball without restart, scoring, explanation | ADR-003, ADR-005 |
| 6 | Idempotent PO conversion, list, post-commit events | ADR-006, ADR-026 |
| 7 | Factory previews, PR flow, smoke / golden-path E2E, docs | ADR-011–019 |
| — | In-module FKs, CHECK constraints, enum constants | ADR-020 |

Factory-only stages (parallel cards, merge-time migrations) apply to every schema-changing card: ADR-015, ADR-016, ADR-017. Money columns follow ADR-026.

## Migration story (shipped)

Early cards committed `drizzle/*` on the same branch as schema edits. Parallel cards then fought over `0001_*.sql` and `_journal.json`, and PGlite tests could pass while real Postgres drifted because a migration was missing or numbered wrong.

The shipped fix is three ADRs that work together:

1. **ADR-015 (drift)** — `bun run check` runs `db:drift`: copy `drizzle/` to a temp dir, run `drizzle-kit generate`, fail if new SQL appears and point at the `server/modules/*/schema.ts` files that drifted. Card branches do not commit the generated folder; the factory generates migrations temporarily for tests via `withPendingMigration`, then reverts before commit.
2. **ADR-017 (merge-time generate)** — `bun run factory:merge <branch>` rebases the card on `main`, drops stale migration files on the branch, generates the next numbered migration, runs `bun run check`, commits the migration, and merges with `--no-ff`. Card diffs show schema only; SQL lands on `main` in one place.
3. **ADR-016 (fresh base)** — Each card fetches `origin/main` and starts from it (rebase or recreate stale branches) so merge always sees the latest journal and snapshots.

Previews (ADR-011) migrate and seed from `main`, then apply the card's pending schema in-process so the UI is exercised against existing data before merge.

## ADR-001 Deterministic parser first, model as a fallback for headers

**Decision.** Parse XLSX with code: resolve merged cells, find the header row by scoring cells against a multilingual dictionary, detect the tier layout, then run plausibility checks. Ask a model only to map headers the dictionary does not recognise, and validate its answer with the same checks.

**Why.** The reviewers will use an unseen file. A pure model extraction is hard to test, can silently invent numbers, and costs a call per upload. A deterministic parser is testable line by line, and the checks catch what headers get wrong (quotation_4 labels quantities as unit prices).

**Cost.** More code than "send the sheet to a model". Unusual layouts the dictionary misses depend on the fallback.

**Revisit when.** Files arrive as PDFs or images, or the share of uploads needing the fallback grows past a few percent.

## ADR-002 Brand-scoped SKU matching with explicit outcomes

**Decision.** Match exact → normalised (confusable characters fixed by position: letters in the family prefix and colour code, digits in the number; zero padding) → fuzzy candidates within the uploading brand only. Every line gets `exact | corrected | ambiguous | unmatched`, a confidence and a reason. Ambiguous and unmatched lines require a person before negotiating.

**Why.** The catalog is the source of truth. A wrong match negotiates the wrong product and ends up on a PO. Telling the user "we corrected `0PP027` to `OPP027`" is cheap; a silent wrong guess is expensive.

**Cost.** One extra review step for messy files.

## ADR-003 Inngest for the negotiation, one step per agent turn

**Decision.** The negotiation is a single Inngest function keyed by negotiation id. Each agent turn is `step.run`; the curveball is an event the function waits for (`step.waitForEvent`) after round 1.

**Why.** The curveball requirement says "re-evaluate without restarting". With durable steps, completed turns are memoised: a new event or a retry continues from the current state. It also gives retries, per-negotiation concurrency and a run timeline for free, and matches how Amber runs its agents.

**Cost.** One more process in development (the Inngest dev server, in Docker). Steps must be deterministic around non-step code.

**Revisit when.** Never for this scope; Trigger.dev is the known alternative.

## ADR-004 Mastra for agents; structured offers through tools

**Decision.** Brand and supplier agents are Mastra agents. They talk in natural language, but every offer is submitted through a Zod-validated tool (`submit_offer`, `counter_offer`), so the system reads numbers from structured data, never from prose.

**Why.** "Agents propose, code decides." Prices, totals and the winner must be reproducible and auditable. Mastra keeps prompts, tools and model choice in one place and runs inside Inngest steps.

**Cost.** A framework to learn and explain.

## ADR-005 Deterministic scoring, persisted FinalRecommendation, grounded explanation

**Decision.** The winner comes from a deterministic multi-criteria scoring function over landed cost (using net post-discount baseline prices), quality, lead time, payment-terms cash impact and fulfilment, with weights and hard constraints derived from the user's guidance note. Hard constraints are never silently relaxed: when no single or split package satisfies them, the scorer returns `status: "no_feasible_award"` and PO conversion is blocked. When feasible, SKU quantities are allocated via a capacity-bounded largest-remainder method that conserves total demand exactly and never emits zero-quantity lines. The resulting `FinalRecommendation` (including `recommendationId`, version, supplier capacities, scores, awards, SKU allocations, currency, and explanation) is persisted on `negotiation.negotiations` and acts as the **single source of truth** across the Negotiation UI, Negotiations list, Chief of Staff (`explainWinner`), and Purchase Order conversion. The brand agent explains the persisted recommendation with a numeric anti-hallucination guard and a deterministic prose fallback.

**Why.** Recomputing the winner at PO conversion time (or showing "lowest price" in the UI while scoring multi-criteria in the workflow) caused UI/agent/PO divergence and risked dropping mid-negotiation capacity limits such as the 60% Supplier 2 curveball. Persisting one versioned `FinalRecommendation` guarantees that what the buyer approved is byte-for-byte what gets committed to Purchase Orders.

## ADR-006 Converting to a PO is an idempotent command with post-commit events

**Decision.** `POST /negotiations/:id/purchase-orders` requires an `Idempotency-Key` and accepts the approved `recommendationId` / `recommendationVersion`. In one transaction it locks the negotiation row (`SELECT ... FOR UPDATE`), verifies the persisted `FinalRecommendation` is feasible, current (returning `409 Conflict` if stale), and satisfies quantity conservation and capacity ceilings, snapshots the exact awarded terms and currency into PO rows (one PO per awarded supplier), marks the negotiation `converted`, and writes a transactional outbox row (`po_outbox`). An Inngest function (`onPoCreated`) consumes `po/created` idempotently via `purchasing.po_processed_events` so retries never duplicate downstream effects.

**Why.** A double click, a retry, stale UI state, or two concurrent tabs must never create duplicate or commercials-divergent POs. Downstream effects must not fire if the transaction rolls back, must not be lost if the process dies after commit, and must be safe to redeliver.

**Cost.** An outbox table, a processed-events table, and a versioned recommendation snapshot, which is more structure than calling `inngest.send` directly after commit.

## ADR-007 Model is configuration; tests run on a fake model

**Decision.** Models are chosen by environment (`MODEL_BRAND`, `MODEL_SUPPLIER`, `MODEL_PARSER`) through Mastra's provider seam: Anthropic by default, Gemini as an alternative. Tests use a deterministic fake model.

**Why.** Reviewers can run it with whichever key they have; CI needs no network and costs nothing; the brand agent can use a stronger model than the supplier agents.

## ADR-008 Postgres with Drizzle, one schema per module

**Decision.** Postgres in Docker for development, Drizzle schemas as the source of truth, migrations generated and committed. Each module's tables live in its own Postgres schema (`catalog`, `quotes`, `negotiation`, `purchasing`).

**Why.** Separate schemas make module ownership visible in the database, not only in folders, and keep a later split cheap.

**Revisit when.** A module needs to scale independently; then the schema is already the seam.

## ADR-009 Chief of Staff and ⌘K: rules first, read-only tools, registry-minted links

**Decision.** One chat (the Chief of Staff) and one search box (⌘K) sit over every module. Both run a deterministic path first: ⌘K scores pages and records by keywords and only asks a model when no match is clearly ahead; the Chief of Staff plans tools by keywords when no model is configured. A guard refuses prompt injection and off-topic text before any model sees it. Tools are read-only and every number comes from the records; the model may pick tools and rephrase the opening sentences, never compute. Every ⌘K destination is minted from a page registry or a record id and checked against an allowlist.

**Why.** Most of what people type is a page, a record or a filter: a match answers in milliseconds, for free, the same way every time. A model call is cost, latency and a point of failure, so it has to earn its place. Read-only tools and registry-minted URLs mean that even a fooled model can't change data or send someone to an arbitrary link.

**Cost.** Keyword lists to maintain per module; the guard is a first barrier, not the protection (that is the read-only design).

**Revisit when.** The tool list grows past what a keyword planner handles well; then the model plans by default and the rules become the fallback.

## ADR-010 A small software factory: card in, reviewed commit out

**Decision.** Build features through a local factory (`factory/`): a card (a page in a Notion database) moved to To Do is implemented by Claude Code headless in its own git worktree, checked with `bun run check`, reviewed by a second agent that answers in JSON, committed on a branch and reported on the card, with the final report appended to the page, so the board is also the build log. AmberCop records each failure by kind and promotes a kind seen on two cards to a rule in every future prompt. See [factory/README.md](../factory/README.md).

**Why.** It is how Amber builds, and it makes the use of AI auditable: every change has a ticket, a passing suite, a review and a cost. The guard rails answer the known failure modes: an allowlist instead of open permissions, no commits by agents, worktrees instead of the main checkout, and existing tests that change are flagged on the card.

**Cost.** Setup (a Notion integration, Claude Code) and slower than coding by hand for tiny changes. One worker only.

**Revisit when.** Cards wait in To Do: add workers with a lock per module and a merge queue.

## ADR-011: A preview environment per card in Review

**Context.** A reviewer reading a diff can't tell whether the negotiation screen actually works. Feature environments are how a team tests a change before merging it.

**Decision.** When the factory moves a card to Review it also starts the app from the card's worktree on its own ports (web 5173+10n, API 3000+10n, Inngest 8288+10n), with its own database created in the same Postgres and seeded from the fixtures. The link goes in the card. The factory stops the preview and drops its database when the card leaves Review. Slots are capped (default 3); the oldest preview gives way.

**Consequences.** Everything runs on the developer's machine, so there is nothing to deploy and nothing leaves it; the cost is memory (each preview is three processes). Moving to cloud previews later means one more runtime behind the same `PreviewRuntime` interface.

## ADR-012: The factory opens a pull request when a card is approved

**Context.** The board is where work is asked for and tracked; GitHub is where code is reviewed and merged, and where Amber's reviewers will look.

**Decision.** After the checks pass and the reviewer agent approves, the factory pushes the card's branch and opens (or updates) a pull request with the card's report, the preview link and a link to the card. It goes through the `gh` CLI with the developer's own login. Blocked cards never get a pull request; a failed push doesn't block the card.

**Consequences.** Every change the agents make arrives as a normal pull request a person merges, with its evidence attached. No token lives in the factory's config.

## ADR-013: A mandatory security review on every pull request

**Context.** Agents write most of the code. A second agent reviews correctness, but nothing looked for security defects the change introduces.

**Decision.** Before any pull request, the factory runs Cloudflare's security-audit skill in diff review mode: one read-only agent, one pass, the skill's own gate (`--fail-on high`). A blocking finding gets one fix round; if it still blocks, or the review didn't complete, the card is Blocked and no pull request exists. The skill is pinned to one commit and lives outside the worktrees.

**Consequences.** One more agent session per card, cheap next to the build. Security findings are part of every card's evidence. Human pull requests aren't covered by the factory; the skill ships a GitHub Actions workflow for that, which needs an API key.

## ADR-014: Usage limits pause a card; they don't fail it

**Context.** The factory runs on a Claude subscription, which has usage limits. A card stopped halfway used to look like a failure and start over.

**Decision.** Each finished stage is recorded. A usage limit pauses the card in Doing, the factory waits for the reset, and resumes from the stage that was running, continuing the same Claude Code session when the build was interrupted.

**Consequences.** No work is lost or paid for twice, and nothing needs a person to restart it.

## ADR-015: A schema change without its migration fails the check

**Context.** Tests run on PGlite and migrate from scratch, so a change to a `server/modules/*/schema.ts` without its migration passes every test and then breaks the real Postgres, which only gets the committed migrations. Card branches intentionally carry no files under `drizzle/` (see ADR-017), so a card that only changes the schema will look like it is "missing" a migration until merge.

**Decision.** `bun run check` runs `bun run db:drift` (`scripts/db-drift.ts`). It copies `drizzle/` into a temporary folder and runs `drizzle-kit generate` there with the repo's own config. If a migration comes out, the check fails and names the schema files that drifted, mapping each statement to the module whose `pgSchema(...)` it acts on, with the SQL that was missing. If drizzle-kit fails or would ask a question (a rename), the check fails too. The committed `drizzle/` folder on `main` is never touched. On a card branch the durable fix is the schema change only: the factory and `withPendingMigration` generate migrations temporarily for tests and checks, but revert them before a commit. The migration is committed when the card is merged (`bun run factory:merge`, ADR-017). On `main`, the fix for drift is still `bun run db:generate` and committing the migration with the schema change.

**Consequences.** Drift is caught on the card that caused it, without a database. Each check costs one drizzle-kit run (about a second). It trusts drizzle-kit's snapshots in `drizzle/meta`: a hand-edited migration that doesn't match its snapshot isn't caught here.

## ADR-016: Cards start from the remote's main, and stale branches start over

**Context.** Cards were built from the local `main`. After pull requests were merged on GitHub, new cards didn't see them until someone pulled, and branches left by interrupted runs kept an old base.

**Decision.** The factory fetches `origin/main` before each card and starts the card from it. A card branch with no commits of its own is recreated from that base. A branch with commits that is behind the base is rebased onto it when the card starts (or starts over); a rebase conflict blocks the card. A card resumed after a usage-limit pause keeps its worktree as it was (`fresh: false`). Diffs compare with the fork point.

**Consequences.** Nobody has to pull, rebase card branches, or clean worktrees by hand for the factory. Uncommitted leftovers of a failed run are discarded when its card starts over, which is the point: they were built on an old base. Rebases that conflict surface as Blocked so the coder can fix on retry.

## ADR-017: Migrations are generated at merge time, not on card branches

**Context.** Two cards built in parallel would both run `drizzle-kit generate` and claim `0001_*.sql`, fighting over `drizzle/meta/_journal.json`. Reviewers also blocked cards for "missing migration" when the schema changed but `drizzle/` was empty on purpose.

**Decision.** Card branches carry only schema changes. Before every factory commit (including `WIP (blocked)`), anything under `drizzle/` the coder left is reverted. `bun run factory:merge <branch>` rebases the card on `main`, drops any stale migration files the branch might still carry, runs `drizzle-kit generate` numbered after whatever `main` already has, runs `bun run check` with that migration in the worktree, then commits the migration and merges into `main` with `--no-ff`. A failure at any step leaves `main` unchanged.

**Consequences.** Parallel cards never collide on migration numbers. Humans merge through one command that owns numbering and drift. Card diffs show schema only; the SQL lands on `main` at merge.

## ADR-018: Playwright smoke against the preview URL

**Context.** A preview that boots is not proof the UI works. Cursor cloud agents and CI need one address (`PREVIEW_URL`) rather than knowing which factory slot a card landed on. The full upload→PO path needs more time than every Review card should pay.

**Decision.** After a card's local preview is up, the factory runs `e2e/smoke.spec.ts` with `PREVIEW_URL` set to that preview's web URL (`FACTORY_E2E`, default on). The same suite runs by hand or in CI as `PREVIEW_URL=<url> bun run e2e` against a factory preview, `bun dev`, or a tunnel. Smoke failure is recorded on the card; it does not Block the card (the human still has the preview link). Cloud preview hosts stay behind the existing `PreviewRuntime` interface (ADR-011).

**Consequences.** Every Review card gets a cheap browser signal without inventing a second test stack. Agents and CI share one env var. Expanding smoke into the full E2E path is additive under `e2e/`.

## ADR-019: Golden-path browser test with fake models

**Context.** Stage 7 needs confidence the quotations → negotiation → PO loop works in a real browser. Module tests already cover parser, matcher, Inngest workflow and idempotent conversion with the fake model; they do not click the review UI or wait for `step.waitForEvent`.

**Decision.** One Playwright spec (`e2e/upload-to-po.spec.ts` when present) drives the happy path: upload `quotation_3.xlsx` (ambiguous SKU + unmatched line), resolve and exclude on the review screen, start negotiation, send the Supplier 2 60% curveball, convert to PO, assert the PO list. Run with `MODEL_*=fake` and a live stack (`bun dev` or `PREVIEW_URL`). Use `bun run e2e:install` once for Chromium.

**Consequences.** The test is slow and environment-dependent compared to `bun run check`, so it complements rather than replaces unit tests. It encodes the acceptance path from [BACKLOG.md](./BACKLOG.md) and catches wiring regressions between UI routes and the API.

## ADR-020: Database CHECKs and in-module FKs; Zod at the edge

**Context.** Every closed set (`role`, `status`, `speaker`, `match_status`, `kind`, `price_tier`, …) lived only as TypeScript `$type<…>()`, so Postgres accepted any text. Cross-module ids looked like FKs in the schema but were not. Reviewers reading the DDL would call the data unvalidated.

**Decision.** Enforce integrity in Postgres where the row is stored:

- **CHECK constraints** (not `pgEnum`) for every closed value set and for numeric ranges (`quality` 1–5, `lead_time_days > 0`, `share_pct` / `discount_pct` 0–100, `min_qty > 0`, `unit_price >= 0`, `seq >= 0`). Allowed labels come from the same `as const` array the TypeScript type is derived from, so app and DB cannot drift. (`match_status` keeps catalog `MATCH_STATUSES` as the source of the type — via `import type` from `catalog`’s public API — and a type-asserted local copy in `quotes/schema.ts` for the CHECK, so there is no runtime import of catalog into the quotes schema.) CHECK is preferred over `pgEnum` because adding a value is an ordinary constraint change (expand/contract friendly) and does not create a separate Postgres type to migrate.
- **Foreign keys only inside a module** (ADR-008): e.g. `assistant.messages.thread_id` → `assistant.threads.id`, `quotes.quotation_tiers.line_id` → `quotes.quotation_lines.id`, `purchasing.po_outbox.purchase_order_id` → `purchasing.purchase_orders.id`. Cross-module ids (`negotiations.quotation_id`, `purchase_orders.negotiation_id` / `supplier_id`, …) stay plain text with a one-line comment: modules never reference another module's tables.
- **Zod** (and agent tool schemas) still validate at the HTTP / tool edge: shapes, required fields, business rules that are not row invariants. The database is the last line for enums, ranges and parent/child links the module owns; Zod is the first line for request payloads.

**Why no cross-module FK.** A FK would couple one module's schema to another's tables and make an independent deploy or schema split harder. Integrity across modules is an application concern (load through the other module's public API, then write).

**Cost.** Invalid rows fail at insert/update with a Postgres error instead of a typed app error; stores and routes already map failures. Migrations grow CHECKs, FKs, unique `(parent_id, seq)` and indexes on new FK columns.

**Revisit when.** A module split needs referential integrity across services — then use explicit sync or an outbox, not a cross-schema FK.

## ADR-026: Store money and percentages as numeric, not real

**Context.** `purchasing.purchase_orders.total` / `share_pct` and `quotes.quotation_tiers.unit_price` / `discount_pct` were Postgres `real` (32-bit float). Money in floating point loses cents; reviewers flag it immediately. PO totals summed with IEEE floats fail the classic `0.1 + 0.2 !== 0.3` case.

**Decision.**
- Money and percentages use `numeric` with explicit precision/scale: `numeric(14, 4)` for unit prices, `numeric(14, 2)` for PO totals, `numeric(5, 2)` for percentages (`share_pct`, `discount_pct`).
- Drizzle columns use `mode: "number"` so inserts and selects stay typed as JS `number` at the store boundary; callers do not see strings.
- `quotation_tiers.min_qty` is `integer` (every fixture and parsed quote uses whole units).
- PO totals are computed in integer cents (`Math.round(qty * price * 100)` summed, then `/ 100`), never by summing floats.
- The migration that retypes these columns is destructive per the migration lint (`ALTER ... TYPE`). At merge it must carry `-- destructive: real → numeric for money, values are preserved by the cast`.

**Why.** Exact cents and percentages in the database; the application API stays number-shaped; casting `real` → `numeric` keeps existing values.

**Cost.** One destructive migration at merge (lint override required). JS `number` still cannot represent every `numeric` value; scale is small enough for this domain.

**Revisit when.** Multi-currency with more than 4 decimal places, or totals that must stay exact beyond IEEE `number` (then switch to integer cents in the column or `mode: "string"`).

## ADR-027 Stdout JSON logs, not a hosted APM

**Decision.** Operational events go through `server/platform/log.ts`: one JSON object per line on stdout, with `time`, `level`, `msg` and a few fields. HTTP requests log method, path (no query string), status, duration and a `requestId` also sent as `x-request-id`. Inngest functions log their id, the event name and whether they finished, at the function boundary only. Model calls log the model spec, duration and success. `LOG_LEVEL` is `debug`, `info`, `warn` or `error` (default `info`). The browser has no logger of its own. Page opens, API calls and failures are posted to `/api/logs` and written by the same function, with `source: "web"`. `LOG_LEVEL` filters them. The Activity panel is only a view of those events.

**Why.** A demo and a factory preview need one stream a person can grep, and a panel they can read without a terminal. A vendor APM would be another account, another process and another place secrets can leak. Stdout is already what `bun dev` and the preview slots capture.

**What we never log.** Prompts, completions, API keys, uploaded file bytes, and the return value of a `step.run`. A timestamp or a log line inside a step result would bust Inngest memoisation, so the log call stays outside the step. Browser field names that look like a prompt, a body or a secret are dropped before the line is written.

**Cost.** No dashboards, no retention beyond the terminal, the preview log file, and the panel's last 80 lines. The boot line in `server/index.ts` is still plain text.

**Revisit when.** More than one machine runs the API and someone has to search across them. Then ship the same JSON to a collector; do not add a second logging style in the modules.

## ADR-028 The upload stays synchronous; the header fallback has a timeout

**Decision.** `POST /quotations` parses, matches and stores the file before it responds. The buyer needs the lines to resolve matches and confirm quantity. The parser is code. The only model call on that path maps headers the dictionary does not know (ADR-001). That call waits at most 8 seconds. If it times out or fails, each unknown column becomes an `unplaced-column` issue and the upload still returns. It is not an Inngest step.

**Why.** These files are small and the parse is deterministic, so a job, a poll and a "processing" page would hide the result the next step needs. A model call inside the request is the one way the upload can hang, which is what the timeout closes. Negotiation calls stay durable steps (ADR-003): they are many, slow, and must resume. This one is optional and already has a safe failure.

**Cost.** A slow model answer is dropped and the buyer places the column by hand. The timed-out request may still finish in the background; it cannot change the quotation.

**Revisit when.** Files get large, or arrive as PDF or images that need OCR; the header fallback runs on more than a few percent of uploads; or uploads come in a batch. Then accept the file, return an id, and parse in a durable step.
