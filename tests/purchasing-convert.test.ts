import { InngestTestEngine } from "@inngest/test";
import { beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { createApp } from "../server/app";
import { db } from "../server/db/client";
import { setSendEvent } from "../server/inngest/client";
import { onPoCreated } from "../server/inngest/purchasing";
import {
  appendOffer,
  buildFinalRecommendation,
  create,
  get,
  saveFinalRecommendation,
  setStatus,
  updateSupplierCapacity,
  type BaselineLine,
  type Offer,
} from "../server/modules/negotiation";
import * as purchasing from "../server/modules/purchasing";
import { freshDb } from "./helpers";

/**
 * Stage 6 + P0/P1 compliance: convert a completed negotiation into one PO per
 * awarded supplier directly from the persisted FinalRecommendation, idempotently,
 * with exact quantity conservation, capacity preservation, stale-recommendation
 * rejection, and idempotent po/created downstream consumption.
 */

const baseline: BaselineLine[] = [
  { sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: 7 },
  { sku: "OPP017-LGR-28-28", quantity: 1000, unitPrice: 45 },
];

function offer(
  supplierId: string,
  over: Partial<Offer> & { unitPriceMult?: number; baseLines?: BaselineLine[] } = {},
): Offer {
  const src = over.baseLines ?? baseline;
  return {
    supplierId,
    leadTimeDays: over.leadTimeDays ?? 50,
    paymentTerms: over.paymentTerms ?? "33/33/33",
    instalments: over.instalments ?? [
      { pct: 33.34, when: "order" },
      { pct: 33.33, when: "production" },
      { pct: 33.33, when: "shipment" },
    ],
    lines: over.lines ?? src.map((l) => ({ ...l, unitPrice: Number((l.unitPrice * (over.unitPriceMult ?? 1)).toFixed(4)) })),
    ...(over.fulfilmentPct != null ? { fulfilmentPct: over.fulfilmentPct } : {}),
    message: over.message,
  };
}

/** Completed negotiation with three supplier offers and a persisted FinalRecommendation. */
async function completedNegotiation(opts: {
  guidanceNote?: string;
  capacities?: Record<string, number>;
  currency?: string;
  baseLines?: BaselineLine[];
} = {}): Promise<{ id: string; recommendationId: string; version: number }> {
  const baseLines = opts.baseLines ?? baseline;
  const guidanceNote = opts.guidanceNote ?? "prefer quality";
  const currency = opts.currency ?? "USD";
  const n = await create({ baseline: baseLines, guidanceNote, currency, emit: false });

  const o1 = offer("sup_1", { leadTimeDays: 50, unitPriceMult: 1.0, paymentTerms: "33/33/33", baseLines });
  const o2 = offer("sup_2", {
    leadTimeDays: 25,
    unitPriceMult: 1.2,
    paymentTerms: "40/60",
    instalments: [
      { pct: 40, when: "order" },
      { pct: 60, when: "shipment" },
    ],
    baseLines,
    fulfilmentPct: opts.capacities?.sup_2,
  });
  const o3 = offer("sup_3", {
    leadTimeDays: 15,
    unitPriceMult: 1.05,
    paymentTerms: "100% upfront",
    instalments: [{ pct: 100, when: "order" }],
    baseLines,
  });

  await appendOffer({ negotiationId: n.id, supplierId: "sup_1", speaker: "supplier", round: 1, offer: o1 });
  await appendOffer({ negotiationId: n.id, supplierId: "sup_2", speaker: "supplier", round: 1, offer: o2 });
  await appendOffer({ negotiationId: n.id, supplierId: "sup_3", speaker: "supplier", round: 1, offer: o3 });

  if (opts.capacities) {
    for (const [supId, cap] of Object.entries(opts.capacities)) {
      await updateSupplierCapacity(n.id, supId as "sup_1" | "sup_2" | "sup_3", cap);
    }
  }

  const finalRec = buildFinalRecommendation({
    negotiationId: n.id,
    version: 1,
    baseline: baseLines,
    guidanceNote,
    currency,
    latestOffers: [o1, o2, o3],
    supplierCapacities: opts.capacities ?? { sup_1: 100, sup_2: 100, sup_3: 100 },
  });
  const saved = await saveFinalRecommendation(n.id, finalRec);
  await setStatus(n.id, "completed");
  return { id: n.id, recommendationId: saved.recommendationId, version: saved.version };
}

beforeAll(freshDb);

describe("purchasing schema", () => {
  test("the purchasing Postgres schema exists", async () => {
    const r = await db().execute(sql`select schema_name from information_schema.schemata where schema_name = 'purchasing'`);
    expect((r as unknown as { rows: { schema_name: string }[] }).rows).toEqual([{ schema_name: "purchasing" }]);
  });
});

describe("convert recommendation to purchase orders", () => {
  test("commits one PO per awarded supplier matching the persisted recommendation and marks the negotiation converted", async () => {
    const { id: negotiationId, recommendationId } = await completedNegotiation();
    const detail = (await get(negotiationId))!;
    const events: unknown[] = [];
    setSendEvent(async (payload) => {
      events.push(payload);
      return { ids: ["evt-1"] };
    });

    const result = await purchasing.convert(negotiationId, "key-first");
    expect(result.purchaseOrders).toHaveLength(detail.finalRecommendation!.awards.length);
    for (const po of result.purchaseOrders) {
      const award = detail.finalRecommendation!.awards.find((a) => a.supplierId === po.supplierId)!;
      expect(award).toBeDefined();
      expect(po.negotiationId).toBe(negotiationId);
      expect(po.recommendationId).toBe(recommendationId);
      expect(po.status).toBe("issued");
      expect(po.sharePct).toBe(award.sharePct);
      expect(po.leadTimeDays).toBe(award.leadTimeDays);
      expect(po.paymentTerms).toBe(award.paymentTerms);
      expect(po.total).toBe(award.total);
      expect(po.lines).toEqual(award.lines.map((l) => ({ sku: l.sku, quantity: l.quantity, unitPrice: l.unitPrice })));
    }

    const n = await get(negotiationId);
    expect(n?.status).toBe("converted");
    expect(events.some((e) => (e as { name?: string }).name === "po/created")).toBe(true);
  });

  test("P0 regression: PO conversion strictly preserves the 60% Supplier 2 curveball and conserves exact quantities across odd numbers", async () => {
    const oddBaseline: BaselineLine[] = [
      { sku: "SKU-ODD-1", quantity: 333, unitPrice: 12.5 },
      { sku: "SKU-ODD-2", quantity: 7, unitPrice: 40 },
      { sku: "SKU-TINY", quantity: 1, unitPrice: 99 },
    ];
    const { id: negotiationId } = await completedNegotiation({
      guidanceNote: "Prioritize quality and lead time over cost, with a maximum delivery deadline of 30 days.",
      capacities: { sup_1: 100, sup_2: 60, sup_3: 100 },
      baseLines: oddBaseline,
    });
    setSendEvent(async () => ({ ids: ["evt"] }));

    const result = await purchasing.convert(negotiationId, "curveball-odd-key");
    expect(result.purchaseOrders).toHaveLength(2);
    const po2 = result.purchaseOrders.find((p) => p.supplierId === "sup_2")!;
    const po3 = result.purchaseOrders.find((p) => p.supplierId === "sup_3")!;
    // Recalculated actual integer shares strictly respect Supplier 2's 60% cap and sum to 100%.
    expect(po2.sharePct).toBeLessThanOrEqual(60);
    expect(po2.sharePct).toBeGreaterThan(50);
    expect(Number((po2.sharePct + po3.sharePct).toFixed(2))).toBe(100);

    // Zero-quantity lines are never emitted.
    for (const po of result.purchaseOrders) {
      expect(po.lines.every((l) => l.quantity > 0 && Number.isInteger(l.quantity))).toBe(true);
    }

    // Supplier 2 NEVER exceeds floor(demand * 0.6) and total allocated qty === demand exactly!
    for (const base of oddBaseline) {
      const q2 = po2.lines.find((l) => l.sku === base.sku)?.quantity ?? 0;
      const q3 = po3.lines.find((l) => l.sku === base.sku)?.quantity ?? 0;
      expect(q2).toBeLessThanOrEqual(Math.floor(base.quantity * 0.6));
      expect(q2 + q3).toBe(base.quantity);
    }
  });

  test("preserves non-USD currency (EUR) through to the issued Purchase Order", async () => {
    const { id: negotiationId } = await completedNegotiation({ currency: "EUR" });
    setSendEvent(async () => ({ ids: ["evt"] }));

    const result = await purchasing.convert(negotiationId, "eur-key");
    expect(result.purchaseOrders[0]!.currency).toBe("EUR");
  });

  test("blocks PO conversion when final recommendation is no_feasible_award (impossible hard constraint)", async () => {
    const { id: negotiationId } = await completedNegotiation({
      guidanceNote: "Must deliver within 5 days.",
    });
    const detail = await get(negotiationId);
    expect(detail?.finalRecommendation?.status).toBe("no_feasible_award");

    await expect(purchasing.convert(negotiationId, "impossible-key")).rejects.toThrow(/No feasible recommendation/i);

    const listed = await purchasing.listForNegotiation(negotiationId);
    expect(listed).toHaveLength(0);
    const after = await get(negotiationId);
    expect(after?.status).toBe("completed");
  });

  test("rejects stale recommendationId / recommendationVersion with 409 Conflict", async () => {
    const { id: negotiationId } = await completedNegotiation();
    const app = createApp();
    const res = await app.request(`/api/negotiations/${negotiationId}/purchase-orders`, {
      method: "POST",
      headers: { "Idempotency-Key": "stale-key", "Content-Type": "application/json" },
      body: JSON.stringify({ recommendationId: "outdated-rec-id", recommendationVersion: 0 }),
    });
    expect(res.status).toBe(409);
    const pos = await purchasing.listForNegotiation(negotiationId);
    expect(pos).toHaveLength(0);
  });

  test("the same idempotency key creates nothing twice", async () => {
    const { id: negotiationId } = await completedNegotiation();
    setSendEvent(async () => ({ ids: ["evt"] }));

    const first = await purchasing.convert(negotiationId, "same-key");
    const second = await purchasing.convert(negotiationId, "same-key");

    expect(second.purchaseOrders.map((p) => p.id).sort()).toEqual(first.purchaseOrders.map((p) => p.id).sort());
    expect(second.replayed).toBe(true);

    const listed = await purchasing.list();
    const forNeg = listed.filter((p) => p.negotiationId === negotiationId);
    expect(forNeg.length).toBe(first.purchaseOrders.length);
  });

  test("a second conversion of the same negotiation returns the existing POs", async () => {
    const { id: negotiationId } = await completedNegotiation();
    setSendEvent(async () => ({ ids: ["evt"] }));

    const first = await purchasing.convert(negotiationId, "key-a");
    const second = await purchasing.convert(negotiationId, "key-b");

    expect(second.purchaseOrders.map((p) => p.id).sort()).toEqual(first.purchaseOrders.map((p) => p.id).sort());
    expect(second.alreadyConverted).toBe(true);

    const listed = await purchasing.list();
    expect(listed.filter((p) => p.negotiationId === negotiationId).length).toBe(first.purchaseOrders.length);
  });

  test("concurrent conversions with different keys never create duplicate POs", async () => {
    const { id: negotiationId } = await completedNegotiation();
    setSendEvent(async () => ({ ids: ["evt"] }));

    const [a, b] = await Promise.all([
      purchasing.convert(negotiationId, "conc-key-1"),
      purchasing.convert(negotiationId, "conc-key-2"),
    ]);

    expect(a.purchaseOrders.map((p) => p.id).sort()).toEqual(b.purchaseOrders.map((p) => p.id).sort());
    const forNeg = await purchasing.listForNegotiation(negotiationId);
    expect(forNeg).toHaveLength(a.purchaseOrders.length);
  });

  test("replay after a post-commit relay failure returns committed POs with outboxPending and flushes on retry", async () => {
    const { id: negotiationId } = await completedNegotiation();
    let crash = true;
    const events: unknown[] = [];
    setSendEvent(async (payload) => {
      if (crash) throw new Error("relay crashed");
      events.push(payload);
      return { ids: ["evt"] };
    });

    const first = await purchasing.convert(negotiationId, "crash-replay-key");
    expect(first.purchaseOrders.length).toBeGreaterThan(0);
    expect(first.outboxPending).toBe(true);
    expect(events).toHaveLength(0);

    crash = false;
    const replay = await purchasing.convert(negotiationId, "crash-replay-key");
    expect(replay.replayed).toBe(true);
    expect(replay.outboxPending).toBeFalsy();
    expect(replay.purchaseOrders.map((p) => p.id)).toEqual(first.purchaseOrders.map((p) => p.id));
    expect(events.some((e) => (e as { name?: string }).name === "po/created")).toBe(true);
  });

  test("alreadyConverted retry after a post-commit relay failure still drains po_outbox", async () => {
    const { id: negotiationId } = await completedNegotiation();
    let crash = true;
    const events: unknown[] = [];
    setSendEvent(async (payload) => {
      if (crash) throw new Error("relay crashed");
      events.push(payload);
      return { ids: ["evt"] };
    });

    const first = await purchasing.convert(negotiationId, "crash-key-a");
    expect(first.purchaseOrders.length).toBeGreaterThan(0);
    expect(first.outboxPending).toBe(true);
    expect(events).toHaveLength(0);

    crash = false;
    const second = await purchasing.convert(negotiationId, "crash-key-b");
    expect(second.alreadyConverted).toBe(true);
    expect(second.outboxPending).toBeFalsy();
    expect(events.some((e) => (e as { name?: string }).name === "po/created")).toBe(true);
  });

  test("POST /negotiations/:id/purchase-orders requires Idempotency-Key and is idempotent", async () => {
    const { id: negotiationId, recommendationId, version } = await completedNegotiation();
    setSendEvent(async () => ({ ids: ["evt"] }));
    const app = createApp();

    const missing = await app.request(`/api/negotiations/${negotiationId}/purchase-orders`, { method: "POST" });
    expect(missing.status).toBe(400);

    const headers = { "Idempotency-Key": "http-key-1", "Content-Type": "application/json" };
    const payload = JSON.stringify({ recommendationId, recommendationVersion: version });
    const a = await app.request(`/api/negotiations/${negotiationId}/purchase-orders`, { method: "POST", headers, body: payload });
    expect(a.status).toBe(201);
    const bodyA = (await a.json()) as { purchaseOrders: { id: string }[] };
    expect(bodyA.purchaseOrders.length).toBeGreaterThanOrEqual(1);

    const b = await app.request(`/api/negotiations/${negotiationId}/purchase-orders`, { method: "POST", headers, body: payload });
    expect(b.status).toBe(200);
    const bodyB = (await b.json()) as { purchaseOrders: { id: string }[] };
    expect(bodyB.purchaseOrders.map((p) => p.id).sort()).toEqual(bodyA.purchaseOrders.map((p) => p.id).sort());
  });

  test("GET /purchase-orders lists POs and GET /purchase-orders/:id returns detail", async () => {
    const { id: negotiationId } = await completedNegotiation();
    setSendEvent(async () => ({ ids: ["evt"] }));
    const { purchaseOrders } = await purchasing.convert(negotiationId, "list-key");
    const app = createApp();

    const listRes = await app.request("/api/purchase-orders");
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as Array<{ id: string; negotiationId: string; supplierId: string; total: number; status: string }>;
    expect(listed.some((p) => p.id === purchaseOrders[0]!.id)).toBe(true);

    const detailRes = await app.request(`/api/purchase-orders/${purchaseOrders[0]!.id}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      id: string;
      supplierId: string;
      lines: unknown[];
      total: number;
      paymentTerms: string;
      leadTimeDays: number;
      status: string;
      currency: string;
    };
    expect(detail.id).toBe(purchaseOrders[0]!.id);
    expect(detail.lines.length).toBeGreaterThan(0);
    expect(detail.status).toBe("issued");
    expect(detail.currency).toBe("USD");
  });
});

describe("po/created Inngest effects", () => {
  test("runs the supplier notification stub idempotently without duplicating effects on retry", async () => {
    const { id: negotiationId } = await completedNegotiation();
    setSendEvent(async () => ({ ids: ["evt"] }));
    const { purchaseOrders } = await purchasing.convert(negotiationId, "event-idemp-key");
    const po = purchaseOrders[0]!;

    const firstEngine = new InngestTestEngine({ function: onPoCreated });
    const first = await firstEngine.execute({
      events: [{ name: "po/created", data: { purchaseOrderId: po.id, supplierId: po.supplierId } }],
    });
    expect(first.result).toMatchObject({
      ok: true,
      purchaseOrderId: po.id,
      notified: true,
      detail: { deduplicated: false },
    });

    const retryEngine = new InngestTestEngine({ function: onPoCreated });
    const retry = await retryEngine.execute({
      events: [{ name: "po/created", data: { purchaseOrderId: po.id, supplierId: po.supplierId } }],
    });
    expect(retry.result).toMatchObject({
      ok: true,
      purchaseOrderId: po.id,
      notified: true,
      detail: { deduplicated: true },
    });
  });
});
