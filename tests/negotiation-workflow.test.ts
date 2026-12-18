import { InngestTestEngine, mockCtx } from "@inngest/test";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { Context } from "inngest";
import { defaultFakeResponder, setFakeResponder, type FakeCall } from "../server/ai/fake-model";
import { createApp } from "../server/app";
import { db } from "../server/db/client";
import { setSendEvent } from "../server/inngest/client";
import { runNegotiation } from "../server/inngest/negotiation";
import {
  appendOffer,
  create,
  get,
  setStatus,
  type BaselineLine,
  type Offer,
} from "../server/modules/negotiation";
import { CreateNegotiationBodySchema } from "../server/modules/negotiation/offer";
import * as purchasing from "../server/modules/purchasing";
import { freshDb } from "./helpers";

/**
 * @inngest/test cannot mock waitForEvent via `steps` on Inngest v4
 * (EventValidationError — inngest-js#1652). Stub the tool through transformCtx
 * while keeping mockCtx spies on step.run.
 */
function withWaitForEventResult(result: unknown) {
  return (rawCtx: Context.Any) => {
    const ctx = mockCtx(rawCtx);
    (ctx.step.waitForEvent as unknown as { mockImplementation: (fn: (...args: unknown[]) => unknown) => void }).mockImplementation(
      async () => result,
    );
    return ctx;
  };
}

const baseline: BaselineLine[] = [
  { sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: 7 },
  { sku: "OPP017-LGR-28-28", quantity: 1000, unitPrice: 45 },
];

beforeAll(freshDb);
afterEach(() => {
  setFakeResponder(null);
  setSendEvent(async () => ({ ids: ["test-event-id"] }));
});

describe("negotiation schema", () => {
  test("the negotiation Postgres schema exists", async () => {
    const r = await db().execute(sql`select schema_name from information_schema.schemata where schema_name = 'negotiation'`);
    expect((r as unknown as { rows: { schema_name: string }[] }).rows).toEqual([{ schema_name: "negotiation" }]);
  });
});

describe("negotiation create emit", () => {
  test("a failed workflow emit marks the negotiation failed instead of leaving it pending", async () => {
    setSendEvent(async () => {
      throw new Error("inngest unreachable");
    });
    await expect(create({ baseline, guidanceNote: "speed matters", emit: true })).rejects.toThrow(/inngest unreachable/);
    const rows = await db().execute(sql`select status from negotiation.negotiations order by created_at desc limit 1`);
    const status = (rows as unknown as { rows: { status: string }[] }).rows[0]?.status;
    expect(status).toBe("failed");
  });
});

