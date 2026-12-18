import { beforeAll, describe, expect, test } from "bun:test";
import { InngestTestEngine } from "@inngest/test";
import { parseGuidance } from "../server/modules/negotiation/guidance";
import { recommend, upfrontPaymentPct, type ScoreCandidate } from "../server/modules/negotiation/score";
import {
  buildFinalRecommendation,
  buildDeterministicExplanation,
} from "../server/modules/negotiation/recommendation";
import type { BaselineLine, Offer } from "../server/modules/negotiation/offer";
import {
  appendOffer,
  create,
  get,
  saveFinalRecommendation,
  setStatus,
  updateSupplierCapacity,
} from "../server/modules/negotiation";
import { runNegotiation } from "../server/inngest/negotiation";
import * as purchasing from "../server/modules/purchasing";
import { setSendEvent } from "../server/inngest/client";
import { createApp } from "../server/app";
import { freshDb } from "./helpers";

const qualityMap = new Map<string, number>([
  ["sup_1", 4.0],
  ["sup_2", 4.7],
  ["sup_3", 3.9],
]);

function makeOffer(opts: {
  supplierId: string;
  base: BaselineLine[];
  unitPrice: number;
  leadTimeDays: number;
  paymentTerms: string;
  instalments: Offer["instalments"];
  fulfilmentPct?: number;
}): Offer {
  return {
    supplierId: opts.supplierId,
    lines: opts.base.map((b) => ({ sku: b.sku, unitPrice: opts.unitPrice, quantity: b.quantity })),
    leadTimeDays: opts.leadTimeDays,
    paymentTerms: opts.paymentTerms,
    instalments: opts.instalments,
    fulfilmentPct: opts.fulfilmentPct ?? 100,
  };
}

