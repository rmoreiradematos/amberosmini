import { asc, desc, eq, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { sendEvent } from "../../inngest/client";
import { offerTotalMoney, type BaselineLine, type Offer } from "./offer";
import type { SupplierId } from "./personas";
import type { FinalRecommendation } from "./recommendation";
import { negotiationMessages, negotiationOffers, negotiations, type NegotiationStatus, type Speaker } from "./schema";

const id = () => crypto.randomUUID();

export type NegotiationSummary = {
  id: string;
  status: NegotiationStatus;
  guidanceNote: string;
  currency: string;
  quotationId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Lowest total among latest supplier offers (price-only indicator while running). */
  bestOffer: BestOffer | null;
  /** Persisted multi-criteria recommendation (single source of truth once completed). */
  finalRecommendation: FinalRecommendation | null;
  recommendationVersion: number;
  supplierCapacities: Record<string, number>;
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
  offers: Array<{ round: number; speaker: "brand" | "supplier"; supplierId?: string }>;
  messages: Array<{ speaker: Speaker; body: string }>;
}): boolean {
  if (opts.status !== "running") return false;
  const round1Suppliers = new Set(
    opts.offers.filter((o) => o.round === 1 && o.speaker === "supplier" && o.supplierId).map((o) => o.supplierId!),
  );
  const round1BrandTargets = new Set(
    opts.offers.filter((o) => o.round === 1 && o.speaker === "brand" && o.supplierId).map((o) => o.supplierId!),
  );
  const hasBrandCounter = opts.offers.some((o) => o.round === 1 && o.speaker === "brand");
  if (!hasBrandCounter) return false;
  // When all 3 suppliers opened in bilateral mode, wait until all 3 received their round-1 brand counter.
  // Keep compatibility when tests inject a single brand counter without supplierId metadata.
  if (round1Suppliers.size >= 3 && round1BrandTargets.size > 0 && round1BrandTargets.size < round1Suppliers.size) {
    return false;
  }
  if (opts.offers.some((o) => o.round >= 2)) return false;
  if (
    opts.messages.some(
      (m) =>
        m.speaker === "system" &&
        (/curveball/i.test(m.body) ||
          /continuing (?:directly )?to round 2 without/i.test(m.body) ||
          /capacity decision recorded/i.test(m.body)),
    )
  ) {
    return false;
  }
  return true;
}

export function offerTotal(offer: Offer): number {
  return offerTotalMoney(offer);
}