describe("negotiation/started bilateral Inngest workflow", () => {
  test("negotiates bilaterally with all 3 suppliers across 2 rounds and persists FinalRecommendation with explanation", async () => {
    const created = await create({
      baseline,
      guidanceNote: "Prioritize quality and lead time over cost, with a maximum delivery deadline of 30 days.",
      emit: false,
    });
    expect(created.status).toBe("pending");

    const engine = new InngestTestEngine({
      function: runNegotiation,
      events: [{ name: "negotiation/started", data: { negotiationId: created.id } }],
      transformCtx: withWaitForEventResult(null),
    });
    const { result, ctx } = await engine.execute();

    expect(result).toMatchObject({ ok: true, negotiationId: created.id, status: "completed" });

    const stepIds = (ctx.step.run as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => c[0]);
    expect(stepIds.filter((id) => String(id).startsWith("round-"))).toEqual([
      "round-1-supplier-sup_1-agent",
      "round-1-supplier-sup_1-persist",
      "round-1-supplier-sup_2-agent",
      "round-1-supplier-sup_2-persist",
      "round-1-supplier-sup_3-agent",
      "round-1-supplier-sup_3-persist",
      "round-1-brand-counter-sup_1-agent",
      "round-1-brand-counter-sup_1-persist",
      "round-1-brand-counter-sup_2-agent",
      "round-1-brand-counter-sup_2-persist",
      "round-1-brand-counter-sup_3-agent",
      "round-1-brand-counter-sup_3-persist",
      "round-2-supplier-sup_1-agent",
      "round-2-supplier-sup_1-persist",
      "round-2-supplier-sup_2-agent",
      "round-2-supplier-sup_2-persist",
      "round-2-supplier-sup_3-agent",
      "round-2-supplier-sup_3-persist",
    ]);
    expect(stepIds).toContain("load-negotiation");
    expect(stepIds).toContain("finalize-recommendation");

    const detail = await get(created.id);
    expect(detail).not.toBeNull();
    expect(detail!.status).toBe("completed");
    // 3 opening offers + 3 revised offers = 6 supplier offers; 3 bilateral brand counters.
    expect(detail!.offers.filter((o) => o.speaker === "supplier")).toHaveLength(6);
    expect(detail!.offers.filter((o) => o.speaker === "brand")).toHaveLength(3);

    // Every supplier participated bilaterally (opening + brand counter + revision = 3 entries).
    expect(Object.keys(detail!.transcriptBySupplier).sort()).toEqual(["sup_1", "sup_2", "sup_3"]);
    for (const id of ["sup_1", "sup_2", "sup_3"]) {
      expect(detail!.transcriptBySupplier[id]?.length ?? 0).toBeGreaterThanOrEqual(3);
    }

    // Persisted final recommendation exists even without a curveball, with grounded explanation.
    expect(detail!.finalRecommendation).not.toBeNull();
    expect(detail!.finalRecommendation!.status).toBe("feasible");
    expect(detail!.finalRecommendation!.reasoning.length).toBeGreaterThan(20);
    expect(detail!.recommendationVersion).toBeGreaterThanOrEqual(1);
    // Supplier 1 (40+ days) was eliminated by the 30-day hard deadline.
    expect(detail!.finalRecommendation!.scores.find((s) => s.supplierId === "sup_1")?.eligible).toBe(false);

    // HTTP surface exposes the exact persisted FinalRecommendation.
    const app = createApp();
    const http = (await (await app.request(`/api/negotiations/${created.id}`)).json()) as {
      finalRecommendation: { recommendationId: string; status: string } | null;
      transcriptBySupplier: Record<string, unknown[]>;
    };
    expect(http.finalRecommendation?.recommendationId).toBe(detail!.finalRecommendation!.recommendationId);
    expect(Object.keys(http.transcriptBySupplier).sort()).toEqual(["sup_1", "sup_2", "sup_3"]);
  });

  test("a failed agent turn marks the negotiation failed instead of leaving it permanently running", async () => {
    const created = await create({ baseline, guidanceNote: "balanced", emit: false });
    setFakeResponder(() => {
      throw new Error("simulated model outage");
    });

    const engine = new InngestTestEngine({
      function: runNegotiation,
      events: [{ name: "negotiation/started", data: { negotiationId: created.id } }],
      transformCtx: withWaitForEventResult(null),
    });

    const { error } = await engine.execute();
    expect(error).toBeDefined();
    const detail = await get(created.id);
    expect(detail?.status).toBe("failed");
    expect(detail?.messages.some((m) => /Negotiation failed/i.test(m.body))).toBe(true);
  });
});

