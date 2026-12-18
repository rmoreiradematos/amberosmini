# Technologies and libraries

Justifications aligned with the Amber challenge (required stack) and the ADRs. Alternatives only when the trade-off matters.

## Runtime and API

| Tech | Use | Why | Trade-off |
|------|-----|-----|-----------|
| **Bun** | Runtime, test runner, bundler scripts | Challenge requirement; native TypeScript; fast `Bun.serve` + `bun:test` | Node ecosystem still more mature for some native libs |
| **Hono** | HTTP (`server/app.ts`) | Light, good typing, Zod middleware (`@hono/zod-validator`), serves Inngest | Fewer “batteries” than Nest/Fastify plugins |
| **Zod** | Edge validation (bodies, offers, capacity) | Same schema as Mastra tools; predictable errors | Occasional duplication with Drizzle types — mitigated by infer/`$type` |

## Data

| Tech | Use | Why | Trade-off |
|------|-----|-----|-----------|
| **Postgres 16** | Source of truth | Challenge requirement; CHECKs, jsonb, numeric | Operate Postgres in prod |
| **Drizzle** | TS schema + migrations | Per-`pgSchema` schemas (ADR-008); explicit SQL | Less magic than Prisma |
| **PGlite** | Tests | Same SQL without Docker in `bun test` | Rare WASM diffs vs real PG — drift check covers them |
| **postgres.js** | Prod/dev driver | Simple pool with Drizzle | — |
| **ExcelJS** | `readWorkbook` | Merged cells, cached formula values | Heavier than CSV; needed for real fixtures |

## Agents and jobs

| Tech | Use | Why | Trade-off |
|------|-----|-----|-----------|
| **Inngest** | Negotiation + `po/created` + ping | Memoized steps, curveball `waitForEvent` (ADR-003); run UI | Extra process in dev |
| **Mastra** | Brand/supplier/ping agents | Tools + instructions in one place; runs *inside* `step.run` (ADR-004) | Framework to learn |
| **AI SDK** (`@ai-sdk/anthropic`, `google`) | `resolveModel` | Roles via env (ADR-007); `fake` without network | Vendor lock in the adapter — seam isolates it |

## Web

| Tech | Use | Why | Trade-off |
|------|-----|-----|-----------|
| **Vite + React** | SPA | Fast DX; aligned with original AmberOS mini | CSR only — SEO irrelevant here |
| **TanStack Router** | Typed routes, `validateSearch` (`?q=`) | Type-safe navigation and catalog search | More boilerplate than React Router |
| **TanStack Query** | `useApi` / `useAction` | Cache + invalidate-all on writes (small app) | Global invalidate is blunt at scale |
| **Tailwind v4** | Tokens in `@theme` | Dense Amber-style UI | — |
| **Radix** | Confirm dialogs and tabs | A11y (focus trap, Esc) | — |
| **Lucide** | Sidebar icons | Consistent, tree-shake | — |
| **Playwright** | e2e smoke + upload→PO | Full sourcing workflow verification | Browser cost |

## Observability and ops

| Tech | Use | Why |
|------|-----|-----|
| **Docker Compose** | Postgres (+ optional OpenObserve) | Local parity |
| **OpenObserve** | Optional JSON log sink | No SaaS required; stdout still works |

## What we deliberately left out

- **ORM with built-in multi-tenancy / Prisma migrate on card branches** — journal conflicts (ADR-015).
- **pgEnum** — CHECK + `as const` (ADR-020).
- **Auth/OIDC** — outside the challenge; Settings is a gap page.
- **Message bus beyond Inngest** — outbox + events are enough for PO side-effects.
