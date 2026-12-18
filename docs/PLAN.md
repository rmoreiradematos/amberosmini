# Plan: quotation → negotiation → purchase order

Working plan for the Amber coding challenge. It records what we build, in what order, and why. Decisions with real trade-offs live in [DECISIONS.md](./DECISIONS.md). System design, database and stack justifications: [ARCHITECTURE.md](./ARCHITECTURE.md), [DATABASE.md](./DATABASE.md), [STACK.md](./STACK.md).

## What the data told us (before writing code)

Profiled `products.csv` and every sheet of the four quotations.

**Catalog.** 10,053 SKUs, all unique, two brands (`valden` 9,133, `solenne` 920). Every SKU in the four quotations belongs to `valden`, so matching must be scoped to the uploading brand: a fuzzy match into another brand's catalog is a wrong match, not a close one. 130 rows (`as-DWD-30-24`…) have no product name and no family code: a malformed import we keep as is and never match fuzzily. SKU shape is `FAMILY-COLOR-SIZE`, where size is a letter size (`L`), a number (`10`) or waist-inseam (`32-28`).

**The four quotations each hide a different trap.** The fifth, unseen file will combine them in a new way, so each trap becomes a parser capability, not a special case.

| File | Layout | Traps |
|---|---|---|
| quotation_1 | Letterhead block (supplier, address, date) above the table; 23 merged cells; header on row 16 | The same 20 SKUs appear twice, at qty 500 and qty 5,000: **price tiers stacked as rows**. No payment terms or lead time in the file. |
| quotation_2 | Bare table from A1, no quantities | **Price tiers as columns** ("Unit FOB Price - Qty 1000 / 5000"), some rows with one tier only; terms in a footer ("Payment 30/70", "Lead Time 90 days"). 7 SKUs with typos: `0PP027` (zero for O), `MBOO2` (O for zero), `EKA03` and `PHS8` (missing zero padding), `PWW106` (extra digit). |
| quotation_3 | Key–value header (factory, date, currency, payment, lead time) | **Tiers across two sheets** (Quote 1 mixed quantities, Quote 2 all 5,000), a per-line **discount %**, Excel formulas for totals. Typos: `lCB` (lowercase L for I), `0BS`, `MH01O`. `AP004-GLW-28` is **ambiguous** (size incomplete: 3+ candidates). `AQ009-0BS-XS` has **no good match**. |
| quotation_4 | Chinese labels (工厂名称, 报价日期, 交期, 单价, 数量) | **Mislabelled columns**: the column headed 单价 (unit price) holds 1000, 350, 5000… and 数量 (quantity) holds 45, 78.5… The values are the quantities and prices of quotation_3. Trusting headers blindly produces a $45,000 unit price. |

## Architecture

A modular monolith on Amber's stack. Each module owns its tables and exposes a small public API; modules talk through that API or through Inngest events, never through each other's tables.