describe("P0 Buyer guidance interpretation — all 9 required business expressions", () => {
  test("1. Prioritize lead time over cost", () => {
    const g = parseGuidance("Prioritize lead time over cost.");
    expect(g.weights.leadTime).toBeGreaterThan(g.weights.landedCost);
  });

  test("2. Prioritize cost over lead time", () => {
    const g = parseGuidance("Prioritize cost over lead time.");
    expect(g.weights.landedCost).toBeGreaterThan(g.weights.leadTime);
  });

  test("3. 30 day deadline", () => {
    const g = parseGuidance("30 day deadline.");
    expect(g.constraints.maxLeadTimeDays).toBe(30);
  });

  test("4. Delivery must be in 30 days", () => {
    const g = parseGuidance("Delivery must be in 30 days.");
    expect(g.constraints.maxLeadTimeDays).toBe(30);
  });

  test("5. We need everything delivered within 30 days", () => {
    const g = parseGuidance("We need everything delivered within 30 days.");
    expect(g.constraints.maxLeadTimeDays).toBe(30);
  });

  test("6. Quality matters more than price", () => {
    const g = parseGuidance("Quality matters more than price.");
    expect(g.weights.quality).toBeGreaterThan(g.weights.landedCost);
  });

  test("7. No more than 20% upfront", () => {
    const g = parseGuidance("No more than 20% upfront.");
    expect(g.constraints.maxUpfrontPct).toBe(20);
  });

  test("8. We cannot accept full upfront payment", () => {
    const g = parseGuidance("We cannot accept full upfront payment.");
    expect(g.constraints.forbidFullUpfront).toBe(true);
  });

  test("9. Prioritize quality and lead time over cost, with a maximum delivery deadline of 30 days", () => {
    const g = parseGuidance("Prioritize quality and lead time over cost, with a maximum delivery deadline of 30 days.");
    expect(g.weights.quality).toBeGreaterThan(g.weights.landedCost);
    expect(g.weights.leadTime).toBeGreaterThan(g.weights.landedCost);
    expect(g.constraints.maxLeadTimeDays).toBe(30);
  });

  test("hard payment constraints exclude non-compliant offers and emit no_feasible_award when none qualify", () => {
    const base: BaselineLine[] = [{ sku: "SKU-PAY", quantity: 100, unitPrice: 10 }];
    const candidates: ScoreCandidate[] = [
      {
        offer: makeOffer({
          supplierId: "sup_1",
          base,
          unitPrice: 9.0,
          leadTimeDays: 25,
          paymentTerms: "100% upfront",
          instalments: [{ pct: 100, when: "order" }],
        }),
        quality: 4.0,
        fulfilmentPct: 100,
      },
      {
        offer: makeOffer({
          supplierId: "sup_2",
          base,
          unitPrice: 9.5,
          leadTimeDays: 20,
          paymentTerms: "30/70",
          instalments: [
            { pct: 30, when: "order" },
            { pct: 70, when: "delivery" },
          ],
        }),
        quality: 4.7,
        fulfilmentPct: 100,
      },
      {
        offer: makeOffer({
          supplierId: "sup_3",
          base,
          unitPrice: 9.8,
          leadTimeDays: 22,
          paymentTerms: "20/80",
          instalments: [
            { pct: 20, when: "order" },
            { pct: 80, when: "delivery" },
          ],
        }),
        quality: 3.9,
        fulfilmentPct: 100,
      },
    ];
    expect(upfrontPaymentPct(candidates[0]!.offer)).toBe(100);
    expect(upfrontPaymentPct(candidates[1]!.offer)).toBe(30);
    expect(upfrontPaymentPct(candidates[2]!.offer)).toBe(20);

    // "No more than 20% upfront" -> only sup_3 qualifies.
    const max20 = recommend({ guidanceNote: "No more than 20% upfront.", candidates });
    expect(max20.status).toBe("feasible");
    expect(max20.awards.map((a) => a.supplierId)).toEqual(["sup_3"]);

    // "We cannot accept full upfront payment" -> sup_1 excluded even though cheapest.
    const noFull = recommend({
      guidanceNote: "Prioritize cost over lead time. We cannot accept full upfront payment.",
      candidates,
    });
    expect(noFull.status).toBe("feasible");
    expect(noFull.awards.some((a) => a.supplierId === "sup_1")).toBe(false);

    // "No more than 10% upfront" -> no feasible award at all!
    const impossible = recommend({ guidanceNote: "No more than 10% upfront.", candidates });
    expect(impossible.status).toBe("no_feasible_award");
    expect(impossible.awards).toHaveLength(0);
    expect(impossible.violations.length).toBeGreaterThan(0);
  });
});

