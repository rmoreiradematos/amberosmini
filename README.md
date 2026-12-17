# AmberOS mini: quote → negotiation → PO

A brand uploads a messy supplier quotation (XLSX). The system parses it, matches it to the catalog, negotiates with other suppliers through AI agents, recommends a winner with its reasoning, and converts the winning negotiation into a purchase order. A Chief of Staff agent answers questions over all of it, and ⌘K takes you anywhere from a sentence.

Built for the Amber coding challenge on Amber's stack: Bun, Hono, Postgres with Drizzle, Inngest for durable execution, Mastra for agents, React with Vite and TanStack.

- [docs/PLAN.md](docs/PLAN.md): what the data looks like, the architecture and the build stages
- [docs/DECISIONS.md](docs/DECISIONS.md): architecture decisions and their trade-offs
- [docs/VIDEO.md](docs/VIDEO.md): a 10-minute demo walkthrough script
- [factory/README.md](factory/README.md): how features get built: Notion card → agent → checks → review → commit

## What it does

1. **Upload** a supplier XLSX; the parser resolves merged cells, detects headers (EN/ZH/ES/PT), finds price tiers in rows, columns or across sheets, and flags swapped price/quantity columns.
2. **Match** each line to the `valden` catalog with explicit outcomes (`exact`, `corrected`, `ambiguous`, `unmatched`). Ambiguous and unmatched lines must be resolved before negotiating.
3. **Negotiate** with three supplier agents (structured offers via tools) while a brand agent counters; each turn is a durable Inngest step.
4. **Curveball** after round 1: partial fulfilment from a supplier re-plans the award without restarting the workflow.
5. **Recommend** with deterministic scoring driven by your guidance note; the brand agent explains the numbers.
6. **Convert to PO** idempotently (one PO per awarded supplier), then list and inspect POs.

## Architecture

Modular monolith: each module owns its Postgres schema and exposes a small API; cross-module effects go through that API or Inngest events.

```mermaid
flowchart LR
  subgraph web["Web (Vite + React + TanStack)"]
    pages[Quotes · Negotiations · Orders · Partners]
    assistant[Chief of Staff · ⌘K]
  end

  subgraph api["API (Bun + Hono)"]
    catalog[catalog]
    suppliers[suppliers]
    quotes[quotes]
    negotiation[negotiation]
    purchasing[purchasing]
    assistMod[assistant]
  end

  web -->|"HTTP JSON / RPC types"| api
  api --> PG[(Postgres\nDrizzle schemas)]
  INN[Inngest dev server] <-->|"functions + events"| api
  negotiation -->|"Mastra agents\nin step.run"| INN
```

Golden rules (see [docs/DECISIONS.md](docs/DECISIONS.md)): **agents propose, code decides**; **negotiation model calls are durable steps**; **commits are explicit** (idempotent PO conversion with post-commit events). The one model call on upload, mapping a header the dictionary missed, is not a step: it times out and the column stays unplaced (ADR-028).

## Run it

