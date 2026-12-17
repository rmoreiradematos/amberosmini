import { and, asc, eq } from "drizzle-orm";
import { db } from "../../db/client";
import { inboxItems, type InboxModule, type InboxStatus } from "./schema";

const id = () => crypto.randomUUID();

export type InboxItem = {
  id: string;
  title: string;
  module: InboxModule;
  recordId: string;
  status: InboxStatus;
  owner: string | null;
  createdAt: string;
  updatedAt: string;
};

export type RaiseInput = {
  title: string;
  module: InboxModule;
  recordId: string;
  owner?: string | null;
};

type Executor = Pick<ReturnType<typeof db>, "insert" | "select" | "update">;

function hydrate(row: typeof inboxItems.$inferSelect): InboxItem {
  return {
    id: row.id,
    title: row.title,
    module: row.module,
    recordId: row.recordId,
    status: row.status,
    owner: row.owner ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Raises one inbox item for a record. Idempotent on (module, recordId): a
 * second raise for the same record returns the existing row.
 */
export async function raise(input: RaiseInput, executor: Executor = db()): Promise<InboxItem> {
  const now = new Date();
  const row = {
    id: id(),
    title: input.title,
    module: input.module,
    recordId: input.recordId,
    status: "new" as const,
    owner: input.owner ?? null,
    createdAt: now,
    updatedAt: now,
  };
  await executor.insert(inboxItems).values(row).onConflictDoNothing({ target: [inboxItems.module, inboxItems.recordId] });

  const [existing] = await executor
    .select()
    .from(inboxItems)
    .where(and(eq(inboxItems.module, input.module), eq(inboxItems.recordId, input.recordId)));
  if (!existing) throw new Error("inbox item was not saved");
  return hydrate(existing);
}

/** Items grouped by status for the /inbox list. */
export async function listGrouped(): Promise<Record<InboxStatus, InboxItem[]>> {
  const rows = await db().select().from(inboxItems).orderBy(asc(inboxItems.createdAt));
  const grouped: Record<InboxStatus, InboxItem[]> = { new: [], in_progress: [], done: [] };
  for (const row of rows) {
    grouped[row.status].push(hydrate(row));
  }
  return grouped;
}

/**
 * Resolves an item by marking it done. Idempotent: already-done items are
 * returned unchanged.
 */
export async function markDone(itemId: string): Promise<InboxItem> {
  const [row] = await db().select().from(inboxItems).where(eq(inboxItems.id, itemId));
  if (!row) throw Object.assign(new Error("inbox item not found"), { status: 404 });
  if (row.status === "done") return hydrate(row);

  const now = new Date();
  await db().update(inboxItems).set({ status: "done", updatedAt: now }).where(eq(inboxItems.id, itemId));
  return hydrate({ ...row, status: "done", updatedAt: now });
}