describe("P0 Small integer allocations & grounded explanation quality", () => {
  const makeOffers = (base: BaselineLine[], unitPrices: { sup_1: number; sup_2: number; sup_3: number }): Offer[] => [
    makeOffer({
      supplierId: "sup_1",
      base,
      unitPrice: unitPrices.sup_1,
      leadTimeDays: 45,
      paymentTerms: "30/70",
      instalments: [
        { pct: 30, when: "order" },
        { pct: 70, when: "delivery" },
      ],
    }),
    makeOffer({
      supplierId: "sup_2",
      base,
      unitPrice: unitPrices.sup_2,
      leadTimeDays: 21,
      paymentTerms: "30/70",
      instalments: [
        { pct: 30, when: "order" },
        { pct: 70, when: "delivery" },
      ],
    }),
    makeOffer({
      supplierId: "sup_3",
      base,
      unitPrice: unitPrices.sup_3,
      leadTimeDays: 28,
      paymentTerms: "20/80",
      instalments: [
        { pct: 20, when: "order" },
        { pct: 80, when: "delivery" },
      ],
    }),
  ];

  test("demand = 1 unit with Supplier 2 limited to 60% falls back to feasible single award (never emits 0-qty lines)", () => {
    const base: BaselineLine[] = [{ sku: "TINY-1", quantity: 1, unitPrice: 50 }];
    const offers = makeOffers(base, { sup_1: 42, sup_2: 48, sup_3: 49 });
    const rec = buildFinalRecommendation({
      negotiationId: "neg-tiny-1",
      version: 1,
      baseline: base,
      guidanceNote: "Prioritize quality and lead time over cost, with a maximum delivery deadline of 30 days.",
      currency: "USD",
      latestOffers: offers,
      supplierCapacities: { sup_1: 100, sup_2: 60, sup_3: 100 },
      qualityBySupplier: qualityMap,
    });

    // floor(1 * 0.6) = 0 -> sup_2 cannot fulfill any integer unit, so sup_3 must win single award cleanly!
    expect(rec.status).toBe("feasible");
    expect(rec.kind).toBe("single");
    expect(rec.awards).toHaveLength(1);
    expect(rec.awards[0]!.supplierId).toBe("sup_3");
    expect(rec.awards[0]!.lines).toEqual([{ sku: "TINY-1", quantity: 1, unitPrice: 49, lineTotal: 49 }]);
    expect(rec.awards.every((a) => a.lines.length > 0 && a.lines.every((l) => l.quantity > 0))).toBe(true);
  });

  test("demand = 2 units with 60/40 split conserves integer quantities (1 + 1 = 2) and recalculates 50/50 actual share", () => {
    const base: BaselineLine[] = [{ sku: "PAIR-2", quantity: 2, unitPrice: 50 }];
    const offers = makeOffers(base, { sup_1: 42, sup_2: 48, sup_3: 49 });
    const rec = buildFinalRecommendation({
      negotiationId: "neg-pair-2",
      version: 1,
      baseline: base,
      guidanceNote: "Prioritize quality and lead time over cost, with a maximum delivery deadline of 30 days.",
      currency: "USD",
      latestOffers: offers,
      supplierCapacities: { sup_1: 100, sup_2: 60, sup_3: 100 },
      qualityBySupplier: qualityMap,
    });

    expect(rec.status).toBe("feasible");
    expect(rec.kind).toBe("split");
    const q2 = rec.awards.find((a) => a.supplierId === "sup_2")!.lines[0]!.quantity;
    const q3 = rec.awards.find((a) => a.supplierId === "sup_3")!.lines[0]!.quantity;
    expect(q2).toBe(1);
    expect(q3).toBe(1);
    expect(q2 + q3).toBe(2);
    expect(rec.awards.find((a) => a.supplierId === "sup_2")!.sharePct).toBe(50);
    expect(rec.awards.find((a) => a.supplierId === "sup_3")!.sharePct).toBe(50);
  });

  test("explanation never calls a higher purchase cost 'savings'", () => {
    const base: BaselineLine[] = [{ sku: "PREM-1", quantity: 100, unitPrice: 10 }];
    // Winner costs 12/unit (higher than baseline 10/unit) because baseline supplier is too slow.
    const offers = makeOffers(base, { sup_1: 9.5, sup_2: 12.0, sup_3: 13.0 });
    const rec = buildFinalRecommendation({
      negotiationId: "neg-prem-1",
      version: 1,
      baseline: base,
      guidanceNote: "Delivery must be in 30 days.",
      currency: "USD",
      latestOffers: offers,
      supplierCapacities: { sup_1: 100, sup_2: 100, sup_3: 100 },
      qualityBySupplier: qualityMap,
    });
    expect(rec.status).toBe("feasible");
    expect(rec.totalCost).toBeGreaterThan(rec.baselineTotalCost);

    const text = buildDeterministicExplanation(rec);
    expect(text).toMatch(/additional cost premium|above the original/i);
    expect(text).not.toMatch(/saving USD|savings of USD/i);
  });
});

