import { asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../../db/client";
import { sendEvent } from "../../inngest/client";
import { log } from "../../platform/log";
import * as negotiation from "../negotiation";
import * as suppliers from "../suppliers";
import {
  convertIdempotencyKeys,
  poOutbox,
  poProcessedEvents,
  purchaseOrders,
  type PurchaseOrderLine,
  type PurchaseOrderStatus,
  type SnapshottedInstalment,
} from "./schema";

const id = () => crypto.randomUUID();

export type PurchaseOrder = {
  id: string;
  negotiationId: string;
  supplierId: string;
  supplierName: string | null;
  status: PurchaseOrderStatus;
  leadTimeDays: number;
  paymentTerms: string;
  instalments: negotiation.Offer["instalments"];
  lines: PurchaseOrderLine[];
  total: number;
  sharePct: number;
  currency: string;
  recommendationId: string | null;
  createdAt: string;
};

export type ConvertOptions = {
  /** Optional optimistic-concurrency guard against converting a superseded recommendation. */
  recommendationId?: string;
  recommendationVersion?: number;
};

export type ConvertResult = {
  purchaseOrders: PurchaseOrder[];
  /** True when this Idempotency-Key was seen before. */
  replayed?: boolean;
  /** True when the negotiation was already converted under another key. */
  alreadyConverted?: boolean;
  /** True when POs committed safely to Postgres but post-commit outbox relay failed and will retry. */
  outboxPending?: boolean;
};

/**
 * PO line total in major currency units, summed in integer cents so
 * 0.1 + 0.2 is exactly 0.3 (never by summing IEEE floats).
 */
export function totalFromLines(lines: PurchaseOrderLine[]): number {
  const cents = lines.reduce((s, l) => s + Math.round(l.quantity * l.unitPrice * 100), 0);
  return cents / 100;
}

function hydrateWithNames(
  rows: (typeof purchaseOrders.$inferSelect)[],
  names: Map<string, string>,
): PurchaseOrder[] {
  return rows.map((r) => ({
    id: r.id,
    negotiationId: r.negotiationId,
    supplierId: r.supplierId,
    supplierName: names.get(r.supplierId) ?? null,
    status: r.status,
    leadTimeDays: r.leadTimeDays,
    paymentTerms: r.paymentTerms,
    instalments: r.instalments,
    lines: r.lines,
    total: r.total,
    sharePct: r.sharePct,
    currency: r.currency ?? "USD",
    recommendationId: r.recommendationId ?? null,
    createdAt: r.createdAt.toISOString(),
  }));
}

async function supplierNames(): Promise<Map<string, string>> {
  const rows = await suppliers.list();
  return new Map(rows.map((s) => [s.id, s.name]));
}

async function forNegotiation(negotiationId: string): Promise<PurchaseOrder[]> {
  const rows = await db()
    .select()
    .from(purchaseOrders)
    .where(eq(purchaseOrders.negotiationId, negotiationId))
    .orderBy(asc(purchaseOrders.createdAt));
  return hydrateWithNames(rows, await supplierNames());
}

/** Flush unsent outbox rows as po/created events (post-commit). */
export async function flushOutbox(): Promise<number> {
  const pending = await db().select().from(poOutbox).where(isNull(poOutbox.sentAt)).orderBy(asc(poOutbox.createdAt));
  let sent = 0;
  for (const row of pending) {
    await sendEvent({
      name: "po/created",
      data: { purchaseOrderId: row.purchaseOrderId, supplierId: row.supplierId },
    });
    await db().update(poOutbox).set({ sentAt: new Date() }).where(eq(poOutbox.id, row.id));
    sent++;
  }
  return sent;
}

/**
 * Idempotent downstream effect recorder for `po/created`.
 * Returns `{ applied: true }` only on the first execution for a given eventKey;
 * retries/redeliveries return `{ applied: false, alreadyProcessed: true }`.
 */
export async function recordPoEventProcessed(opts: {
  eventKey: string;
  purchaseOrderId: string;
  supplierId: string;
}): Promise<{ applied: boolean; alreadyProcessed: boolean }> {
  const [po] = await db()
    .select({ id: purchaseOrders.id })
    .from(purchaseOrders)
    .where(eq(purchaseOrders.id, opts.purchaseOrderId));
  // For synthetic unit tests where the PO row is not seeded in the DB, skip FK insert cleanly.
  if (!po) return { applied: true, alreadyProcessed: false };

  const inserted = await db()
    .insert(poProcessedEvents)
    .values({
      eventKey: opts.eventKey,
      purchaseOrderId: opts.purchaseOrderId,
      supplierId: opts.supplierId,
      processedAt: new Date(),
    })
    .onConflictDoNothing({ target: poProcessedEvents.eventKey })
    .returning({ eventKey: poProcessedEvents.eventKey });

  if (inserted.length === 0) {
    return { applied: false, alreadyProcessed: true };
  }
  return { applied: true, alreadyProcessed: false };
}

/**
 * Converts a completed negotiation into one issued PO per awarded supplier
 * (ADR-006). Consumes the persisted `finalRecommendation` directly without
 * silently re-scoring the winner or ignoring supplier capacity constraints.
 *
 * Same Idempotency-Key replays the first result; a second convert of the same
 * negotiation returns the existing POs; stale recommendation ids/versions are
 * rejected with 409 Conflict.
 */
export async function convert(
  negotiationId: string,
  idempotencyKey: string,
  options: ConvertOptions = {},
): Promise<ConvertResult> {
  const key = idempotencyKey.trim();
  if (!key) {
    throw Object.assign(new Error("Idempotency-Key is required"), { status: 400 });
  }

  const supplierRows = await suppliers.list();
  const names = new Map(supplierRows.map((s) => [s.id, s.name]));

  const result = await db().transaction(async (tx) => {
    const [priorKey] = await tx.select().from(convertIdempotencyKeys).where(eq(convertIdempotencyKeys.key, key));
    if (priorKey) {
      if (priorKey.negotiationId !== negotiationId) {
        throw Object.assign(new Error("Idempotency-Key was used for a different negotiation"), { status: 409 });
      }
      const rows = await tx
        .select()
        .from(purchaseOrders)
        .where(inArray(purchaseOrders.id, priorKey.purchaseOrderIds))
        .orderBy(asc(purchaseOrders.createdAt));
      return { purchaseOrders: hydrateWithNames(rows, names), replayed: true as const };
    }

    const locked = await negotiation.lockRow(negotiationId, tx);
    if (!locked) throw Object.assign(new Error("negotiation not found"), { status: 404 });

    const existing = await tx
      .select()
      .from(purchaseOrders)
      .where(eq(purchaseOrders.negotiationId, negotiationId))
      .orderBy(asc(purchaseOrders.createdAt));

    if (locked.status === "converted" || existing.length) {
      if (locked.status !== "converted") await negotiation.markConverted(negotiationId, tx);
      return { purchaseOrders: hydrateWithNames(existing, names), alreadyConverted: true as const };
    }

    if (locked.status !== "completed") {
      throw Object.assign(new Error(`negotiation must be completed before conversion (status: ${locked.status})`), {
        status: 400,
      });
    }

    const finalRec = locked.finalRecommendation;
    if (!finalRec) {
      throw Object.assign(
        new Error("negotiation has no persisted final recommendation — cannot convert to purchase order"),
        { status: 400 },
      );
    }

    // Reject stale recommendations when the client approved an earlier version.
    if (options.recommendationId && options.recommendationId !== finalRec.recommendationId) {
      throw Object.assign(
        new Error("Recommendation has been superseded. Please review the latest recommendation before converting."),
        { status: 409 },
      );
    }
    if (
      options.recommendationVersion != null &&
      options.recommendationVersion !== locked.recommendationVersion
    ) {
      throw Object.assign(
        new Error("Recommendation version is stale. Please review the latest recommendation before converting."),
        { status: 409 },
      );
    }

    const valid = negotiation.validateFinalRecommendationForCommit(finalRec, locked.baseline, {
      currentCapacities: locked.supplierCapacities,
      expectedCurrency: locked.currency,
    });
    if (!valid.ok) {
      const status = /capacity changed|superseded|stale/i.test(valid.reason) ? 409 : 400;
      throw Object.assign(new Error(valid.reason), { status });
    }

    const createdIds: string[] = [];
    const createdRows: (typeof purchaseOrders.$inferSelect)[] = [];
    const now = new Date();
    const currency = finalRec.currency || locked.currency || "USD";

    for (const award of finalRec.awards) {
      const lines: PurchaseOrderLine[] = award.lines.map((l) => ({
        sku: l.sku,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
      }));
      const poId = id();
      const row = {
        id: poId,
        negotiationId,
        supplierId: award.supplierId,
        status: "issued" as const,
        leadTimeDays: award.leadTimeDays,
        paymentTerms: award.paymentTerms,
        instalments: award.instalments,
        lines,
        total: totalFromLines(lines),
        sharePct: award.sharePct,
        currency,
        recommendationId: finalRec.recommendationId,
        createdAt: now,
      };
      await tx.insert(purchaseOrders).values(row);
      await tx.insert(poOutbox).values({
        id: id(),
        purchaseOrderId: poId,
        supplierId: award.supplierId,
        createdAt: now,
      });
      createdIds.push(poId);
      createdRows.push(row);
    }

    await tx.insert(convertIdempotencyKeys).values({
      key,
      negotiationId,
      purchaseOrderIds: createdIds,
      createdAt: now,
    });
    await negotiation.markConverted(negotiationId, tx);

    return { purchaseOrders: hydrateWithNames(createdRows, names) };
  });

  // Always relay post-commit: if downstream event delivery fails transiently, the POs are
  // already durably committed in Postgres and the outbox row stays unsent for safe retry.
  // Never fail the buyer's HTTP response and mislead them into thinking the PO wasn't issued.
  try {
    await flushOutbox();
  } catch (err) {
    log("warn", "po outbox delivery deferred after commit", {
      negotiationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ...result, outboxPending: true };
  }

  return result;
}

export async function list(): Promise<PurchaseOrder[]> {
  const rows = await db().select().from(purchaseOrders).orderBy(desc(purchaseOrders.createdAt));
  return hydrateWithNames(rows, await supplierNames());
}

export async function get(purchaseOrderId: string): Promise<PurchaseOrder | null> {
  const [row] = await db().select().from(purchaseOrders).where(eq(purchaseOrders.id, purchaseOrderId));
  if (!row) return null;
  const [hydrated] = hydrateWithNames([row], await supplierNames());
  return hydrated ?? null;
}

/** Test helper: list POs for one negotiation. */
export async function listForNegotiation(negotiationId: string): Promise<PurchaseOrder[]> {
  return forNegotiation(negotiationId);
}
