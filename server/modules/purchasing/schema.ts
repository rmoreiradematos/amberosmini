import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, numeric, pgSchema, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

/** The purchasing module owns this Postgres schema (ADR-008). */
export const purchasingSchema = pgSchema("purchasing");

export const PURCHASE_ORDER_STATUSES = ["draft", "issued"] as const;
export type PurchaseOrderStatus = (typeof PURCHASE_ORDER_STATUSES)[number];

export type PurchaseOrderLine = {
  sku: string;
  quantity: number;
  unitPrice: number;
};

export type SnapshottedInstalment = {
  pct: number;
  when: "order" | "production" | "shipment" | "delivery";
};

/**
 * One PO per awarded supplier for a converted negotiation. Lines, prices and
 * terms are snapshotted at convert time so later offer edits cannot rewrite history.
 */
export const purchaseOrders = purchasingSchema.table(
  "purchase_orders",
  {
    id: text("id").primaryKey(),
    /** Negotiation module id — no FK: modules never reference another module's tables (ADR-008). */
    negotiationId: text("negotiation_id").notNull(),
    /** Suppliers module id — no FK: modules never reference another module's tables (ADR-008). */
    supplierId: text("supplier_id").notNull(),
    status: text("status").$type<PurchaseOrderStatus>().notNull().default("issued"),
    leadTimeDays: integer("lead_time_days").notNull(),
    paymentTerms: text("payment_terms").notNull(),
    instalments: jsonb("instalments").$type<SnapshottedInstalment[]>().notNull(),
    lines: jsonb("lines").$type<PurchaseOrderLine[]>().notNull(),
    /** Money: numeric(14, 2) with mode "number" so callers keep getting JS numbers (ADR-026). */
    total: numeric("total", { precision: 14, scale: 2, mode: "number" }).notNull(),
    /** Percentage: numeric(5, 2) with mode "number". */
    sharePct: numeric("share_pct", { precision: 5, scale: 2, mode: "number" }).notNull().default(100),
    /** ISO currency propagated from quotation → negotiation → PO without silent conversion. */
    currency: text("currency").notNull().default("USD"),
    /** Links the PO back to the exact approved FinalRecommendation id. */
    recommendationId: text("recommendation_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("purchase_orders_negotiation_supplier").on(t.negotiationId, t.supplierId),
    check(
      "purchase_orders_status",
      sql`${t.status} in (${sql.raw(PURCHASE_ORDER_STATUSES.map((s) => `'${s}'`).join(", "))})`,
    ),
    check("purchase_orders_lead_time_positive", sql`${t.leadTimeDays} > 0`),
    check("purchase_orders_share_pct", sql`${t.sharePct} >= 0 and ${t.sharePct} <= 100`),
  ],
);

/**
 * Idempotency keys for convert (ADR-006). Replaying the same key returns the
 * same PO ids without creating another set.
 */
export const convertIdempotencyKeys = purchasingSchema.table("convert_idempotency_keys", {
  key: text("key").primaryKey(),
  /** Negotiation module id — no FK: modules never reference another module's tables (ADR-008). */
  negotiationId: text("negotiation_id").notNull(),
  purchaseOrderIds: jsonb("purchase_order_ids").$type<string[]>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Outbox so po/created is not lost if the process dies after commit (ADR-006). */
export const poOutbox = purchasingSchema.table(
  "po_outbox",
  {
    id: text("id").primaryKey(),
    purchaseOrderId: text("purchase_order_id")
      .notNull()
      .references(() => purchaseOrders.id),
    /** Suppliers module id — no FK: modules never reference another module's tables (ADR-008). */
    supplierId: text("supplier_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
  },
  (t) => [index("po_outbox_purchase_order_idx").on(t.purchaseOrderId)],
);

/** Idempotent consumer log so downstream po/created retries never duplicate commercial effects. */
export const poProcessedEvents = purchasingSchema.table(
  "po_processed_events",
  {
    eventKey: text("event_key").primaryKey(),
    purchaseOrderId: text("purchase_order_id")
      .notNull()
      .references(() => purchaseOrders.id),
    /** Suppliers module id — no FK: modules never reference another module's tables (ADR-008). */
    supplierId: text("supplier_id").notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("po_processed_events_po_idx").on(t.purchaseOrderId)],
);
