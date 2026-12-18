# Backlog

What is left to finish the challenge, one card per section. `bun run factory:backlog` creates each `## ` section below as a card in **Triage** on the Factory board (cards that already exist, by title, are skipped). Move a card to To Do when it is ready to be built; cards are written to be built in this order.

## Migrations: fail the check when the schema has no migration

A change to any `server/modules/*/schema.ts` must ship with its migration, otherwise PGlite tests pass (they migrate from scratch) and the real Postgres breaks.

**Acceptance criteria**
- `bun run check` runs a new `bun run db:drift` script that runs `drizzle-kit generate` into a temporary folder and fails if it produces a migration, naming the schema files that drifted.
- A test changes a schema in a temp copy and proves the drift check fails, then generates the migration and proves it passes.
- Documented in `docs/DECISIONS.md` as an ADR.

## Migrations: block destructive migrations unless the card says so

Agents rename a column and drizzle generates DROP + ADD: the data is gone. Migrations follow expand/contract instead.

**Acceptance criteria**
- `bun run check` lints every migration not yet on `main` and fails on `DROP TABLE`, `DROP COLUMN`, `RENAME`, `ALTER ... TYPE`, and `SET NOT NULL` or `ADD COLUMN ... NOT NULL` without a default.
- A migration is allowed when it contains the comment `-- destructive: <reason>`; the reason is printed in the check output.
- AmberCop learns a `destructive-migration` signature with the rule "expand first, migrate data, contract in a later card".
- Unit tests for each blocked statement and for the override.

## Factory: generate migrations at merge time, not on card branches

Two cards built in parallel both generate `0001_*.sql` and fight over `drizzle/meta/_journal.json`; the second merge breaks.

**Acceptance criteria**
- Card branches never commit files under `drizzle/`; the coder prompt says so and the factory reverts any it finds, reporting it on the card.
- New `bun run factory:merge <branch>` rebases the card branch on `main`, runs `drizzle-kit generate`, runs `bun run check`, and commits the migration as part of the merge.
- The preview for a card applies the card's pending schema change on top of a database migrated and seeded from `main`, so the migration is proven against existing data.
- Tests in `tests/factory.test.ts` with two branches that both change a schema.

## Catalog: brand-scoped SKU matcher with typo correction

Quoted SKUs are messy: `0PP027`, `MBOO2`, `EKA03`, `PHS8`, `PWW106`, `lCB`, `0BS`, `MH01O` and others. Only `valden` SKUs are quoted.

**Acceptance criteria**
- `catalog.match(raw)` in `server/modules/catalog` returns `{ status: "exact" | "corrected" | "ambiguous" | "unmatched", sku?, candidates?, reason }`, scoped to `env.BRAND`.
- Normalises case, separators and O↔0, I/l↔1, B↔8, S↔5 confusions, then scores candidates by style, colour and size segments.
- All 12 typos in the fixtures resolve to the expected SKU; `AP004-GLW-28` is `ambiguous` with its candidates; `AQ009-0BS-XS` is `unmatched`.
- Pure function, unit-tested; no model call.

## Parser: read any XLSX into a raw grid

**Acceptance criteria**
- New module `server/modules/quotes` with `readWorkbook(bytes)` returning every sheet as a grid of cell values, with formulas evaluated to their cached values and merged cells expanded.
- Handles the 4 fixtures, empty rows and columns, and numbers stored as text.
- Unit tests against the 4 fixtures.

## Parser: detect headers, line items, price tiers and terms

The fixtures put tiers in rows (q1), in columns (q2), in separate sheets (q3), with Chinese headers (q4), and terms in the footer.

**Acceptance criteria**
- `parseQuotation(grid)` returns `{ supplier?, currency, lines: [{ rawSku, description?, tiers: [{ minQty, unitPrice, discountPct? }] }], terms: { payment?, leadTimeDays? }, issues: [] }`.
- Header detection by meaning (English, Spanish and Chinese synonyms), not by position; footer terms like "Payment 30/70" and "Lead Time 90 days" are extracted.
- A model is used only when rules can't place a column, through `generateStructured` with a Zod schema, and the result is recorded as an issue for the user to confirm.
- All 4 fixtures parse to golden JSON files in `tests/fixtures`.

## Parser: flag swapped price and quantity columns

quotation_4 has the values of 单价 (unit price) and 数量 (quantity) swapped.

**Acceptance criteria**
- The parser detects columns whose values contradict their headers (quantities with decimals and small ranges, prices that are round and large) and swaps them, adding an issue that explains why.
- quotation_4 parses with correct prices and quantities and one `swapped-columns` issue.
- Unit tests, including a file where the swap must not be applied.

## Parser: adversarial test files

Reviewers will test with a spreadsheet we have never seen.

