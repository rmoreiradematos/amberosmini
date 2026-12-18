# AmberOS mini

A sourcing application for garment brands to ingest messy supplier quotation spreadsheets, match products against the canonical catalog, negotiate bilaterally with three supplier AI agents, handle mid-negotiation capacity curveballs without restarting, and convert approved recommendations into transactional Purchase Orders.

## Architecture Overview

AmberOS mini is built as a **modular monolith** in TypeScript with deterministic commercial logic and structurally validated AI agents:

- **API & Runtime**: Bun + Hono (`server/app.ts`)
- **Database**: PostgreSQL + Drizzle ORM (`drizzle/`, one schema per module)
- **Durable Workflows**: Inngest (`server/inngest/`) — Round 1 bilateral offers/counters, durable post-Round-1 capacity checkpoint (`step.waitForEvent`), Round 2 adaptive re-evaluation, and idempotent post-commit PO effects
- **AI Agents & Structured Fallbacks**: Mastra + Vercel AI SDK (`server/ai/`, `server/modules/negotiation/agents.ts`) with deterministic offline simulation (`MODEL_*=fake`) as the default
- **Frontend**: React 19 + TanStack Router + TanStack Query + Tailwind CSS (`web/src/`)

Core domain modules (`server/modules/`):

- `catalog/` — Brand product catalog (`products.csv`) and multi-tier SKU matching (`exact`, `corrected`, `ambiguous`, `unmatched`)
- `suppliers/` — Authoritative profiles for Supplier 1, Supplier 2, and Supplier 3 (quality ratings, lead times, payment terms)
- `quotes/` — Deterministic XLSX parser (multilingual headers, merged cells, multi-table worksheets, localized numbers, cell-level discount & total checks, duplicate canonical SKU detection, blocking vs warning review issues) + structured LLM fallback for unknown headers
- `negotiation/` — Buyer guidance interpretation (relative priorities + hard lead-time and upfront payment constraints), bilateral 3-supplier negotiation, deterministic multi-criteria scorer, integer SKU allocation verifier, and grounded Brand Agent explanation
- `purchasing/` — Explicit human approval, `Idempotency-Key`, `SELECT ... FOR UPDATE` row locking, stale-recommendation protection (`409`), transactional outbox, and downstream event deduplication

---

## 1. Prerequisites