Requirements: [Bun](https://bun.sh) 1.3+ and Docker (for Postgres).

The challenge data is not in git. Copy it in before anything else:

```
fixtures/catalog/products.csv
fixtures/quotations/quotation_1.xlsx … quotation_4.xlsx
```

### Postgres

```bash
bun install
cp .env.example .env
bun run db:up               # Postgres 16 via docker compose; DATABASE_URL in .env
bun run seed                # 10,053 SKUs from products.csv; suppliers seed on API startup
```

Schema changes on `main` ship with migrations under `drizzle/`. Card branches change schema only; migrations are generated at merge time (`bun run factory:merge`) — see ADR-015–017 in [docs/DECISIONS.md](docs/DECISIONS.md).

### Inngest and the app

`bun dev` starts three processes:

| Process | Port | Role |
|--------|------|------|
| API (`server/index.ts`) | 3000 | Hono routes; `POST /api/inngest` serves Inngest functions |
| Inngest dev server | 8288 | Durable steps for negotiation and PO side-effects |
| Vite web | 5173 | UI |

Open http://localhost:5173. The Inngest UI at http://localhost:8288 shows each function run, step, retry and `waitForEvent` (curveball).

### Logs

`docker compose up -d logs` starts [OpenObserve](https://openobserve.ai) on http://127.0.0.1:5080. With `OPENOBSERVE_URL` set, every JSON line from the API (HTTP, Inngest, model calls, and browser events posted to `/api/logs`) is copied there. The stream is `amberosmini`. Login is `ZO_ROOT_USER_EMAIL` / `ZO_ROOT_USER_PASSWORD` (default `root@example.com` / `LocalDev-Aa1`).

On a Cursor VM, publish the UI with `ngrok http 5080` only after changing that password. Leaving `OPENOBSERVE_URL` empty keeps the lines on stdout and in the Activity panel.

Set in `.env` for local Inngest:

```
INNGEST_DEV=1
INNGEST_BASE_URL=http://localhost:8288
```

### Models

Each role picks a model from `.env` (`MODEL_BRAND`, `MODEL_SUPPLIER`, `MODEL_PARSER`, `MODEL_ASSISTANT`). Values are `anthropic/<model>`, `google/<model>`, or `fake`.

| Variable | Typical use |
|----------|-------------|
| `MODEL_BRAND` | Brand agent during negotiation and recommendation explanation |
| `MODEL_SUPPLIER` | Supplier agent turns |
| `MODEL_PARSER` | Header mapping when the dictionary misses a column label |
| `MODEL_ASSISTANT` | ⌘K tie-breaks and Chief of Staff tool planning |

**No API key:** set every `MODEL_*` to `fake`. Negotiation and parser fallbacks use a deterministic fake model; ⌘K and the Chief of Staff use keyword rules only.

**With Anthropic or Google:** set `ANTHROPIC_API_KEY` or `GOOGLE_GENERATIVE_AI_API_KEY` and point the `MODEL_*` vars at real models (see `.env.example`).

```bash
bun dev
```

## Test with a new spreadsheet

The challenge includes four fixtures; reviewers may upload a fifth, unseen file. To exercise the same path locally:

1. **Prepare the file** — XLSX only. Keep supplier letterhead, merged cells and multi-sheet tiers; the parser is built for those patterns, not for a single clean CSV export.
2. **Start the stack** — `bun run db:up`, `bun run seed`, `MODEL_*=fake bun dev` (fake models make negotiation fast and free).
3. **Upload** — Quotes → drop the file (or use the file input). Parsing runs synchronously on upload; large sheets may take a few seconds. The sidebar uses Amber’s module names; what this build runs versus what the Amber demo shows is in [docs/AMBER-PARITY.md](docs/AMBER-PARITY.md).
4. **Review** — Open the quotation. Check **Issues** (swapped price/qty, formula mismatches, unknown headers). Resolve **ambiguous** SKUs with the dropdown; **exclude** unmatched lines you do not want on the PO.
5. **Guidance note** — Add priorities ("favour lead time", "30-day deadline"). Weights and hard constraints are shown back before you negotiate.
6. **Negotiate** — Start negotiation when the page says you are ready. Watch the transcript and the Inngest run. After round 1, use **Supplier 2 can only fulfill 60%. Re-evaluate** to send the curveball.
7. **PO** — When status is decided, **Convert to PO**. Confirm the PO list and detail pages; use ⌘K or the Chief of Staff to jump back ("POs this week", "why did supplier 3 win?").

**Automated coverage:** `bun run check` runs typecheck, migration drift, and Bun tests (parser, matcher, negotiation with fake models, idempotent PO conversion). Parser and matcher tests include generated adversarial workbooks; see [docs/PLAN.md](docs/PLAN.md#testing-strategy). Browser E2E (upload → PO) is described in [docs/BACKLOG.md](docs/BACKLOG.md) and ADR-018/019 in [docs/DECISIONS.md](docs/DECISIONS.md).

## Check it

```bash
bun run check               # typecheck + migration checks + tests (PGlite in-process: no Docker for tests)
```

## Layout

```
server/
  app.ts                Hono routes; /api/inngest serves the Inngest functions
  env.ts                every setting, validated at startup
  db/                   Drizzle client (Postgres, or PGlite in tests) and the schema index
  ai/                   model resolution per role, Mastra agents, the fake model
  inngest/              Inngest client and function registry
  modules/              catalog · suppliers · assistant (Chief of Staff, ⌘K) · quotes · negotiation · purchasing,
                        each owning its Postgres schema
  platform/pdf.ts       a dependency-free PDF writer for exported tables
factory/                the software factory (Notion → Claude Code → checks → review → AmberCop)
web/src/                React app (TanStack Router + Query): sidebar shell, ⌘K palette, pages
fixtures/               the challenge catalog and quotations (gitignored: copied in by hand)
drizzle/                generated migrations (on main; card branches carry schema only)
tests/
e2e/                    Playwright smoke / golden path when present (see DECISIONS ADR-018–019)
```