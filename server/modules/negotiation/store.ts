import { asc, desc, eq, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { INNGEST_REQUIRED_MESSAGE, inngestWorkflowAvailable, sendEvent } from "../../inngest/client";
import type { BaselineLine, Offer } from "./offer";
import type { SupplierId } from "./personas";
import { negotiationMessages, negotiationOffers, negotiations, type NegotiationStatus, type Speaker } from "./schema";

const id = () => crypto.randomUUID();

export type NegotiationSummary = {
  id: string;
  status: NegotiationStatus;
  guidanceNote: string;
  quotationId: string | null;
  createdAt: string;
  updatedAt: string;
  bestOffer: BestOffer | null;
};

export type TranscriptEntry = {
  id: string;
  speaker: Speaker;
  supplierId: string | null;
  body: string;
  seq: number;
  createdAt: string;
  offer?: Offer;
};

export type BestOffer = {
  supplierId: string;
  total: number;
  offer: Offer;
};

export type NegotiationDetail = NegotiationSummary & {
  baseline: BaselineLine[];
  messages: TranscriptEntry[];
  offers: Array<{
    id: string;
    supplierId: string;
    speaker: "brand" | "supplier";
    round: number;
    offer: Offer;
    seq: number;
    createdAt: string;
  }>;
  transcriptBySupplier: Record<string, TranscriptEntry[]>;
  /**
   * True only while the Inngest run is in (or at) `wait-capacity-change` after
   * round 1. Events emitted earlier do not match that wait — the UI must not
   * invite a capacity click outside this window.
   */
  awaitingCapacityChange: boolean;
};

/** Matches the workflow's post-round-1 wait window (ADR-003). */
export function computeAwaitingCapacityChange(opts: {
  status: NegotiationStatus;
  offers: Array<{ round: number; speaker: "brand" | "supplier" }>;
  messages: Array<{ speaker: Speaker; body: string }>;
}): boolean {
  if (opts.status !== "running") return false;
  const round1BrandDone = opts.offers.some((o) => o.round === 1 && o.speaker === "brand");
  if (!round1BrandDone) return false;
  if (opts.offers.some((o) => o.round >= 2)) return false;
  if (opts.messages.some((m) => m.speaker === "system" && /curveball/i.test(m.body))) return false;
  return true;
}

export function offerTotal(offer: Offer): number {
  return offer.lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0);
}

/** Lowest total among the latest supplier offer per supplier. */
export function computeBestOffer(
  rows: Array<{ supplierId: string; speaker: "brand" | "supplier"; offer: Offer; seq: number }>,
): BestOffer | null {
  const latest = new Map<string, Offer>();
  for (const row of [...rows].sort((a, b) => a.seq - b.seq)) {
    if (row.speaker !== "supplier") continue;
    latest.set(row.supplierId, row.offer);
  }
  let best: BestOffer | null = null;
  for (const [supplierId, offer] of latest) {
    const total = offerTotal(offer);
    if (!best || total < best.total) best = { supplierId, total, offer };
  }
  return best;
}

async function nextSeq(negotiationId: string): Promise<number> {
  const [msg] = await db()
    .select({ m: sql<number>`coalesce(max(${negotiationMessages.seq}), 0)` })
    .from(negotiationMessages)
    .where(eq(negotiationMessages.negotiationId, negotiationId));
  const [off] = await db()
    .select({ o: sql<number>`coalesce(max(${negotiationOffers.seq}), 0)` })
    .from(negotiationOffers)
    .where(eq(negotiationOffers.negotiationId, negotiationId));
  return Math.max(Number(msg?.m ?? 0), Number(off?.o ?? 0)) + 1;
}

/**
 * Creates a negotiation row and (by default) emits `negotiation/started` so the
 * Inngest workflow can run durable agent turns. Tests pass `emit: false` and
 * drive the function with `@inngest/test` instead of the dev server.
 */
export async function create(opts: {
  baseline: BaselineLine[];
  guidanceNote?: string;
  quotationId?: string | null;
  /** When false, only persist — the caller runs the workflow (tests). Default true. */
  emit?: boolean;
}): Promise<NegotiationSummary> {
  if (!opts.baseline.length) throw new Error("baseline must include at least one line");
  if (opts.emit !== false && !inngestWorkflowAvailable()) {
    throw Object.assign(new Error(INNGEST_REQUIRED_MESSAGE), { status: 503 });
  }
  const negotiationId = id();
  const now = new Date();
  await db().insert(negotiations).values({
    id: negotiationId,
    status: "pending",
    guidanceNote: opts.guidanceNote?.trim() ?? "",
    baseline: opts.baseline,
    quotationId: opts.quotationId ?? null,
    createdAt: now,
    updatedAt: now,
  });
  if (opts.emit !== false) {
    // Await the emit: swallowing a failed send would leave the row forever
    // `pending` with no workflow. Tests pass `emit: false` and drive Inngest
    // themselves via @inngest/test.
    try {
      await sendEvent({ name: "negotiation/started", data: { negotiationId } });
    } catch (e) {
      await setStatus(negotiationId, "failed");
      await appendMessage({
        negotiationId,
        speaker: "system",
        body: `Failed to start workflow: ${(e as Error).message}`,
      });
      throw e;
    }
  }
  return (await summary(negotiationId))!;
}

