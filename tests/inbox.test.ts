import { beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { createApp } from "../server/app";
import { db } from "../server/db/client";
import { setSendEvent } from "../server/inngest/client";
import {
  appendOffer,
  create,
  setStatus,
  type BaselineLine,
  type Offer,
} from "../server/modules/negotiation";
import * as inbox from "../server/modules/inbox";
import * as purchasing from "../server/modules/purchasing";
import { freshDb } from "./helpers";

/**
 * Inbox: decisions raised against a record. Converting a negotiation creates
 * an item that points at the new order; mark-done is idempotent.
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

async function completedNegotiation(guidanceNote = "prefer quality"): Promise<string> {
  const n = await create({ baseline, guidanceNote, emit: false });
  await appendOffer({
    negotiationId: n.id,
    supplierId: "sup_1",
    speaker: "supplier",
    round: 1,
    offer: offer("sup_1", { leadTimeDays: 50, unitPriceMult: 1.0 }),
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

describe("inbox schema", () => {
  test("the inbox Postgres schema exists", async () => {
    const r = await db().execute(sql`select schema_name from information_schema.schemata where schema_name = 'inbox'`);
    expect((r as unknown as { rows: { schema_name: string }[] }).rows).toEqual([{ schema_name: "inbox" }]);
  });
});

describe("inbox: convert raises an item for the new order", () => {
  test("converting a negotiation creates an inbox item that points at the new order", async () => {
    setSendEvent(async () => ({ ids: ["evt"] }));
    const negotiationId = await completedNegotiation();
    const { purchaseOrders } = await purchasing.convert(negotiationId, "inbox-convert-key");
    expect(purchaseOrders.length).toBeGreaterThanOrEqual(1);

    const grouped = await inbox.listGrouped();
    const orderItems = [...grouped.new, ...grouped.in_progress, ...grouped.done].filter((i) => i.module === "orders");
    for (const po of purchaseOrders) {
      const item = orderItems.find((i) => i.recordId === po.id);
      expect(item).toBeTruthy();
      expect(item!.title.length).toBeGreaterThan(0);
      expect(item!.status).toBe("new");
    }
  });

  test("finishing a negotiation raises one inbox item for that negotiation", async () => {
    const n = await create({ baseline, guidanceNote: "prefer quality", emit: false });
    await setStatus(n.id, "completed");

    const grouped = await inbox.listGrouped();
    const items = [...grouped.new, ...grouped.in_progress, ...grouped.done].filter(
      (i) => i.module === "negotiations" && i.recordId === n.id,
    );
    expect(items).toHaveLength(1);
    expect(items[0]!.status).toBe("new");
  });

  test("POST /negotiations/:id/purchase-orders creates an inbox item; mark done is idempotent", async () => {
    setSendEvent(async () => ({ ids: ["evt"] }));
    const negotiationId = await completedNegotiation();
    const app = createApp();

    const convertRes = await app.request(`/api/negotiations/${negotiationId}/purchase-orders`, {
      method: "POST",
      headers: { "Idempotency-Key": "inbox-http-key", "Content-Type": "application/json" },
      body: "{}",
    });
    expect(convertRes.status).toBe(201);
    const body = (await convertRes.json()) as { purchaseOrders: { id: string }[] };
    const poId = body.purchaseOrders[0]!.id;

    const listRes = await app.request("/api/inbox");
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      new: Array<{ id: string; module: string; recordId: string; status: string; title: string; owner: string | null }>;
      in_progress: Array<{ id: string }>;
      done: Array<{ id: string }>;
    };
    // Grouped by status; no fabricated variances / emails / dollar amounts on the payload.
    expect(listed.new).toBeArray();
    expect(listed.in_progress).toBeArray();
    expect(listed.done).toBeArray();
    for (const item of [...listed.new, ...listed.in_progress, ...listed.done]) {
      expect(item).not.toHaveProperty("variance");
      expect(item).not.toHaveProperty("email");
      expect(item).not.toHaveProperty("amount");
      expect(item).not.toHaveProperty("total");
    }

    const item = listed.new.find((i) => i.module === "orders" && i.recordId === poId);
    expect(item).toBeTruthy();

    const first = await app.request(`/api/inbox/${item!.id}/done`, { method: "POST" });
    expect(first.status).toBe(200);
    const doneOnce = (await first.json()) as { id: string; status: string };
    expect(doneOnce.status).toBe("done");

    const second = await app.request(`/api/inbox/${item!.id}/done`, { method: "POST" });
    expect(second.status).toBe(200);
    const doneTwice = (await second.json()) as { id: string; status: string };
    expect(doneTwice.status).toBe("done");
    expect(doneTwice.id).toBe(doneOnce.id);
  });
});
