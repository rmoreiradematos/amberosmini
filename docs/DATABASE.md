# Database — AmberOS mini

Postgres 16 (Docker in dev; PGlite WASM in tests). ORM: Drizzle. Migrations live under `drizzle/` on `main` only (ADR-015/017). Aggregator: `server/db/schema.ts` re-exports every module schema.

## Schema diagram

![Database schemas](./images/database-schemas.svg)

```mermaid
erDiagram
  catalog_products ||--o{ quotes_lines : "match by sku text"
  suppliers_suppliers ||--o{ negotiation_offers : "supplierId text"
  quotes_quotations ||--o{ quotes_lines : "FK in-module"
  quotes_lines ||--o{ quotes_tiers : "FK in-module"
  quotes_quotations ||--o{ quotes_issues : "FK in-module"
  negotiation_negotiations ||--o{ negotiation_messages : "FK in-module"
  negotiation_negotiations ||--o{ negotiation_offers : "FK in-module"
  purchasing_pos ||--o{ purchasing_outbox : "FK in-module"
  negotiation_negotiations ||--o{ purchasing_pos : "negotiationId text"
```

Cross-schema links = **text ids**, no FK (ADR-008). FKs and CHECKs only *inside* the module (ADR-020).

---

## Schemas and tables

### `catalog`

| Table | Role |
|-------|------|
| `products` | `id` uuid, `brand`, `sku`, `name` (nullable — 130 malformed CSV rows), `color`. Unique `(brand, sku)`. |

Reads scoped to `env.BRAND` (ADR-002). Seed: `bun run seed` ← `fixtures/catalog/products.csv`.

### `suppliers`

| Table | Role |
|-------|------|
| `suppliers` | `sup_1` quoting, `sup_2`/`sup_3` simulated; quality, price_tier, lead_time, payment_terms, instalments jsonb. |

CHECKs on `role`, `price_tier`, quality 1–5, lead_time > 0. Seeded on API boot (`suppliers.seed()`).

### `quotes`

| Table | Role |
|-------|------|
| `quotations` | File, supplier, currency, terms jsonb, guidance_note |
| `quotation_lines` | raw_sku, match_status (`exact|corrected|ambiguous|unmatched`), matched_sku, candidates, excluded |
| `quotation_tiers` | min_qty, unit_price `numeric(14,4)`, discount_pct |
| `quotation_issues` | Closed kind (ISSUE_KINDS), message, sheet/cell/field |

Money uses `numeric` mode number (ADR-026). TS typing via `.$type<T>()`; Postgres stays `text` + CHECK (ADR-020).

### `negotiation`

| Table | Role |
|-------|------|
| `negotiations` | status, guidance, baseline jsonb, quotation_id (text) |
| `messages` | transcript (brand/supplier/system), unique seq per negotiation |
| `offers` | offer jsonb (Zod Offer), round, speaker, seq |

### `purchasing`

| Table | Role |
|-------|------|
| `purchase_orders` | Snapshot lines/instalments/total; unique (negotiation_id, supplier_id) |
| `convert_idempotency_keys` | key → po ids (ADR-006) |
| `po_outbox` | po/created after commit; `sent_at` when flushed |

---

## `.$type` + CHECK pattern (why)

```ts
role: text("role").$type<SupplierRole>().notNull(),
// + check(... in ('quoting','simulated'))
```

- **TS** sees the union; autocomplete and compile errors.
- **PG** stores `text` + CHECK — changing the set is expand/contract of the constraint, not `ALTER TYPE` on a `pgEnum`.
- A shared `as const` array generates the type *and* the CHECK SQL → app and DB stay aligned.

| Pros | Cons |
|------|------|
| Simpler enum migrations than `pgEnum` | Invalid runtime values only fail on insert (PG error) |
| Single `as const` source | Needs ADR-020 discipline on every closed column |

---

## Concrete write paths

**Upload quotation**

1. `POST /api/quotations` → bytes → `assertXlsx` → `createFromXlsx`.
2. One transaction: insert `quotations` + N `quotation_lines` + tiers + issues.
3. Match runs in memory against `catalog.matchableProducts()` *before* insert (no FK to products).

**Convert PO**

1. `POST /api/negotiations/:id/purchase-orders` + `Idempotency-Key` header.
2. Transaction: lookup key → if present, replay; else lock negotiation, `recommend`, insert POs + outbox + key + `converted`.
3. *After* commit: `flushOutbox()` → Inngest events. Crash mid-flush? Retry drains the outbox.

---

## Dev vs test

| Environment | Engine | Migrations |
|-------------|--------|------------|
| `DATABASE_URL=postgres://…` | postgres-js | drizzle migrator in `initDb` |
| `pglite://…` (tests) | In-process PGlite | same `drizzle/` folders |

`bun run check` includes drift (`db:drift`) and destructive-migration lint.

---

## Data-plane scale

- Indexes already on in-module FKs and `(negotiation_id, seq)`.
- For millions of tenants: composite index on `brand`, cursor-based listings, archive old transcripts, partition outbox by `sent_at`.
- Avoid huge jsonb on the hot path (baseline/offers): fine for the challenge; at scale, normalize offer lines or put transcripts in object storage.
