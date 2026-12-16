# AmberOS mini: quote → negotiation → PO

A brand uploads a messy supplier quotation (XLSX). The system parses it, matches it to the catalog, negotiates with other suppliers through AI agents, recommends a winner with its reasoning, and converts the winning negotiation into a purchase order. A Chief of Staff agent answers questions over all of it, and ⌘K takes you anywhere from a sentence.

Built for the Amber coding challenge on Amber's stack: Bun, Hono, Postgres with Drizzle, Inngest for durable execution, Mastra for agents, React with Vite and TanStack.

- [docs/PLAN.md](docs/PLAN.md): what the data looks like, the architecture and the build stages
- [docs/DECISIONS.md](docs/DECISIONS.md): architecture decisions and their trade-offs
- [factory/README.md](factory/README.md): how features get built: Notion card → agent → checks → review → commit

## Run it

Requirements: [Bun](https://bun.sh) 1.3+ and Docker (for Postgres).

The challenge data is not in git. Copy it in before anything else:

```
fixtures/catalog/products.csv
fixtures/quotations/quotation_1.xlsx … quotation_4.xlsx
```

```bash
bun install
cp .env.example .env        # add ANTHROPIC_API_KEY, or set the MODEL_* variables to "fake"
bun run db:up               # Postgres 16 in Docker
bun run seed                # loads the product catalog (10,053 SKUs); suppliers seed on startup
bun dev                     # API :3000 · Inngest dev server :8288 · web :5173
```

Open http://localhost:5173. The Inngest dashboard at http://localhost:8288 shows every function run and step.

Without an API key, set every `MODEL_*` to `fake`: agents run on a deterministic model, and ⌘K and the Chief of Staff run on rules.

## Check it

```bash
bun run check               # typecheck + tests (tests use in-process PGlite: no Docker needed)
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
drizzle/                generated migrations
tests/
```
