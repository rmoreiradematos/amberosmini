import { and, asc, desc, eq, gte, inArray, isNull } from "drizzle-orm";
import { db } from "../../db/client";
import { sendEvent } from "../../inngest/client";
import * as inbox from "../inbox";
import * as negotiation from "../negotiation";
import * as suppliers from "../suppliers";
import {
  convertIdempotencyKeys,
  poOutbox,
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
  createdAt: string;
};

export type ConvertResult = {
  purchaseOrders: PurchaseOrder[];
  /** True when this Idempotency-Key was seen before. */
  replayed?: boolean;
  /** True when the negotiation was already converted under another key. */
  alreadyConverted?: boolean;
};

/**
 * PO line total in major currency units, summed in integer cents so
 * 0.1 + 0.2 is exactly 0.3 (never by summing IEEE floats).
 */
export function totalFromLines(lines: PurchaseOrderLine[]): number {
  const cents = lines.reduce((s, l) => s + Math.round(l.quantity * l.unitPrice * 100), 0);
  return cents / 100;
}

/** Scale offer quantities by the award share (split awards). */
function snapshotLines(offer: negotiation.Offer, sharePct: number): PurchaseOrderLine[] {
  const scale = sharePct / 100;
  return offer.lines.map((l) => ({
    sku: l.sku,
    quantity: Math.max(1, Math.round(l.quantity * scale)),
    unitPrice: l.unitPrice,
  }));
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
async function flushOutbox(): Promise<void> {
  const pending = await db().select().from(poOutbox).where(isNull(poOutbox.sentAt)).orderBy(asc(poOutbox.createdAt));
  for (const row of pending) {
    await sendEvent({
      name: "po/created",
      data: { purchaseOrderId: row.purchaseOrderId, supplierId: row.supplierId },
    });
    await db().update(poOutbox).set({ sentAt: new Date() }).where(eq(poOutbox.id, row.id));
  }
}

/**
 * Converts a completed negotiation into one issued PO per awarded supplier
 * (ADR-006). Same Idempotency-Key replays the first result; a second convert
 * of the same negotiation returns the existing POs.
 *
 * Supplier metadata is loaded before the transaction so the locked path never
 * calls `db()` (PGlite deadlocks when a second query waits on the open tx).
 */
export async function convert(negotiationId: string, idempotencyKey: string): Promise<ConvertResult> {
  const key = idempotencyKey.trim();
  if (!key) {
    throw Object.assign(new Error("Idempotency-Key is required"), { status: 400 });
  }

  const supplierRows = await suppliers.list();
  const names = new Map(supplierRows.map((s) => [s.id, s.name]));
  const quality = new Map(supplierRows.map((s) => [s.id, s.quality]));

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

    const offerRows = await negotiation.listOfferRows(negotiationId, tx);
    const latest = negotiation.latestSupplierOffers(offerRows);
    if (!latest.length) {
      throw Object.assign(new Error("negotiation has no supplier offers to convert"), { status: 400 });
    }

    const recommendation = negotiation.recommend({
      guidanceNote: locked.guidanceNote,
      candidates: latest.map((offer) => ({
        offer,
        quality: quality.get(offer.supplierId) ?? 4,
        fulfilmentPct: 100,
      })),
    });

    if (!recommendation.awards.length) {
      throw Object.assign(new Error("recommendation produced no awards"), { status: 400 });
    }

    const createdIds: string[] = [];
    const createdRows: (typeof purchaseOrders.$inferSelect)[] = [];
    const now = new Date();

    for (const award of recommendation.awards) {
      const lines = snapshotLines(award.offer, award.sharePct);
      const poId = id();
      const row = {
        id: poId,
        negotiationId,
        supplierId: award.supplierId,
        status: "issued" as const,
        leadTimeDays: award.offer.leadTimeDays,
        paymentTerms: award.offer.paymentTerms,
        instalments: award.offer.instalments,
        lines,
        total: totalFromLines(lines),
        sharePct: award.sharePct,
        createdAt: now,
      };
      await tx.insert(purchaseOrders).values(row);
      await tx.insert(poOutbox).values({
        id: id(),
        purchaseOrderId: poId,
        supplierId: award.supplierId,
        createdAt: now,
      });
      await inbox.raise({ title: "Order issued", module: "orders", recordId: poId }, tx);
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

  // Always relay: a crash after commit leaves unsent outbox rows; replay /
  // alreadyConverted retries are the only path that drains them (ADR-006).
  await flushOutbox();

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

/** Issued POs created on or after `since` (inclusive), newest first. */
export async function listIssuedSince(since: Date): Promise<PurchaseOrder[]> {
  const rows = await db()
    .select()
    .from(purchaseOrders)
    .where(and(eq(purchaseOrders.status, "issued"), gte(purchaseOrders.createdAt, since)))
    .orderBy(desc(purchaseOrders.createdAt));
  return hydrateWithNames(rows, await supplierNames());
}

export type CreateIssuedInput = {
  negotiationId: string;
  supplierId: string;
  leadTimeDays: number;
  paymentTerms: string;
  instalments: SnapshottedInstalment[];
  sharePct?: number;
  lines: PurchaseOrderLine[];
  /** Optional fixed id (tests). */
  id?: string;
  createdAt?: Date;
};

/**
 * Seeds an already-issued PO for CoS/⌘K tests. Convert-to-PO (ADR-006) owns
 * the transactional path; this helper only mints rows for assistant coverage.
 */
export async function createIssued(input: CreateIssuedInput): Promise<PurchaseOrder> {
  const poId = input.id ?? id();
  const createdAt = input.createdAt ?? new Date();
  const sharePct = input.sharePct ?? 100;
  const total = totalFromLines(input.lines);
  await db().insert(purchaseOrders).values({
    id: poId,
    negotiationId: input.negotiationId,
    supplierId: input.supplierId,
    status: "issued",
    leadTimeDays: input.leadTimeDays,
    paymentTerms: input.paymentTerms,
    instalments: input.instalments,
    lines: input.lines,
    total,
    sharePct,
    createdAt,
  });
  const po = await get(poId);
  if (!po) throw new Error("Purchase order was not saved.");
  return po;
}

/** Start of the current ISO week (Monday 00:00 UTC). */
export function startOfUtcWeek(now = new Date()): Date {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = d.getUTCDay(); // 0 Sun … 6 Sat
  const offset = day === 0 ? 6 : day - 1;
  d.setUTCDate(d.getUTCDate() - offset);
  return d;
}