describe("negotiation capacity-change curveball", () => {
  test("capacity event preserves round 1, persists 60% capacity, produces split FinalRecommendation, and PO conversion respects 60%", async () => {
    const created = await create({
      baseline,
      guidanceNote: "Prioritize quality and lead time over cost, with a maximum delivery deadline of 30 days.",
      emit: false,
    });

    const calls: FakeCall[] = [];
    setFakeResponder((call) => {
      calls.push(call);
      return defaultFakeResponder(call);
    });

    // Phase 1: run until wait-capacity-change after Round 1 bilateral exchanges.
    const engine = new InngestTestEngine({
      function: runNegotiation,
      events: [{ name: "negotiation/started", data: { negotiationId: created.id } }],
    });
    const boot = await (engine as unknown as {
      individualExecution: (opts?: object) => Promise<{ run: { waitFor: Function } }>;
    }).individualExecution({ disableImmediateExecution: true });
    const found = (await boot.run.waitFor("steps-found", {
      steps: [{ id: "wait-capacity-change" }],
    })) as {
      result: { steps: Array<{ op: string }> };
      ctx: { step: { waitForEvent: { mock: { calls: unknown[][] } } } };
      run: { options: { testEngine: InngestTestEngine } };
    };
    expect(found.result.steps.some((s) => s.op === "WaitForEvent")).toBe(true);

    const waitCalls = found.ctx.step.waitForEvent.mock.calls;
    expect(waitCalls[0]?.[0]).toBe("wait-capacity-change");
    expect(waitCalls[0]?.[1]).toMatchObject({
      event: "negotiation/capacity-changed",
      if: "event.data.negotiationId == async.data.negotiationId",
    });

    const afterRound1 = await get(created.id);
    expect(afterRound1).not.toBeNull();
    const round1OfferCount = afterRound1!.offers.filter((o) => o.round === 1).length;
    expect(round1OfferCount).toBe(6); // 3 supplier openings + 3 bilateral brand counters
    const modelCallsAfterRound1 = calls.length;

    // Phase 2: resume with Supplier 2 capacity reduced to 60%.
    const { result, ctx } = await found.run.options.testEngine
      .clone({
        transformCtx: withWaitForEventResult({
          name: "negotiation/capacity-changed",
          data: { negotiationId: created.id, supplierId: "sup_2", fulfilmentPct: 60 },
        }),
      })
      .execute();

    expect(result).toMatchObject({ ok: true, negotiationId: created.id, status: "completed" });

    // Round 1 turns were NOT re-run (only Round 2 x 3 suppliers + curveball re-eval + final explanation ran).
    expect(calls.length).toBeGreaterThan(modelCallsAfterRound1);
    const phase2Calls = calls.slice(modelCallsAfterRound1);
    expect(phase2Calls.some((c) => /Submit your opening offer/i.test(c.prompt))).toBe(false);
    expect(phase2Calls.some((c) => /Round 1 bilateral counter/i.test(c.prompt))).toBe(false);

    const stepIds = (ctx.step.run as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0]));
    expect(stepIds).toContain("record-capacity-curveball");
    expect(stepIds).toContain("reevaluate-after-capacity");
    expect(stepIds).toContain("finalize-recommendation");

    const detail = await get(created.id);
    expect(detail).not.toBeNull();
    // Round-1 offers preserved with zero duplicates; Round-2 includes 3 adaptive Brand Agent counters + 3 supplier revisions.
    expect(detail!.offers.filter((o) => o.round === 1)).toHaveLength(6);
    expect(detail!.offers.filter((o) => o.round === 2)).toHaveLength(6);
    expect(detail!.offers.filter((o) => o.round === 2 && o.speaker === "brand")).toHaveLength(3);
    expect(detail!.offers.filter((o) => o.round === 2 && o.speaker === "supplier")).toHaveLength(3);

    // Persisted capacity & FinalRecommendation reflect the 60% curveball.
    expect(detail!.supplierCapacities.sup_2).toBe(60);
    const rec = detail!.finalRecommendation!;
    expect(rec).not.toBeNull();
    expect(rec.status).toBe("feasible");
    expect(rec.kind).toBe("split");
    const s2Award = rec.awards.find((a) => a.supplierId === "sup_2");
    const s3Award = rec.awards.find((a) => a.supplierId === "sup_3");
    expect(s2Award?.sharePct).toBe(60);
    expect(s3Award?.sharePct).toBe(40);

    // Convert to Purchase Orders and verify PO matches FinalRecommendation and respects 60% cap!
    const converted = await purchasing.convert(created.id, `curveball-po-${created.id}`);
    expect(converted.purchaseOrders).toHaveLength(2);
    const po2 = converted.purchaseOrders.find((p) => p.supplierId === "sup_2")!;
    const po3 = converted.purchaseOrders.find((p) => p.supplierId === "sup_3")!;
    expect(po2).toBeDefined();
    expect(po3).toBeDefined();
    expect(po2.sharePct).toBe(60);
    expect(po3.sharePct).toBe(40);
    expect(po2.recommendationId).toBe(rec.recommendationId);

    // Conservation of quantities & capacity ceiling per SKU.
    for (const base of baseline) {
      const q2 = po2.lines.find((l) => l.sku === base.sku)?.quantity ?? 0;
      const q3 = po3.lines.find((l) => l.sku === base.sku)?.quantity ?? 0;
      expect(q2).toBeLessThanOrEqual(Math.floor(base.quantity * 0.6));
      expect(q2 + q3).toBe(base.quantity);
    }
  });

  test("POST /api/negotiations/:id/capacity rejects pending negotiations (409) and succeeds once Round 1 is awaiting decision", async () => {
    const created = await create({ baseline, guidanceNote: "cover the order", emit: false });
    const sent: Array<{ name: string; data: Record<string, unknown> }> = [];
    setSendEvent(async (payload) => {
      const events = Array.isArray(payload) ? payload : [payload];
      for (const e of events) {
        sent.push({ name: String(e.name), data: (e.data ?? {}) as Record<string, unknown> });
      }
      return { ids: ["capacity-event-id"] };
    });

    const app = createApp();
    // Before Round 1 completes (status=pending), capacity changes must be rejected.
    const premature = await app.request(`/api/negotiations/${created.id}/capacity`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ supplierId: "sup_2", fulfilmentPct: 60 }),
    });
    expect(premature.status).toBe(409);
    expect(sent).toHaveLength(0);

    // Move negotiation into running + Round-1 completed (awaiting capacity decision).
    await setStatus(created.id, "running");
    const sampleOffer = (supplierId: string): Offer => ({
      supplierId,
      lines: baseline.map((b) => ({ sku: b.sku, unitPrice: b.unitPrice, quantity: b.quantity })),
      leadTimeDays: 30,
      paymentTerms: "30/70",
      instalments: [
        { pct: 30, when: "order" },
        { pct: 70, when: "delivery" },
      ],
      fulfilmentPct: 100,
    });
    for (const sup of ["sup_1", "sup_2", "sup_3"]) {
      await appendOffer({ negotiationId: created.id, round: 1, supplierId: sup, speaker: "supplier", offer: sampleOffer(sup) });
      await appendOffer({ negotiationId: created.id, round: 1, supplierId: sup, speaker: "brand", offer: sampleOffer(sup) });
    }

    const res = await app.request(`/api/negotiations/${created.id}/capacity`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ supplierId: "sup_2", fulfilmentPct: 60 }),
    });
    expect(res.status).toBe(202);
    expect(sent).toEqual([
      {
        name: "negotiation/capacity-changed",
        data: { negotiationId: created.id, action: "capacity-change", supplierId: "sup_2", fulfilmentPct: 60 },
      },
    ]);
    const detail = await get(created.id);
    expect(detail?.supplierCapacities.sup_2).toBe(60);
  });

  test("awaitingCapacityChange is true only while the workflow is in the wait-capacity window", async () => {
    const created = await create({ baseline, guidanceNote: "cover the order", emit: false });
    const sampleOffer = (supplierId: string): Offer => ({
      supplierId,
      leadTimeDays: 30,
      paymentTerms: "30/70",
      instalments: [
        { pct: 30, when: "order" },
        { pct: 70, when: "shipment" },
      ],
      lines: baseline.map((l) => ({ sku: l.sku, quantity: l.quantity, unitPrice: l.unitPrice })),
    });

    let detail = await get(created.id);
    expect(detail!.awaitingCapacityChange).toBe(false);

    await setStatus(created.id, "running");
    for (const supplierId of ["sup_1", "sup_2", "sup_3"] as const) {
      await appendOffer({
        negotiationId: created.id,
        supplierId,
        speaker: "supplier",
        round: 1,
        offer: sampleOffer(supplierId),
        message: `${supplierId} opening`,
      });
    }
    detail = await get(created.id);
    expect(detail!.awaitingCapacityChange).toBe(false);

    // Partial brand counters (only 1 of 3) → still in Round 1, not yet waiting.
    await appendOffer({
      negotiationId: created.id,
      supplierId: "sup_1",
      speaker: "brand",
      round: 1,
      offer: { ...sampleOffer("sup_1"), message: "counter" },
      message: "Brand counter 1",
    });
    detail = await get(created.id);
    expect(detail!.awaitingCapacityChange).toBe(false);

    // All 3 bilateral brand counters persisted → workflow is at wait-capacity-change.
    for (const supplierId of ["sup_2", "sup_3"] as const) {
      await appendOffer({
        negotiationId: created.id,
        supplierId,
        speaker: "brand",
        round: 1,
        offer: { ...sampleOffer(supplierId), message: "counter" },
        message: `Brand counter ${supplierId}`,
      });
    }
    detail = await get(created.id);
    expect(detail!.awaitingCapacityChange).toBe(true);

    // Once round 2 starts, the wait window is over.
    await appendOffer({
      negotiationId: created.id,
      supplierId: "sup_1",
      speaker: "supplier",
      round: 2,
      offer: sampleOffer("sup_1"),
      message: "revised",
    });
    detail = await get(created.id);
    expect(detail!.awaitingCapacityChange).toBe(false);
  });
});

