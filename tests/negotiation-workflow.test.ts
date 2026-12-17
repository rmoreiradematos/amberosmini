import { InngestTestEngine } from "@inngest/test";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { setFakeResponder, type FakeCall } from "../server/ai/fake-model";
import { createApp } from "../server/app";
import { db } from "../server/db/client";
import { setSendEvent } from "../server/inngest/client";
import { runNegotiation } from "../server/inngest/negotiation";
import { PERSONAS, create, get, type BaselineLine, type Offer } from "../server/modules/negotiation";
import { CreateNegotiationBodySchema } from "../server/modules/negotiation/offer";
import { freshDb } from "./helpers";

/**
 * Stage 4 (workflow card): negotiation/started → Inngest rounds with one
 * step.run per agent turn; messages and offers persist for the live transcript.
 */

const baseline: BaselineLine[] = [
  { sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: 7 },
  { sku: "OPP017-LGR-28-28", quantity: 1000, unitPrice: 45 },
];

beforeAll(freshDb);
afterEach(() => {
  setFakeResponder(null);
  setSendEvent(async () => ({ ids: ["test-event-id"] }));
});

function scriptToolTurns(replies: Array<{ toolName: string; args: unknown } | string>) {
  const calls: FakeCall[] = [];
  let i = 0;
  setFakeResponder((call) => {
    calls.push(call);
    const reply = replies[i++] ?? "done";
    if (typeof reply === "string") return reply;
    return { toolCalls: [{ toolName: reply.toolName, args: reply.args }] };
  });
  return calls;
}

function openingQueue(): Array<{ toolName: string; args: unknown } | string> {
  const queue: Array<{ toolName: string; args: unknown } | string> = [];
  for (const id of ["sup_1", "sup_2", "sup_3"] as const) {
    const p = PERSONAS[id];
    queue.push({
      toolName: "submit_offer",
      args: {
        leadTimeDays: p.leadTimeDays,
        paymentTerms: p.paymentTerms,
        instalments: p.instalments,
        lines: baseline.map((l) => ({
          sku: l.sku,
          quantity: l.quantity,
          unitPrice: Number((l.unitPrice * p.openPriceMultiplier).toFixed(4)),
        })),
        message: `${id} opening`,
      },
    });
    queue.push("submitted");
  }
  queue.push({
    toolName: "counter_offer",
    args: {
      supplierId: "sup_3",
      leadTimeDays: 12,
      paymentTerms: "30/70",
      instalments: [
        { pct: 30, when: "order" },
        { pct: 70, when: "shipment" },
      ],
      lines: baseline.map((l) => ({ sku: l.sku, quantity: l.quantity, unitPrice: l.unitPrice * 0.98 })),
      message: "Need faster delivery",
    },
  });
  queue.push("countered");
  queue.push({
    toolName: "submit_offer",
    args: {
      leadTimeDays: 14,
      paymentTerms: "30/70",
      instalments: [
        { pct: 30, when: "order" },
        { pct: 70, when: "shipment" },
      ],
      lines: baseline.map((l) => ({
        sku: l.sku,
        quantity: l.quantity,
        unitPrice: Number((l.unitPrice * PERSONAS.sup_3.openPriceMultiplier * 0.97).toFixed(4)),
      })),
      message: "moved on price and terms",
    },
  });
  queue.push("conceded");
  return queue;
}

function offerTotal(offer: Offer): number {
  return offer.lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0);
}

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

describe("negotiation/started Inngest workflow", () => {
  test("runs one step.run per agent turn, stores messages and offers, and exposes a live transcript with the best offer", async () => {
    const created = await create({ baseline, guidanceNote: "speed matters more than price", emit: false });
    expect(created.status).toBe("pending");

    scriptToolTurns(openingQueue());

    const engine = new InngestTestEngine({
      function: runNegotiation,
      events: [{ name: "negotiation/started", data: { negotiationId: created.id } }],
    });
    const { result, ctx } = await engine.execute();

    expect(result).toMatchObject({ ok: true, negotiationId: created.id, status: "completed" });

    // Agent turns each get their own step.run (plus load/complete bookkeeping steps).
    // Inngest hashes step ids in `state`; assert human-readable ids via step.run spies.
    const stepIds = (ctx.step.run as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => c[0]);
    // Agent and persist are separate step.runs so a crash after the DB write
    // cannot re-run the model and duplicate offers on retry.
    expect(stepIds.filter((id) => String(id).startsWith("round-"))).toEqual([
      "round-1-supplier-sup_1-agent",
      "round-1-supplier-sup_1-persist",
      "round-1-supplier-sup_2-agent",
      "round-1-supplier-sup_2-persist",
      "round-1-supplier-sup_3-agent",
      "round-1-supplier-sup_3-persist",
      "round-1-brand-counter-agent",
      "round-1-brand-counter-persist",
      "round-2-supplier-sup_3-agent",
      "round-2-supplier-sup_3-persist",
    ]);
    expect(stepIds).toContain("load-negotiation");
    expect(stepIds).toContain("mark-completed");

    const detail = await get(created.id);
    expect(detail).not.toBeNull();
    expect(detail!.status).toBe("completed");
    expect(detail!.messages.length).toBeGreaterThanOrEqual(5);
    expect(detail!.offers.filter((o) => o.speaker === "supplier")).toHaveLength(4);
    expect(detail!.offers.some((o) => o.speaker === "brand")).toBe(true);

    // Transcript is grouped per supplier for the live UI.
    expect(Object.keys(detail!.transcriptBySupplier).sort()).toEqual(["sup_1", "sup_2", "sup_3"]);
    expect(detail!.transcriptBySupplier["sup_3"]?.length ?? 0).toBeGreaterThanOrEqual(2);

    // Best offer is the lowest total among the latest supplier offer per supplier.
    expect(detail!.bestOffer).not.toBeNull();
    expect(detail!.bestOffer!.supplierId).toBeDefined();
    const totals = (["sup_1", "sup_2", "sup_3"] as const).map((id) => {
      const latest = [...detail!.offers].reverse().find((o) => o.speaker === "supplier" && o.supplierId === id);
      expect(latest).toBeDefined();
      return { id, total: offerTotal(latest!.offer) };
    });
    const expectedBest = totals.reduce((a, b) => (b.total < a.total ? b : a));
    expect(detail!.bestOffer!.supplierId).toBe(expectedBest.id);
    expect(detail!.bestOffer!.total).toBe(expectedBest.total);

    // HTTP surface used by the negotiation page (poll for live updates).
    const app = createApp();
    const list = (await (await app.request("/api/negotiations")).json()) as { id: string }[];
    expect(list.some((n) => n.id === created.id)).toBe(true);
    const http = (await (await app.request(`/api/negotiations/${created.id}`)).json()) as {
      bestOffer: { supplierId: string; total: number } | null;
      transcriptBySupplier: Record<string, unknown[]>;
    };
    expect(http.bestOffer?.supplierId).toBe(expectedBest.id);
    expect(Object.keys(http.transcriptBySupplier).sort()).toEqual(["sup_1", "sup_2", "sup_3"]);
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