**Acceptance criteria**
- `tests/generated` builds XLSX files in code: header moved down, columns shuffled, Spanish headers, extra notes rows, tiers as rows, columns and sheets, currency symbols in cells, swapped price and quantity, a non-USD file.
- Every generated file parses to the expected structure or to a clear issue; none throws.
- Non-USD files are flagged, not converted.

## Quotations: upload, store and match

**Acceptance criteria**
- `POST /api/quotations` accepts an XLSX (max 5 MB), parses it, matches every line with the catalog matcher, and stores quotation, lines, tiers and issues in the `quotes` schema with a migration.
- `GET /api/quotations` and `GET /api/quotations/:id` return them.
- Rejects non-XLSX files with a clear error.
- API tests with the 4 fixtures.

## Review UI: quotation lines, issues and guidance note

**Acceptance criteria**
- The Quotations page has an upload drop zone and a list of uploaded quotations.
- The quotation page shows lines with matched SKU and match status, tiers, terms and issues; ambiguous SKUs are resolved by picking a candidate; unmatched lines can be excluded.
- The user can write a free-text guidance note for the negotiation (for example "speed matters more than price").
- "Start negotiation" is enabled only when no line is ambiguous. No native `alert` or `confirm`.

## Negotiation: supplier personas and brand agent

**Acceptance criteria**
- Supplier agents (Mastra, model from `MODEL_SUPPLIER`) for S1 (quality 4.0, cheapest, 50 days, 33/33/33), S2 (quality 4.7, most expensive, 25 days, 40/60) and S3 (quality 4.0, mid price, 15 days, 100% upfront), each with a floor price and concession rules held in code, not in the prompt.
- Brand agent (model from `MODEL_BRAND`) that negotiates price, lead time and payment terms for the quoted lines and quantities, honouring the guidance note.
- Every offer is a structured object validated with Zod; supplier offers below their floor are rejected in code.
- Deterministic fake-model scripts so the whole negotiation runs in tests without network.

## Negotiation: Inngest workflow and live transcript

**Acceptance criteria**
- `negotiation/started` event starts a workflow that runs rounds with each supplier, every agent call inside its own `step.run`, in a `negotiation` schema with a migration.
- Messages and offers are stored as they happen; the negotiation page shows a live transcript per supplier and the current best offer.
- The run is visible in the Inngest dev server with one step per agent turn.
- Workflow test with `@inngest/test` and the fake model.

## Curveball: re-evaluate when a supplier can only fulfil part of the order

"Supplier 2 can only fulfill 60%. Re-evaluate", in the middle of a negotiation, without restarting it.

**Acceptance criteria**
- A capacity-change event (from the UI and the API) reaches the running workflow, which keeps all completed rounds and re-evaluates from where it is.
- The brand agent considers splitting the order (for example 60% S2 and 40% another supplier) and explains the trade-off.
- The transcript shows the curveball and what changed.
- Workflow test proving completed steps are not re-run.

## Decision: score offers and explain the recommendation

**Acceptance criteria**
- Scoring in code: landed cost per unit, lead time, quality, payment-terms cash impact and fulfilment coverage, weighted by the guidance note; weights shown in the UI.
- The brand agent writes the explanation from the scores, and the explanation cites the numbers.
- The recommendation can be a single supplier or a split award.
- Unit tests for scoring, including the 60% split case.

## Purchase orders: convert the recommendation and list every PO

**Acceptance criteria**
- "Convert to PO" commits one PO per awarded supplier in one transaction, in a `purchasing` schema with a migration, with an idempotency key so a double click creates nothing twice.
- A negotiation can be converted only once; the second attempt returns the existing POs.
- After the commit, a `po/created` event runs post-commit effects in Inngest (supplier notification stub).
- PO list page with supplier, lines, totals, terms and status; PO detail page.
- Tests for idempotency and the second-conversion rejection.

## Chief of Staff and ⌘K: quotations, negotiations and POs

**Acceptance criteria**
- Read-only Chief of Staff tools: "why did Supplier 3 win?", "POs issued this week", "open negotiations".
- ⌘K destinations for quotations, negotiations and POs by number or supplier.
- Questions outside sourcing are still refused by the guard.
- Tests for each new tool and destination.

## End-to-end test: upload to purchase order

**Acceptance criteria**
- One Playwright test, with fake models: upload quotation_1, resolve an ambiguous SKU, start the negotiation, trigger the curveball, accept the recommendation, convert to PO, see it in the PO list.
- Runs with `bun run e2e` against the dev stack.

## Docs: architecture pack + Notion sync