```
web (Vite + React + TanStack Router/Query)
  │  HTTP JSON (/api → Vite proxy → Bun)
server (Bun + Hono)          ← was labeled "api" in early drafts; package path is server/
  ├── catalog       products, brand-scoped SKU matcher
  ├── suppliers     the three suppliers: quality, price position, lead time, payment terms
  ├── assistant     Chief of Staff (threads, read-only tools, CSV/PDF) and ⌘K navigation
  ├── quotes        upload, XLSX → grid → table → ParsedQuote, human review of matches
  ├── negotiation   suppliers, Mastra agents, Inngest workflow, offers, decision
  └── purchasing    convert negotiation → PO (idempotent commit), PO list, downstream events
Postgres (Drizzle schemas + migrations)    Inngest (self-hosted dev server)
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for request-path diagrams and scale notes; [DATABASE.md](./DATABASE.md) for schemas; [STACK.md](./STACK.md) for technology choices.

The golden loop, borrowed from Amber's own platform contract:

- **Agents propose, code decides.** Supplier and brand agents produce natural-language messages *and* structured offers through Zod-validated tools. Totals, scores and the winner are computed in plain TypeScript from those offers. The model writes the explanation; it never does the arithmetic.
- **Every model call is a durable step.** The negotiation is one Inngest function; each agent turn is a `step.run`. A crash or retry replays from the last completed turn instead of re-negotiating.
- **Commits are explicit.** Converting to a PO is a command with an idempotency key, a transaction and post-commit events, because in production it would notify the supplier, reserve inventory and start payments.

## Flow and where each requirement lands

1. **Upload XLSX** → `quotes` stores the file and its raw grid (merged cells resolved, formulas kept as formulas, cached values used when present).
2. **Parse** → table detection by header scoring (EN/ZH/ES/PT dictionary), then layout detection (tiers in rows, columns or sheets), then plausibility checks (unit price vs quantity, line total vs formula). The model is used only to map headers the dictionary does not know, and its answer goes through the same plausibility checks.
3. **Match to catalog** → exact → normalised (confusable characters by position, zero padding) → fuzzy candidates within the brand. Each line ends `exact`, `corrected`, `ambiguous` or `unmatched` with a reason. **Ambiguous and unmatched lines stop for the user** before negotiating; corrected ones are shown and can be overridden.
4. **Guidance note** → the user's free text ("prioritise lead time", "30-day deadline") is turned into weights and hard constraints, shown back to the user, and applied by the scorer.
5. **Negotiate** → brand agent opens with the parsed quote as baseline; each supplier agent has a persona (quality, price position, lead time, payment terms) plus hidden levers (floor price, volume discount, faster lead time for better terms, partial fulfilment). Rounds run until offers converge or a round cap is hit.
6. **Curveball** → after round 1 the workflow waits for events. "Supplier 2 can only fulfil 60%" arrives as an event; earlier turns are memoised, so the brand agent re-plans from the current state (for example a split award 60/40) instead of restarting.
7. **Recommend** → deterministic scoring over landed cost, quality, lead time and payment-terms cash impact, filtered by hard constraints; the brand agent explains the result in plain English, quoting the numbers it was given.
8. **Convert to PO** → one PO per awarded supplier (a split award yields two), with agreed lines, quantities, unit prices, totals, lead time and payment terms snapshotted. Status moves `draft → issued`; post-commit events notify the supplier and schedule payment milestones.
9. **PO list** → all POs with status and a link back to their negotiation.

## Stages

| # | Stage | Done when | Est. |
|---|---|---|---|
| 0 | Setup and shell | `docker compose up` + `bun dev` start Postgres, Inngest, API and web; a Mastra agent runs inside an Inngest step; first migration applied; sidebar shell, ⌘K and Chief of Staff ported from AmberOS mini with tools over the catalog and suppliers | 2 h |
| 1 | Catalog and matcher | Brand-scoped catalog seeded; matcher resolves all 12 typos in the fixtures as expected, flags `AP004-GLW-28` ambiguous and `AQ009-0BS-XS` unmatched | 2 h |
| 2 | Parser | All 4 fixtures and a set of generated adversarial files parse to the expected structure; quotation_4's swapped columns are detected and flagged | 4 h |
| 3 | Review UI | Upload → see parsed lines, tiers, terms, issues; resolve ambiguous SKUs; add the guidance note | 2 h |
| 4 | Negotiation | Supplier personas, brand agent, Inngest workflow, live transcript in the UI | 4 h |
| 5 | Curveball and decision | Re-evaluation without restart; scoring; explanation | 2 h |
| 6 | Purchase orders | Idempotent conversion, split awards, PO list, post-commit events | 2 h |
| 7 | Finish | E2E test, README, DECISIONS, architecture/docs sync to Notion | 2 h |

Each later stage also gives the Chief of Staff read-only tools over its data ("why did Supplier 3 win?", "POs issued this week") and ⌘K destinations for its records.

## Testing strategy

- **Parser and matcher:** pure functions, unit tests against the four fixtures and generated files (header moved down, columns shuffled, Spanish headers, tiers as rows/columns/sheets, swapped price/quantity).
- **Negotiation:** a deterministic fake model in tests, so the workflow, the curveball path and the scoring are tested without network or cost.
- **Purchasing:** double-submit with the same idempotency key creates one PO; a second conversion of the same negotiation is rejected.
- **E2E:** one Playwright happy path, upload to PO list.

## Open questions (to confirm, not to block)

- Quantity to negotiate when the quote has tiers but the brand never says how many units it needs: default to the largest tier and let the user change it.
- Currency: all fixtures are USD; non-USD files are flagged rather than converted.