/**
 * Lowest total among the latest supplier offer per supplier.
 * Price-only indicator while a negotiation is running; never the final multi-criteria winner.
 */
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
  currency?: string;
  /** When false, only persist — the caller runs the workflow (tests). Default true. */
  emit?: boolean;
}): Promise<NegotiationSummary> {
  if (!opts.baseline.length) throw new Error("baseline must include at least one line");
  const negotiationId = id();
  const now = new Date();
  const currency = (opts.currency ?? "USD").trim().toUpperCase() || "USD";
  await db().insert(negotiations).values({
    id: negotiationId,
    status: "pending",
    guidanceNote: opts.guidanceNote?.trim() ?? "",
    baseline: opts.baseline,
    currency,
    supplierCapacities: { sup_1: 100, sup_2: 100, sup_3: 100 },
    finalRecommendation: null,
    recommendationVersion: 0,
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

/** Persists a supplier capacity update (e.g. Supplier 2 → 60%) on the negotiation row. */
export async function updateSupplierCapacity(
  negotiationId: string,
  supplierId: SupplierId,
  fulfilmentPct: number,
): Promise<Record<string, number>> {
  const row = await load(negotiationId);
  if (!row) throw new Error(`negotiation ${negotiationId} not found`);
  const clamped = Math.min(100, Math.max(0, Number(fulfilmentPct)));
  const next: Record<string, number> = {
    sup_1: 100,
    sup_2: 100,
    sup_3: 100,
    ...(row.supplierCapacities ?? {}),
    [supplierId]: clamped,
  };
  await db()
    .update(negotiations)
    .set({ supplierCapacities: next, updatedAt: new Date() })
    .where(eq(negotiations.id, negotiationId));
  return next;
}

/** Persists the authoritative FinalRecommendation and bumps recommendationVersion. */
export async function saveFinalRecommendation(
  negotiationId: string,
  recommendation: FinalRecommendation,
): Promise<FinalRecommendation> {
  const row = await load(negotiationId);
  if (!row) throw new Error(`negotiation ${negotiationId} not found`);
  const nextVersion = Math.max(recommendation.version, (row.recommendationVersion ?? 0) + 1);
  const stamped: FinalRecommendation = { ...recommendation, version: nextVersion };
  await db()
    .update(negotiations)
    .set({
      finalRecommendation: stamped,
      recommendationVersion: nextVersion,
      updatedAt: new Date(),
    })
    .where(eq(negotiations.id, negotiationId));
  return stamped;
}

export type LockedNegotiation = {
  id: string;
  status: NegotiationStatus;
  guidanceNote: string;
  baseline: BaselineLine[];
  currency: string;
  supplierCapacities: Record<string, number>;
  finalRecommendation: FinalRecommendation | null;
  recommendationVersion: number;
};

/**
 * Locks the negotiation row inside an open transaction for PO conversion
 * (ADR-006). Returns null when the id is missing.
 */
export async function lockRow(
  negotiationId: string,
  tx: Pick<ReturnType<typeof db>, "execute">,
): Promise<LockedNegotiation | null> {
  const result = await tx.execute(sql`
    select
      id,
      status,
      guidance_note as "guidanceNote",
      baseline,
      currency,
      supplier_capacities as "supplierCapacities",
      final_recommendation as "finalRecommendation",
      recommendation_version as "recommendationVersion"
    from negotiation.negotiations
    where id = ${negotiationId}
    for update
  `);
  // PGlite returns `{ rows }`; postgres-js (drizzle) returns the row array itself.
  const rows = (Array.isArray(result) ? result : (result as { rows: LockedNegotiation[] }).rows) as LockedNegotiation[];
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
 * Validates under a row lock that a negotiation is currently awaiting the post-Round-1
 * capacity decision, preventing invalid state transitions, stale/duplicate submissions,
 * and post-completion capacity drift.
 */
async function assertAwaitingCapacityDecisionLocked(
  negotiationId: string,
  tx: Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0],
): Promise<LockedNegotiation> {
  const locked = await lockRow(negotiationId, tx);
  if (!locked) {
    throw Object.assign(new Error("negotiation not found"), { status: 404 });
  }
  if (locked.status === "pending") {
    throw Object.assign(
      new Error("Negotiation has not completed Round 1 yet. Wait for Round 1 offers and counters before reporting a capacity change."),
      { status: 409 },
    );
  }
  if (locked.status === "completed") {
    throw Object.assign(
      new Error("Negotiation is already completed with a final recommendation. Capacity cannot be altered without recomputing a new negotiation."),
      { status: 409 },
    );
  }
  if (locked.status === "converted") {
    throw Object.assign(
      new Error("Negotiation has already been converted into Purchase Orders. Capacity changes are no longer permitted."),
      { status: 409 },
    );
  }
  if (locked.status === "failed") {
    throw Object.assign(
      new Error("Negotiation failed and cannot accept capacity changes."),
      { status: 409 },
    );
  }

  const offers = await tx
    .select({
      round: negotiationOffers.round,
      speaker: negotiationOffers.speaker,
      supplierId: negotiationOffers.supplierId,
    })
    .from(negotiationOffers)
    .where(eq(negotiationOffers.negotiationId, negotiationId));

  const messages = await tx
    .select({
      speaker: negotiationMessages.speaker,
      body: negotiationMessages.body,
    })
    .from(negotiationMessages)
    .where(eq(negotiationMessages.negotiationId, negotiationId));

  if (!computeAwaitingCapacityChange({ status: locked.status, offers, messages })) {
    throw Object.assign(
      new Error("Negotiation is not currently awaiting a post-Round 1 capacity decision (duplicate or stale event)."),
      { status: 409 },
    );
  }

  return locked;
}

/**
 * Emits `negotiation/capacity-changed` so a running workflow at the post-Round-1
 * checkpoint re-evaluates without restarting (ADR-003). Enforces strict backend
 * state-transition validation under a row lock.
 */
export async function reportCapacityChange(opts: {
  negotiationId: string;
  supplierId: SupplierId;
  fulfilmentPct: number;
}): Promise<{ ok: true; negotiationId: string }> {
  const clamped = Math.min(100, Math.max(0, Number(opts.fulfilmentPct)));

  await db().transaction(async (tx) => {
    const locked = await assertAwaitingCapacityDecisionLocked(opts.negotiationId, tx);
    const next: Record<string, number> = {
      sup_1: 100,
      sup_2: 100,
      sup_3: 100,
      ...(locked.supplierCapacities ?? {}),
      [opts.supplierId]: clamped,
    };
    const now = new Date();
    await tx
      .update(negotiations)
      .set({ supplierCapacities: next, updatedAt: now })
      .where(eq(negotiations.id, opts.negotiationId));

    const [msgMax] = await tx
      .select({ m: sql<number>`coalesce(max(${negotiationMessages.seq}), 0)` })
      .from(negotiationMessages)
      .where(eq(negotiationMessages.negotiationId, opts.negotiationId));
    const [offMax] = await tx
      .select({ o: sql<number>`coalesce(max(${negotiationOffers.seq}), 0)` })
      .from(negotiationOffers)
      .where(eq(negotiationOffers.negotiationId, opts.negotiationId));
    const seq = Math.max(Number(msgMax?.m ?? 0), Number(offMax?.o ?? 0)) + 1;

    await tx.insert(negotiationMessages).values({
      id: id(),
      negotiationId: opts.negotiationId,
      supplierId: opts.supplierId,
      speaker: "system",
      body: `Capacity decision recorded: ${opts.supplierId} limited to ${clamped}%. Resuming Round 2 re-evaluation.`,
      seq,
    });
  });

  await sendEvent({
    name: "negotiation/capacity-changed",
    data: {
      negotiationId: opts.negotiationId,
      action: "capacity-change",
      supplierId: opts.supplierId,
      fulfilmentPct: clamped,
    },
  });
  return { ok: true, negotiationId: opts.negotiationId };
}

/**
 * Resumes a running negotiation at the post-Round-1 checkpoint immediately
 * without applying any capacity change (so buyers don't wait for the 10m timeout).
 */
export async function continueWithoutCapacityChange(
  negotiationId: string,
): Promise<{ ok: true; negotiationId: string }> {
  await db().transaction(async (tx) => {
    await assertAwaitingCapacityDecisionLocked(negotiationId, tx);
    const [msgMax] = await tx
      .select({ m: sql<number>`coalesce(max(${negotiationMessages.seq}), 0)` })
      .from(negotiationMessages)
      .where(eq(negotiationMessages.negotiationId, negotiationId));
    const [offMax] = await tx
      .select({ o: sql<number>`coalesce(max(${negotiationOffers.seq}), 0)` })
      .from(negotiationOffers)
      .where(eq(negotiationOffers.negotiationId, negotiationId));
    const seq = Math.max(Number(msgMax?.m ?? 0), Number(offMax?.o ?? 0)) + 1;

    await tx.insert(negotiationMessages).values({
      id: id(),
      negotiationId,
      supplierId: null,
      speaker: "system",
      body: "Capacity decision recorded: continuing to Round 2 without capacity changes.",
      seq,
    });
    await tx.update(negotiations).set({ updatedAt: new Date() }).where(eq(negotiations.id, negotiationId));
  });

  await sendEvent({
    name: "negotiation/capacity-changed",
    data: {
      negotiationId,
      action: "continue",
    },
  });
  return { ok: true, negotiationId };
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
    currency: row.currency ?? "USD",
    quotationId: row.quotationId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    bestOffer: computeBestOffer(offerRows),
    finalRecommendation: row.finalRecommendation ?? null,
    recommendationVersion: row.recommendationVersion ?? 0,
    supplierCapacities: row.supplierCapacities ?? { sup_1: 100, sup_2: 100, sup_3: 100 },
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
    currency: row.currency ?? "USD",
    quotationId: row.quotationId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    baseline: row.baseline,
    bestOffer: computeBestOffer(offerRows),
    finalRecommendation: row.finalRecommendation ?? null,
    recommendationVersion: row.recommendationVersion ?? 0,
    supplierCapacities: row.supplierCapacities ?? { sup_1: 100, sup_2: 100, sup_3: 100 },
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
