import { InngestTestEngine } from "@inngest/test";
import { beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { createApp } from "../server/app";
import { db } from "../server/db/client";
import { setSendEvent } from "../server/inngest/client";
import { onPoCreated } from "../server/inngest/purchasing";
import {
  appendOffer,
  create,
  get,
  setStatus,
  type BaselineLine,
  type Offer,
} from "../server/modules/negotiation";
import * as purchasing from "../server/modules/purchasing";
import { freshDb } from "./helpers";

/**
 * Stage 6: convert a completed negotiation into one PO per awarded supplier,
 * idempotently, with po/created post-commit effects.
 */

const baseline: BaselineLine[] = [
  { sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: 7 },
  { sku: "OPP017-LGR-28-28", quantity: 1000, unitPrice: 45 },
];

function offer(supplierId: string, over: Partial<Offer> & { unitPriceMult?: number } = {}): Offer {
  return {
    supplierId,
    leadTimeDays: over.leadTimeDays ?? 50,
    paymentTerms: over.paymentTerms ?? "33/33/33",
    instalments: over.instalments ?? [
      { pct: 33.34, when: "order" },
      { pct: 33.33, when: "production" },
      { pct: 33.33, when: "shipment" },
    ],
    lines: over.lines ?? baseline.map((l) => ({ ...l, unitPrice: l.unitPrice * (over.unitPriceMult ?? 1) })),
    message: over.message,
  };
}

/** Completed negotiation with three supplier offers so scoring has a winner. */
async function completedNegotiation(guidanceNote = "prefer quality"): Promise<string> {
  const n = await create({ baseline, guidanceNote, emit: false });
  await appendOffer({
    negotiationId: n.id,
    supplierId: "sup_1",
    speaker: "supplier",
    round: 1,
    offer: offer("sup_1", { leadTimeDays: 50, unitPriceMult: 1.0, paymentTerms: "33/33/33" }),
  });
  await appendOffer({
    negotiationId: n.id,
    supplierId: "sup_2",
    speaker: "supplier",
    round: 1,
    offer: offer("sup_2", {
      leadTimeDays: 25,
      unitPriceMult: 1.2,
      paymentTerms: "40/60",
      instalments: [
        { pct: 40, when: "order" },
        { pct: 60, when: "shipment" },
      ],
    }),
  });
  await appendOffer({
    negotiationId: n.id,
    supplierId: "sup_3",
    speaker: "supplier",
    round: 1,
    offer: offer("sup_3", {
      leadTimeDays: 15,
      unitPriceMult: 1.05,
      paymentTerms: "100% upfront",
      instalments: [{ pct: 100, when: "order" }],
    }),
  });
  await setStatus(n.id, "completed");
  return n.id;
}

beforeAll(freshDb);

describe("purchasing schema", () => {
  test("the purchasing Postgres schema exists", async () => {
    const r = await db().execute(sql`select schema_name from information_schema.schemata where schema_name = 'purchasing'`);
    expect((r as unknown as { rows: { schema_name: string }[] }).rows).toEqual([{ schema_name: "purchasing" }]);
  });
});

describe("convert recommendation to purchase orders", () => {
  test("commits one PO per awarded supplier and marks the negotiation converted", async () => {
    const negotiationId = await completedNegotiation();
    const events: unknown[] = [];
    setSendEvent(async (payload) => {
      events.push(payload);
      return { ids: ["evt-1"] };
    });

    const result = await purchasing.convert(negotiationId, "key-first");
    expect(result.purchaseOrders.length).toBeGreaterThanOrEqual(1);
    for (const po of result.purchaseOrders) {
      expect(po.negotiationId).toBe(negotiationId);
      expect(po.status).toBe("issued");
      expect(po.supplierId).toBeTruthy();
      expect(po.lines.length).toBeGreaterThan(0);
      expect(po.total).toBeGreaterThan(0);
      expect(po.leadTimeDays).toBeGreaterThan(0);
      expect(po.paymentTerms.length).toBeGreaterThan(0);
    }

    const n = await get(negotiationId);
    expect(n?.status).toBe("converted");

    expect(events.some((e) => (e as { name?: string }).name === "po/created")).toBe(true);
  });

  test("the same idempotency key creates nothing twice", async () => {
    const negotiationId = await completedNegotiation();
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
    const negotiationId = await completedNegotiation();
    setSendEvent(async () => ({ ids: ["evt"] }));

    const first = await purchasing.convert(negotiationId, "key-a");
    const second = await purchasing.convert(negotiationId, "key-b");

    expect(second.purchaseOrders.map((p) => p.id).sort()).toEqual(first.purchaseOrders.map((p) => p.id).sort());
    expect(second.alreadyConverted).toBe(true);

    const listed = await purchasing.list();
    expect(listed.filter((p) => p.negotiationId === negotiationId).length).toBe(first.purchaseOrders.length);
  });

  test("replay after a post-commit relay crash still sends po/created", async () => {
    const negotiationId = await completedNegotiation();
    let crash = true;
    const events: unknown[] = [];
    setSendEvent(async (payload) => {
      if (crash) throw new Error("relay crashed");
      events.push(payload);
      return { ids: ["evt"] };
    });

    await expect(purchasing.convert(negotiationId, "crash-replay-key")).rejects.toThrow("relay crashed");

    crash = false;
    const replay = await purchasing.convert(negotiationId, "crash-replay-key");
    expect(replay.replayed).toBe(true);
    expect(events.some((e) => (e as { name?: string }).name === "po/created")).toBe(true);
  });

  test("alreadyConverted retry after a post-commit relay crash still sends po/created", async () => {
    const negotiationId = await completedNegotiation();
    let crash = true;
    const events: unknown[] = [];
    setSendEvent(async (payload) => {
      if (crash) throw new Error("relay crashed");
      events.push(payload);
      return { ids: ["evt"] };
    });

    await expect(purchasing.convert(negotiationId, "crash-key-a")).rejects.toThrow("relay crashed");

    crash = false;
    const second = await purchasing.convert(negotiationId, "crash-key-b");
    expect(second.alreadyConverted).toBe(true);
    expect(events.some((e) => (e as { name?: string }).name === "po/created")).toBe(true);
  });

  test("POST /negotiations/:id/purchase-orders requires Idempotency-Key and is idempotent", async () => {
    const negotiationId = await completedNegotiation();
    setSendEvent(async () => ({ ids: ["evt"] }));
    const app = createApp();

    const missing = await app.request(`/api/negotiations/${negotiationId}/purchase-orders`, { method: "POST" });
    expect(missing.status).toBe(400);

    const headers = { "Idempotency-Key": "http-key-1", "Content-Type": "application/json" };
    const a = await app.request(`/api/negotiations/${negotiationId}/purchase-orders`, { method: "POST", headers, body: "{}" });
    expect(a.status).toBe(201);
    const bodyA = (await a.json()) as { purchaseOrders: { id: string }[] };
    expect(bodyA.purchaseOrders.length).toBeGreaterThanOrEqual(1);

    const b = await app.request(`/api/negotiations/${negotiationId}/purchase-orders`, { method: "POST", headers, body: "{}" });
    expect(b.status).toBe(200);
    const bodyB = (await b.json()) as { purchaseOrders: { id: string }[] };
    expect(bodyB.purchaseOrders.map((p) => p.id).sort()).toEqual(bodyA.purchaseOrders.map((p) => p.id).sort());
  });

  test("GET /purchase-orders lists POs and GET /purchase-orders/:id returns detail", async () => {
    const negotiationId = await completedNegotiation();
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
    };
    expect(detail.id).toBe(purchaseOrders[0]!.id);
    expect(detail.lines.length).toBeGreaterThan(0);
    expect(detail.status).toBe("issued");
  });
});

describe("po/created Inngest effects", () => {
  test("runs the supplier notification stub", async () => {
    const engine = new InngestTestEngine({ function: onPoCreated });
    const { result } = await engine.execute({
      events: [{ name: "po/created", data: { purchaseOrderId: "po_test", supplierId: "sup_1" } }],
    });
    expect(result).toMatchObject({ ok: true, purchaseOrderId: "po_test", notified: true });
  });
});
