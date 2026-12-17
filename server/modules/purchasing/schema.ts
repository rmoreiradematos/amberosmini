import { integer, jsonb, pgSchema, real, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

/** The purchasing module owns this Postgres schema (ADR-008). */
export const purchasingSchema = pgSchema("purchasing");

export type PurchaseOrderStatus = "draft" | "issued";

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
    negotiationId: text("negotiation_id").notNull(),
    supplierId: text("supplier_id").notNull(),
    status: text("status").$type<PurchaseOrderStatus>().notNull().default("issued"),
    leadTimeDays: integer("lead_time_days").notNull(),
    paymentTerms: text("payment_terms").notNull(),
    instalments: jsonb("instalments").$type<SnapshottedInstalment[]>().notNull(),
    lines: jsonb("lines").$type<PurchaseOrderLine[]>().notNull(),
    total: real("total").notNull(),
    sharePct: real("share_pct").notNull().default(100),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("purchase_orders_negotiation_supplier").on(t.negotiationId, t.supplierId)],
);

/**
 * Idempotency keys for convert (ADR-006). Replaying the same key returns the
 * same PO ids without creating another set.
 */
export const convertIdempotencyKeys = purchasingSchema.table("convert_idempotency_keys", {
  key: text("key").primaryKey(),
  negotiationId: text("negotiation_id").notNull(),
  purchaseOrderIds: jsonb("purchase_order_ids").$type<string[]>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Outbox so po/created is not lost if the process dies after commit (ADR-006). */
export const poOutbox = purchasingSchema.table("po_outbox", {
  id: text("id").primaryKey(),
  purchaseOrderId: text("purchase_order_id").notNull(),
  supplierId: text("supplier_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
});