describe("P0 Negotiation state transitions, continue without capacity change, & PO commit guards", () => {
  beforeAll(async () => {
    await freshDb();
  });

  const baseline: BaselineLine[] = [
    { sku: "MB013-OBS-XL", quantity: 100, unitPrice: 14.0 },
    { sku: "AP004-GLW-28", quantity: 50, unitPrice: 20.0 },
  ];

  test("POST /api/negotiations/:id/continue resumes Round 2 without capacity changes and rejects invalid states with 409", async () => {
    const created = await create({ baseline, guidanceNote: "balanced", emit: false });
    const sent: Array<{ name: string; data: Record<string, unknown> }> = [];
    setSendEvent(async (payload) => {
      const events = Array.isArray(payload) ? payload : [payload];
      for (const e of events) sent.push({ name: String(e.name), data: (e.data ?? {}) as Record<string, unknown> });
      return { ids: ["evt-continue"] };
    });

    const app = createApp();
    // Pending negotiation cannot continue yet -> 409
    const premature = await app.request(`/api/negotiations/${created.id}/continue`, { method: "POST" });
    expect(premature.status).toBe(409);

    // Move to running with Round 1 supplier openings + brand counters complete (6 offers)
    await setStatus(created.id, "running");
    for (const sup of ["sup_1", "sup_2", "sup_3"] as const) {
      const offer: Offer = {
        supplierId: sup,
        lines: baseline.map((b) => ({ sku: b.sku, unitPrice: b.unitPrice, quantity: b.quantity })),
        leadTimeDays: 25,
        paymentTerms: "30/70",
        instalments: [
          { pct: 30, when: "order" },
          { pct: 70, when: "delivery" },
        ],
        fulfilmentPct: 100,
      };
      await appendOffer({ negotiationId: created.id, round: 1, supplierId: sup, speaker: "supplier", offer });
      await appendOffer({ negotiationId: created.id, round: 1, supplierId: sup, speaker: "brand", offer });
    }

    const ok = await app.request(`/api/negotiations/${created.id}/continue`, { method: "POST" });
    expect(ok.status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.name).toBe("negotiation/capacity-changed");
    expect(sent[0]!.data.action).toBe("continue");

    // Duplicate continue submission is rejected with 409!
    const dup = await app.request(`/api/negotiations/${created.id}/continue`, { method: "POST" });
    expect(dup.status).toBe(409);

    // Capacity change after decision already recorded is also rejected with 409!
    const lateCap = await app.request(`/api/negotiations/${created.id}/capacity`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ supplierId: "sup_2", fulfilmentPct: 60 }),
    });
    expect(lateCap.status).toBe(409);
  });

  test("Inngest workflow handles 'continue' event cleanly without altering 100% capacities", async () => {
    const created = await create({ baseline, guidanceNote: "Prioritize quality and lead time over cost", emit: false });
    const t = new InngestTestEngine({
      function: runNegotiation,
      events: [{ name: "negotiation/started", data: { negotiationId: created.id } }],
      transformCtx: (ctx) => {
        const original = ctx.step.waitForEvent;
        ctx.step.waitForEvent = Object.assign(
          async () => ({
            name: "negotiation/capacity-changed",
            data: { negotiationId: created.id, action: "continue" },
          }),
          original,
        ) as typeof ctx.step.waitForEvent;
        return ctx;
      },
    });
    const { error } = await t.execute();
    expect(error).toBeUndefined();

    const detail = await get(created.id);
    expect(detail!.status).toBe("completed");
    expect(detail!.supplierCapacities.sup_2).toBe(100);
    expect(detail!.finalRecommendation?.status).toBe("feasible");

    // Capacity change on a completed negotiation is rejected with 409!
    const app = createApp();
    const postCompleteCap = await app.request(`/api/negotiations/${created.id}/capacity`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ supplierId: "sup_2", fulfilmentPct: 60 }),
    });
    expect(postCompleteCap.status).toBe(409);
  });

  test("PO conversion rejects malformed approval payloads (400) and capacity drift (409)", async () => {
    const created = await create({ baseline, guidanceNote: "Prioritize quality and lead time over cost", emit: false });
    const offers: Offer[] = [
      {
        supplierId: "sup_1",
        lines: baseline.map((b) => ({ sku: b.sku, unitPrice: b.unitPrice * 0.9, quantity: b.quantity })),
        leadTimeDays: 42,
        paymentTerms: "30/70",
        instalments: [
          { pct: 30, when: "order" },
          { pct: 70, when: "delivery" },
        ],
        fulfilmentPct: 100,
      },
      {
        supplierId: "sup_2",
        lines: baseline.map((b) => ({ sku: b.sku, unitPrice: b.unitPrice * 0.96, quantity: b.quantity })),
        leadTimeDays: 21,
        paymentTerms: "30/70",
        instalments: [
          { pct: 30, when: "order" },
          { pct: 70, when: "delivery" },
        ],
        fulfilmentPct: 100,
      },
      {
        supplierId: "sup_3",
        lines: baseline.map((b) => ({ sku: b.sku, unitPrice: b.unitPrice * 0.95, quantity: b.quantity })),
        leadTimeDays: 26,
        paymentTerms: "20/80",
        instalments: [
          { pct: 20, when: "order" },
          { pct: 80, when: "delivery" },
        ],
        fulfilmentPct: 100,
      },
    ];
    for (const o of offers) {
      await appendOffer({ negotiationId: created.id, round: 2, supplierId: o.supplierId, speaker: "supplier", offer: o });
    }
    const rec = buildFinalRecommendation({
      negotiationId: created.id,
      version: 1,
      baseline,
      guidanceNote: "Prioritize quality and lead time over cost",
      currency: "USD",
      latestOffers: offers,
      supplierCapacities: { sup_1: 100, sup_2: 100, sup_3: 100 },
      qualityBySupplier: qualityMap,
    });
    await saveFinalRecommendation(created.id, rec);
    await setStatus(created.id, "completed");

    const app = createApp();
    // 1. Malformed JSON -> 400
    const badJson = await app.request(`/api/negotiations/${created.id}/purchase-orders`, {
      method: "POST",
      headers: { "Idempotency-Key": "malformed-1", "Content-Type": "application/json" },
      body: "{not-json",
    });
    expect(badJson.status).toBe(400);

    // 2. Unknown fields in strict schema -> 400
    const extraField = await app.request(`/api/negotiations/${created.id}/purchase-orders`, {
      method: "POST",
      headers: { "Idempotency-Key": "malformed-2", "Content-Type": "application/json" },
      body: JSON.stringify({ recommendationId: rec.recommendationId, hack: true }),
    });
    expect(extraField.status).toBe(400);

    // 3. Capacity drift on DB after recommendation was persisted -> 409 Conflict!
    await updateSupplierCapacity(created.id, "sup_2", 60);
    setSendEvent(async () => ({ ids: ["evt"] }));
    const drift = await app.request(`/api/negotiations/${created.id}/purchase-orders`, {
      method: "POST",
      headers: { "Idempotency-Key": "drift-key", "Content-Type": "application/json" },
      body: JSON.stringify({ recommendationId: rec.recommendationId, recommendationVersion: rec.version }),
    });
    expect(drift.status).toBe(409);

    // Restore capacity to match recommendation -> valid conversion succeeds with 201 and PO links back to negotiation!
    await updateSupplierCapacity(created.id, "sup_2", 100);
    const valid = await app.request(`/api/negotiations/${created.id}/purchase-orders`, {
      method: "POST",
      headers: { "Idempotency-Key": "valid-key", "Content-Type": "application/json" },
      body: JSON.stringify({ recommendationId: rec.recommendationId, recommendationVersion: rec.version }),
    });
    expect(valid.status).toBe(201);
    const listed = await purchasing.list();
    expect(listed.some((po) => po.negotiationId === created.id)).toBe(true);
  });
});