**Acceptance criteria**
- README is runbook-only; architecture, database, stack, decisions and factory docs live under `docs/` / `factory/` and sync to Notion via `bun run docs:sync`.
- `docs/ARCHITECTURE.md`, `docs/DATABASE.md`, `docs/STACK.md` cover request paths, schemas, tech justifications, factory security layers cross-link, small-PR rationale, and scale notes.
- `docs/DECISIONS.md` / `docs/PLAN.md` (`web`/`server` naming) kept current; no `docs/VIDEO.md`.
- Diagram images under `docs/images/` linked from Architecture and Database.

## Logs: browser activity in the same stream

The Done card "Logs: structured observability for HTTP, workflows and model calls" covers the server: JSON on stdout, `x-request-id`, Inngest at the function boundary, model calls without the prompt (ADR-027). It does not cover the browser, so a click, a failed request or a page change is invisible unless someone opens devtools.

**Acceptance criteria**
- Page opens, writes (POST, PATCH, upload) and failed reads are events with `time`, `level`, `msg` and a few fields. Successful GETs, including polls, are `debug` and stay in the browser.
- The browser does not keep its own logger. Every event, including polls, is posted to the API and written by `server/platform/log.ts` with `source: "web"`. `LOG_LEVEL` drops a debug line from stdout the same way it drops a server debug line. A field whose name looks like a prompt, a body, a file or a secret is dropped before the write.
- The shell has an Activity panel that lists the recent browser events in time order. Polls are hidden until the panel asks for them. Opening a page, failing a request and closing the panel do not require the terminal.
- No new Postgres table. `tests/log.test.ts` covers the server line for a browser event and the dropped field.

## Quotes: confirm purchase quantity before negotiating

A quotation can list the same SKU at two volumes, put volumes in the price headers, or split them across sheets, without saying which volume the brand will buy. The negotiation must not pick the larger tier on its own. quotation_4, once the swapped columns are corrected, already has one quantity per SKU and does not ask.

**Acceptance criteria**
- quotation_1 and quotation_2 ask one order-level question, with the real breakpoints in the text. A line that has only one breakpoint, such as OJ3008-SRD-XL at 1,000, stays on that breakpoint.
- quotation_3, whose lines do not share one pair of breakpoints, asks whether each SKU is negotiated at its lower or its upper breakpoint. EKA010-SLT-S at its upper breakpoint is 6,000, not 5,000.
- quotation_4 asks nothing about volume. Start negotiation still works after the usual match review.
- Choosing an option saves it immediately. A written reply such as "vai pelo mais barato" returns a reading and is saved only after a second confirm. "surprise me" is rejected.
- `POST /quotations/:id/start-negotiation` returns 400 until that confirm exists. The baseline uses the confirmed tier price. The Inngest run is not started before that, so no supplier turn sees an unconfirmed volume.
- `POST /quotations/:id/quantity-voice` may rephrase the question with the brand model. A rephrase that drops a breakpoint is discarded and the code's question is kept. `5000` does not count as `500`. `MODEL_BRAND=fake` returns the code's question.
- A stored reading is rebuilt by the server from the chosen breakpoint. A client cannot save "5,000" against a decision of 500.
- A confirmed quantity that is not a breakpoint on a line does not fall back to the smaller tier. Start returns 400.
- "vai pelo mais barato" uses the net price. When lines disagree on which breakpoint is cheaper, the reply is rejected.
- The header fallback on upload waits at most 8 seconds. A timeout leaves the column unplaced and the upload still returns (ADR-028).
- The quotation page shows the question, the options, the reading, and the recorded time. The confirmed decision is what the negotiation is opened with.
- Tests cover the classifier, the cheaper-reply reading, the blocked start, and a confirmed start.

## UI: Chief of Staff beside the page

The Amber demo (17 Dec 2026, about 4:24) keeps the orders table on screen and docks the Chief of Staff on the right. The question is asked without leaving the page. This card is that chrome, on the pages this build already runs. It does not add Inbox behavior, a forecast, materials, freight, inventory, payments, settings data, UPC, HTS, skills, or an external API. Those stay described in [AMBER-PARITY.md](./AMBER-PARITY.md) and are not built.

**Acceptance criteria**
- On Quotes, a quotation, Negotiations, a negotiation, Orders, an order, Products and Partners, a control opens a right-hand dock. The route does not change. The page remains visible and usable beside it. Closing the dock returns the page to full width. The choice is remembered in the browser.
- The dock is the existing Chief of Staff: same threads, same read-only tools, same guard. A message sent from the dock shows up in `/ask`, and a message sent in `/ask` shows up in the dock.
- The composer is pinned to the bottom of the dock. One line above it names the page the user is on (Quotes, the open file, Negotiations, Orders, Products or Partners). That line is visible. It is not a hidden instruction, and it does not add a tool.
- `/ask` still works as its own page.
- No new Postgres table and no migration. Smoke test: on Orders, open the dock, the Orders heading stays, the composer is visible, and closing the dock leaves the URL on `/purchase-orders`.