export async function setStatus(negotiationId: string, status: NegotiationStatus): Promise<void> {
  await db()
    .update(negotiations)
    .set({ status, updatedAt: new Date() })
    .where(eq(negotiations.id, negotiationId));
}

/**
 * Locks the negotiation row inside an open transaction for PO conversion
 * (ADR-006). Returns null when the id is missing.
 */
export async function lockRow(
  negotiationId: string,
  tx: Pick<ReturnType<typeof db>, "execute">,
): Promise<{ id: string; status: NegotiationStatus; guidanceNote: string } | null> {
  const result = await tx.execute(sql`
    select id, status, guidance_note as "guidanceNote"
    from negotiation.negotiations
    where id = ${negotiationId}
    for update
  `);
  // PGlite returns `{ rows }`; postgres-js (drizzle) returns the row array itself.
  type Locked = { id: string; status: NegotiationStatus; guidanceNote: string };
  const rows = (Array.isArray(result) ? result : (result as { rows: Locked[] }).rows) as Locked[];
  return rows[0] ?? null;
}

/** Marks a negotiation converted inside the caller's transaction. */
export async function markConverted(
  negotiationId: string,
  tx: Pick<ReturnType<typeof db>, "update">,
): Promise<void> {
  await tx
    .update(negotiations)
    .set({ status: "converted", updatedAt: new Date() })
    .where(eq(negotiations.id, negotiationId));
}

/**
 * Latest supplier offer per supplier for scoring / conversion.
 * When speaker rows share a supplier, the highest seq wins.
 */
export function latestSupplierOffers(
  offers: Array<{ supplierId: string; speaker: "brand" | "supplier"; offer: Offer; seq: number }>,
): Offer[] {
  const latest = new Map<string, { offer: Offer; seq: number }>();
  for (const row of offers) {
    if (row.speaker !== "supplier") continue;
    const prev = latest.get(row.supplierId);
    if (!prev || row.seq > prev.seq) latest.set(row.supplierId, { offer: row.offer, seq: row.seq });
  }
  return [...latest.values()].map((v) => v.offer);
}

/** Offer rows for conversion, read through the caller's transaction after lockRow. */
export async function listOfferRows(
  negotiationId: string,
  tx: Pick<ReturnType<typeof db>, "select">,
): Promise<Array<{ supplierId: string; speaker: "brand" | "supplier"; offer: Offer; seq: number }>> {
  const rows = await tx
    .select({
      supplierId: negotiationOffers.supplierId,
      speaker: negotiationOffers.speaker,
      offer: negotiationOffers.offer,
      seq: negotiationOffers.seq,
    })
    .from(negotiationOffers)
    .where(eq(negotiationOffers.negotiationId, negotiationId))
    .orderBy(asc(negotiationOffers.seq));
  return rows;
}

/**
 * Emits `negotiation/capacity-changed` so a running workflow can re-evaluate
 * without restarting (ADR-003). The UI and HTTP route both go through this.
 */
export async function reportCapacityChange(opts: {
  negotiationId: string;
  supplierId: SupplierId;
  fulfilmentPct: number;
}): Promise<{ ok: true; negotiationId: string }> {
  const row = await load(opts.negotiationId);
  if (!row) {
    const err = new Error("negotiation not found") as Error & { status?: number };
    err.status = 404;
    throw err;
  }
  if (!inngestWorkflowAvailable()) throw Object.assign(new Error(INNGEST_REQUIRED_MESSAGE), { status: 503 });
  await sendEvent({
    name: "negotiation/capacity-changed",
    data: {
      negotiationId: opts.negotiationId,
      supplierId: opts.supplierId,
      fulfilmentPct: opts.fulfilmentPct,
    },
  });
  return { ok: true, negotiationId: opts.negotiationId };
}

export async function load(negotiationId: string) {
  const [row] = await db().select().from(negotiations).where(eq(negotiations.id, negotiationId));
  return row ?? null;
}

