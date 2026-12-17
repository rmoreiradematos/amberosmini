import { sql } from "drizzle-orm";
import { check, pgSchema, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

/** The inbox module owns this Postgres schema (ADR-008). */
export const inboxSchema = pgSchema("inbox");

export const INBOX_MODULES = ["orders", "quotes", "negotiations"] as const;
export type InboxModule = (typeof INBOX_MODULES)[number];

export const INBOX_STATUSES = ["new", "in_progress", "done"] as const;
export type InboxStatus = (typeof INBOX_STATUSES)[number];

/**
 * A decision raised against a record. recordId is a cross-module id with no FK
 * (ADR-008 / ADR-020): modules never reference another module's tables.
 */
export const inboxItems = inboxSchema.table(
  "items",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    module: text("module").$type<InboxModule>().notNull(),
    /** Record id in the named module — no FK across modules. */
    recordId: text("record_id").notNull(),
    status: text("status").$type<InboxStatus>().notNull().default("new"),
    owner: text("owner"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("inbox_items_module_record").on(t.module, t.recordId),
    check(
      "inbox_items_module",
      sql`${t.module} in (${sql.raw(INBOX_MODULES.map((s) => `'${s}'`).join(", "))})`,
    ),
    check(
      "inbox_items_status",
      sql`${t.status} in (${sql.raw(INBOX_STATUSES.map((s) => `'${s}'`).join(", "))})`,
    ),
  ],
);
