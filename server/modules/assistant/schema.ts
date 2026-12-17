import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgSchema, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

/** The assistant module (Chief of Staff) owns this Postgres schema (ADR-008). */
export const assistant = pgSchema("assistant");

export const MESSAGE_ROLES = ["user", "assistant"] as const;
export type MessageRole = (typeof MESSAGE_ROLES)[number];

export const FILE_KINDS = ["csv"] as const;
export type FileKind = (typeof FILE_KINDS)[number];

export type ToolCall = { tool: string; args: Record<string, unknown> };
export type Step = { label: string; detail: string };
export type Table = { title: string; columns: string[]; rows: (string | number)[][]; links?: (string | null)[] };
export type FileRef = { id: string; name: string; kind: FileKind; rows: number };

/** A conversation with the Chief of Staff, like a chat thread. */
export const chatThreads = assistant.table("threads", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const chatMessages = assistant.table(
  "messages",
  {
    id: text("id").primaryKey(),
    threadId: text("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    role: text("role").$type<MessageRole>().notNull(),
    content: text("content").notNull(),
    calls: jsonb("calls").$type<ToolCall[]>().notNull().default([]),
    steps: jsonb("steps").$type<Step[]>().notNull().default([]),
    tables: jsonb("tables").$type<Table[]>().notNull().default([]),
    files: jsonb("files").$type<FileRef[]>().notNull().default([]),
    model: text("model"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("messages_thread_idx").on(t.threadId, t.seq),
    check("messages_role", sql`${t.role} in (${sql.raw(MESSAGE_ROLES.map((r) => `'${r}'`).join(", "))})`),
    check("messages_seq_nonneg", sql`${t.seq} >= 0`),
  ],
);

/** What the agent wrote. Frozen when written: a file doesn't change when the data does. */
export const chatFiles = assistant.table(
  "files",
  {
    id: text("id").primaryKey(),
    threadId: text("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").$type<FileKind>().notNull(),
    content: text("content").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("files_thread_idx").on(t.threadId),
    check("files_kind", sql`${t.kind} in (${sql.raw(FILE_KINDS.map((k) => `'${k}'`).join(", "))})`),
  ],
);