describe("POST /api/negotiations baseline bounds", () => {
  const validLine = { sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: 7 };

  test("rejects a baseline with more than 200 lines before create", async () => {
    const app = createApp();
    const baseline = Array.from({ length: 201 }, (_, i) => ({
      sku: `SKU-${i}`,
      quantity: 1,
      unitPrice: 1,
    }));
    const res = await app.request("/api/negotiations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseline }),
    });
    expect(res.status).toBe(400);
  });

  test("rejects an oversized sku string", async () => {
    const app = createApp();
    const res = await app.request("/api/negotiations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseline: [{ ...validLine, sku: "X".repeat(65) }] }),
    });
    expect(res.status).toBe(400);
  });

  test("rejects oversized quantity and unitPrice", async () => {
    const app = createApp();
    for (const line of [
      { ...validLine, quantity: 1_000_001 },
      { ...validLine, unitPrice: 1_000_001 },
    ]) {
      const res = await app.request("/api/negotiations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseline: [line] }),
      });
      expect(res.status).toBe(400);
    }
  });

  test("CreateNegotiationBodySchema rejects non-finite quantity and unitPrice", () => {
    expect(() =>
      CreateNegotiationBodySchema.parse({
        baseline: [{ ...validLine, quantity: Number.POSITIVE_INFINITY }],
      }),
    ).toThrow();
    expect(() =>
      CreateNegotiationBodySchema.parse({
        baseline: [{ ...validLine, unitPrice: Number.NaN }],
      }),
    ).toThrow();
  });

  test("accepts a bounded baseline", async () => {
    const app = createApp();
    const res = await app.request("/api/negotiations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseline: [validLine], guidanceNote: "speed" }),
    });
    expect(res.status).toBe(202);
  });
});