- [Bun](https://bun.sh) `>= 1.2`
- Docker + Docker Compose (for PostgreSQL)

No API keys, paid accounts, or external services are required to run the full application and test suite.

---

## 2. Place Challenge Data Files

The challenge data files are gitignored and supplied separately. Copy them into `fixtures/`:

```text
fixtures/catalog/products.csv
fixtures/quotations/quotation_1.xlsx
fixtures/quotations/quotation_2.xlsx
fixtures/quotations/quotation_3.xlsx
fixtures/quotations/quotation_4.xlsx
```

---

## 3. Installation

```bash
bun install
cp .env.example .env
```

By default, `.env.example` configures deterministic offline simulation:

```dotenv
MODEL_BRAND=fake
MODEL_SUPPLIER=fake
MODEL_PARSER=fake
```

The sidebar health badge always displays the active AI mode (`Simulated AI (offline)` vs `Live AI enabled` vs `Mixed AI mode`), and `GET /api/health` returns `{ ok: true, modelMode }`.

---

## 4. Database Startup & Migrations

Start PostgreSQL via Docker Compose:

```bash
bun run db:up
```

Database migrations in `drizzle/` run automatically when the server starts or when seeding the catalog. You can also verify migration hygiene and schema drift at any time:

```bash
bun run check:migrations
bun run db:drift
```

---

## 5. Catalog Seeding

Load `fixtures/catalog/products.csv` (9,133 Valden products) and seed the three supplier profiles:

```bash
bun run seed
```

---

## 6. Application Startup

Start the API server (`:3000`), local Inngest dev server (`:8288`), and Vite frontend (`:5173`) together:

```bash
bun dev
```

---

## 7. Opening the UI

Open [http://localhost:5173](http://localhost:5173) in your browser.

Primary navigation areas:

- **Quotations** (`/`) — Upload `.xlsx` files, inspect parser issues, resolve ambiguous SKUs, confirm quantities, enter buyer guidance, and start negotiations
- **Negotiations** (`/negotiations`) — Monitor live bilateral transcripts across Supplier 1, Supplier 2, and Supplier 3, trigger or bypass the Round-1 capacity curveball, and inspect the persisted `FinalRecommendation`
- **Purchase Orders** (`/purchase-orders`) — View issued POs, statuses, totals, payment schedules, and navigate back to the originating negotiation
- **Products** (`/products`) — Search the seeded `products.csv` catalog
- **Suppliers** (`/suppliers`) — Inspect the three supplier profiles

---

## 8. Complete Negotiation Walkthrough

1. On **Quotations**, upload `fixtures/quotations/quotation_3.xlsx` (or any unseen supplier `.xlsx`).
2. Review any **blocking commercial issues**:
   - Resolve ambiguous SKU `AP004-GLW-28` by choosing the intended catalog SKU.
   - Exclude unmatched SKUs (or duplicate canonical SKUs if present).
   - Acknowledge reviewed blocking parser notices (such as `conflicting-tier` on `MM025-GLW-L` across sheets).
   - Confirm purchase quantities (for `quotation_3.xlsx`, click **Each SKU at its lower breakpoint**).
3. Enter natural-language buyer guidance, for example:
   `Prioritize quality and lead time over cost, with a maximum delivery deadline of 30 days.`
   Inspect the live weight breakdown and hard constraints displayed below the note.
4. Click **Start negotiation**. All three supplier agents submit opening offers and the Brand Agent bilaterally counters each supplier.

---

## 9. Triggering the Capacity Curveball (or Continuing Immediately)

Once Round 1 completes, the negotiation pauses at the durable post-Round-1 checkpoint (`step.waitForEvent("wait-capacity-change")`) with two explicit actions:

- **Supplier 2 can only fulfill 60%. Re-evaluate** — Updates Supplier 2 capacity to 60%, preserves all Round 1 history without restarting, runs adaptive Round 2 bilateral Brand Agent counters for the 60% allocation and the 40% remaining volume, collects revised offers, and computes the optimal feasible package (typically a 60/40 split award with exact integer SKU conservation).
- **Continue without capacity changes** — Resumes immediately into Round 2 with 100% capacities (no need to wait for the 10-minute durable timeout fallback).

---

## 10. Converting the Recommendation into Purchase Orders

1. When the negotiation status becomes `completed`, inspect the **Final Recommendation** card: awarded supplier(s), shares, total purchase cost vs. net baseline quotation, expected complete lead time, payment terms, supplier comparison table, exact per-SKU allocations, and explanation.
2. Click **Convert to PO** to open the commercial confirmation modal.
3. Click **Confirm & Issue PO**. One Purchase Order per awarded supplier is created atomically in PostgreSQL using `Idempotency-Key`, row locking (`SELECT ... FOR UPDATE`), recommendation version validation, and a transactional outbox.
4. Open **Purchase Orders** to inspect issued POs and click **Back to source negotiation** to trace any PO back to its originating negotiation.

---

## 11. Running Automated Checks

Run all static and automated checks (deterministic fake mode):

```bash
bun run typecheck
bun run check:migrations
bun run db:drift
bun run test
bun run build
```

Or run the bundled check script:

```bash
bun run check
```

Run the Playwright end-to-end golden path (with `bun dev` running against Postgres):

```bash
bun run e2e:install # first time only
bun run e2e
```

---

## 12. Enabling Real AI Models

AmberOS mini supports Anthropic and Google Generative AI providers via environment variables in `.env`. Set the provider/model identifier and the corresponding API key:

```dotenv
MODEL_BRAND=anthropic/claude-sonnet-4-5
MODEL_SUPPLIER=anthropic/claude-haiku-4-5
MODEL_PARSER=anthropic/claude-haiku-4-5
ANTHROPIC_API_KEY=your-anthropic-key
```

Or with Google models:

```dotenv
MODEL_BRAND=google/gemini-2.5-flash
MODEL_SUPPLIER=google/gemini-2.5-flash
MODEL_PARSER=google/gemini-2.5-flash
GOOGLE_GENERATIVE_AI_API_KEY=your-google-key
```

Restart `bun dev`. The UI health indicator switches from **Simulated AI (offline)** to **Live AI enabled**.

You can also run the core prompt evaluations against live models:

```bash
bun run eval
```

---

## 13. Main Architectural Decisions

1. **Agents propose, deterministic code decides, humans approve, transactions commit**: Supplier and Brand agents negotiate through schema-validated tools (`submit_offer`, `counter_offer`). Hard constraints (price floors, concession limits, delivery deadlines, upfront payment caps, integer SKU capacity allocation) and multi-criteria scoring live in deterministic TypeScript.
2. **Single source of truth (`FinalRecommendation`)**: Once Round 2 finishes, the scored recommendation, verified integer SKU allocations, capacities, and explanation are persisted as a versioned `FinalRecommendation` on the negotiation row. UI display and PO conversion consume that exact snapshot — PO conversion never silently re-scores.
3. **Durable event-driven negotiation**: Inngest step memoization ensures Round 1 offers and counters are never re-executed when a mid-negotiation capacity change arrives or if a process restarts.
4. **Defensive spreadsheet ingestion**: Deterministic multilingual header recognition, multi-table worksheet extraction, Excel `numFmt`-aware discount/currency parsing, and blocking vs. warning issue classification protect downstream negotiations from corrupt commercial inputs.
5. **Transactional PO issuance**: `Idempotency-Key`, `SELECT ... FOR UPDATE`, recommendation version/capacity re-validation, transactional outbox (`po_outbox`), and downstream event deduplication (`po_processed_events`) prevent duplicate POs and isolate post-commit event delivery failures.

---

## 14. Known Limitations & Production Trade-offs

- **No authentication / multi-tenancy**: Scoped to a single brand workspace (`BRAND=valden`) as appropriate for the hiring challenge. Production deployment would add RBAC, tenant isolation, and approval hierarchies.
- **Currency normalization**: Quotations retain their native currency (`USD`, `EUR`, `BRL`, etc.) without live FX conversion; multi-currency quotations are flagged as blocking for buyer review.
- **Outbox relay scheduler**: `po_outbox` rows are flushed immediately post-commit and on retries; a production deployment would add a background cron worker to sweep any transiently deferred outbox rows automatically.
- **Optional log shipping**: Structured JSON logs write to stdout by default; local OpenObserve shipping is optional via `OPENOBSERVE_URL`.