export async function appendMessage(opts: {
  negotiationId: string;
  speaker: Speaker;
  body: string;
  supplierId?: string | null;
}): Promise<void> {
  const seq = await nextSeq(opts.negotiationId);
  await db().insert(negotiationMessages).values({
    id: id(),
    negotiationId: opts.negotiationId,
    supplierId: opts.supplierId ?? null,
    speaker: opts.speaker,
    body: opts.body,
    seq,
  });
  await db().update(negotiations).set({ updatedAt: new Date() }).where(eq(negotiations.id, opts.negotiationId));
}

export async function appendOffer(opts: {
  negotiationId: string;
  supplierId: string;
  speaker: "brand" | "supplier";
  round: number;
  offer: Offer;
  message?: string;
}): Promise<void> {
  const seq = await nextSeq(opts.negotiationId);
  await db().insert(negotiationOffers).values({
    id: id(),
    negotiationId: opts.negotiationId,
    supplierId: opts.supplierId,
    speaker: opts.speaker,
    round: opts.round,
    offer: opts.offer,
    seq,
  });
  const body =
    opts.message?.trim() ||
    opts.offer.message?.trim() ||
    `${opts.speaker === "brand" ? "Brand" : "Supplier"} offer for ${opts.supplierId} (round ${opts.round})`;
  await db().insert(negotiationMessages).values({
    id: id(),
    negotiationId: opts.negotiationId,
    supplierId: opts.supplierId,
    speaker: opts.speaker,
    body,
    seq: seq + 1,
  });
  await db().update(negotiations).set({ updatedAt: new Date() }).where(eq(negotiations.id, opts.negotiationId));
}

async function summary(negotiationId: string): Promise<NegotiationSummary | null> {
  const [row] = await db().select().from(negotiations).where(eq(negotiations.id, negotiationId));
  if (!row) return null;
  const offerRows = await db()
    .select()
    .from(negotiationOffers)
    .where(eq(negotiationOffers.negotiationId, negotiationId))
    .orderBy(asc(negotiationOffers.seq));
  return {
    id: row.id,
    status: row.status,
    guidanceNote: row.guidanceNote,
    quotationId: row.quotationId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    bestOffer: computeBestOffer(offerRows),
  };
}

export async function list(): Promise<NegotiationSummary[]> {
  const rows = await db().select().from(negotiations).orderBy(desc(negotiations.createdAt));
  const out: NegotiationSummary[] = [];
  for (const row of rows) {
    const s = await summary(row.id);
    if (s) out.push(s);
  }
  return out;
}

export async function get(negotiationId: string): Promise<NegotiationDetail | null> {
  const [row] = await db().select().from(negotiations).where(eq(negotiations.id, negotiationId));
  if (!row) return null;

  const msgRows = await db()
    .select()
    .from(negotiationMessages)
    .where(eq(negotiationMessages.negotiationId, negotiationId))
    .orderBy(asc(negotiationMessages.seq));
  const offerRows = await db()
    .select()
    .from(negotiationOffers)
    .where(eq(negotiationOffers.negotiationId, negotiationId))
    .orderBy(asc(negotiationOffers.seq));

  // Pair a transcript line with the offer written just before it when they share a turn.
  const messageEntries: TranscriptEntry[] = msgRows.map((m) => {
    const paired = offerRows.find((o) => o.seq === m.seq - 1 && o.supplierId === m.supplierId && o.speaker === m.speaker);
    return {
      id: m.id,
      speaker: m.speaker,
      supplierId: m.supplierId,
      body: m.body,
      seq: m.seq,
      createdAt: m.createdAt.toISOString(),
      ...(paired ? { offer: paired.offer } : {}),
    };
  });

  const transcriptBySupplier: Record<string, TranscriptEntry[]> = {};
  for (const entry of messageEntries) {
    if (!entry.supplierId) continue;
    (transcriptBySupplier[entry.supplierId] ??= []).push(entry);
  }

  const offers = offerRows.map((o) => ({
    id: o.id,
    supplierId: o.supplierId,
    speaker: o.speaker,
    round: o.round,
    offer: o.offer,
    seq: o.seq,
    createdAt: o.createdAt.toISOString(),
  }));

  return {
    id: row.id,
    status: row.status,
    guidanceNote: row.guidanceNote,
    quotationId: row.quotationId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    baseline: row.baseline,
    bestOffer: computeBestOffer(offerRows),
    messages: messageEntries,
    offers,
    transcriptBySupplier,
    awaitingCapacityChange: computeAwaitingCapacityChange({
      status: row.status,
      offers,
      messages: messageEntries,
    }),
  };
}
