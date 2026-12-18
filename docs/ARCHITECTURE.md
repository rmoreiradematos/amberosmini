# Architecture — AmberOS mini

System design for the modular monolith **as built today** (Quotes → Negotiations → Purchase Orders). Decisions: [DECISIONS.md](./DECISIONS.md). Database: [DATABASE.md](./DATABASE.md). Stack: [STACK.md](./STACK.md).

## High-level diagram

![System design](./images/system-design.svg)

```mermaid
flowchart LR
  Browser["Browser\nVite + React + TanStack"]
  API["Bun + Hono\nserver/app.ts"]
  PG[("Postgres\nper-module schemas")]
  INN["Inngest\ndev :8288"]
  Browser -->|"HTTP /api/*"| API
  API --> PG
  API <-->|"POST /api/inngest\nevents + steps"| INN
```

### What happens on a real request

Example: the user clicks **Start negotiation** on a quotation that is already reviewed.

1. The browser (Vite on `:5173`) `POST`s `/api/quotations/:id/start-negotiation` via `fetch` (`web/src/lib.ts` prefixes `/api`).
2. Under `bun dev`, the Vite proxy forwards `/api` to the Bun+Hono API on `:3000`. **There is no load balancer** in this build — one process serves HTTP. In a multi-million-customer deploy, the LB (or edge) would sit *before* this step.
3. `createApp()` in `server/app.ts` validates the path and calls `quotes.startNegotiation`.
4. The quotes store checks `readyToNegotiate`, builds the baseline (highest tier per line), calls `negotiation.create` (insert into the `negotiation` schema), and emits `negotiation/started` via `sendEvent`.
5. The HTTP response is **202** with `{ negotiationId }` — long work does not block the request.
6. The Inngest dev server (`:8288`) delivers the event to `runNegotiation`. Each agent turn is a `step.run`; offer persistence is another `step.run` (retry without duplicating).
7. The UI polls `GET /api/negotiations/:id` and renders the transcript.

**Why a modular monolith (not microservices yet).** One process, one Postgres, one Inngest: low latency, simple debugging, shared ADRs. Module *boundaries* (own Postgres schema + public API) are preparation for extracting services later without rewriting the domain.

| Pros | Cons |
|------|------|
| Trivial local deploy and ops (`bun dev`) | An API crash takes everything down |
| Easy shared transactions and types | Horizontal scaling needs sticky sessions / stateless discipline |
| ADR-008 boundaries already exist | Temptation to “just one more cross-schema import” |

---

## Product flow (modules)

![Modules flow](./images/modules-flow.svg)

```mermaid
sequenceDiagram
  participant U as Browser
  participant Q as quotes
  participant C as catalog
  participant N as negotiation
  participant I as Inngest
  participant P as purchasing

  U->>Q: POST /quotations (multipart XLSX)
  Q->>Q: readWorkbook → parseQuotation
  Q->>C: match(rawSku) per line
  Q-->>U: 201 Quotation + issues
  U->>Q: resolve/exclude + guidance
  U->>Q: POST .../start-negotiation
  Q->>N: create(baseline)
  Q->>I: negotiation/started
  I->>N: step.run agent + persist offers
  U->>N: GET /negotiations/:id (poll)
  U->>N: POST .../capacity (curveball)
  I->>I: waitForEvent → re-score
  U->>P: POST .../purchase-orders + Idempotency-Key
  P->>P: TX lock + POs + outbox
  P->>I: po/created (flush outbox)
```

### Modules (responsibility and trade-off)

| Module | Does | Does not | Key decision |
|--------|------|----------|--------------|
| **catalog** | Valden products, `match`, search | Persist quotes | Pure matcher, no LLM (ADR-002) |
| **suppliers** | 3 seeded partners | Personas/floor | Floor lives in negotiation, not in the prompt |
| **quotes** | XLSX upload → grid → parse → match → review | Negotiate | Deterministic parser; model only on headers (ADR-001) |
| **negotiation** | Offers, transcript, score, Inngest workflow | Issue POs | Agents propose, code decides (ADR-004/005) |
| **purchasing** | Idempotent convert, PO snapshot, outbox | Really notify the supplier | Stub `po/created` (ADR-006) |

Cross-module IDs (`quotationId`, `negotiationId`, `supplierId`) are **text without FK** across schemas (ADR-008): the owning module validates via its API.

---

## Scalability — what is missing for millions of customers

Today the design serves the challenge and demos. For product scale:

| Area | Today | Improvement |
|------|-------|-------------|
| HTTP | 1 Bun process | Several replicas behind an LB; sticky only if needed; health already exists (`GET /health`) |
| Uploads | Synchronous parse in the request | Queue (Inngest/object storage) + parse job; timeout/ADR-028 already caps LLM fallback |
| Negotiation | 1 function / id, concurrency 1 | Fine for scale per *negotiation*; still need per-tenant rate limits and model quotas |
| Postgres | One DB, logical schemas | Read replicas for listings; partition by `brand`/tenant; connection pooler (PgBouncer) |
| Inngest | Local dev server | Inngest Cloud / self-host HA; DLQ and alerts |
| Web | Static SPA | CDN; catalog cache; auth/session (no accounts today) |
| Multi-tenant | `env.BRAND` | Tenant in JWT + RLS or schema-per-tenant |
| Observability | stdout JSON + optional OpenObserve | Distributed tracing (request id → Inngest run id → model call) |
| PO side-effects | Outbox + notify stub | Real workers (email/EDI) with retry and idempotency already modeled |

**Do not change early:** deterministic scoring, matcher without LLM, module boundaries — those are what let you extract `negotiation` or `quotes` into services without rewriting business rules.

---

## How we work: smaller PRs

The factory opens **one PR per card** (ADR-012). Cards mirror sections in [BACKLOG.md](./BACKLOG.md). Migrations are generated at **merge** (ADR-015/017), not on the card branch.

**Why small PRs**

- Human review and security-audit (ADR-013) fit a readable diff.
- The rebase agent (`factory:rebase`) keeps open PRs aligned with `main` without monster conflicts.
- A failed card does not block the rest (`FACTORY_PARALLEL`).
- AmberCop learns signatures per error type — large diffs mix causes.

| Pros | Cons |
|------|------|
| Fast feedback; easy rollback | More merges; CI/preview overhead |
| Migrations serialized at merge | Card branches do not “prove” final SQL alone (preview applies pending schema) |
| Security gate per change | Cost of one extra agent session per card |

Revisit only if a genuinely atomic epic cannot be sliced without leaving `main` broken — then a larger PR with an explicit plan, not the default.
