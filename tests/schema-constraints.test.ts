import { beforeAll, describe, expect, test } from "bun:test";
import { initDb, db } from "../server/db/client";
import { setSendEvent } from "../server/inngest/client";
import * as suppliersMod from "../server/modules/suppliers";
import {
  chatFiles,
  chatMessages,
  chatThreads,
  negotiationMessages,
  negotiations,
  poOutbox,
  purchaseOrders,
  quotationLines,
  quotationTiers,
  quotations,
  suppliers,
} from "../server/db/schema";

/** Schema constraint checks need migrations + seed suppliers only (no catalog fixture). */
beforeAll(async () => {
  setSendEvent(async () => ({ ids: ["test-event-id"] }));
  await initDb("pglite://memory");
  await suppliersMod.seed();
});

async function expectDbReject(fn: () => PromiseLike<unknown>) {
  let rejected = false;
  try {
    await fn();
  } catch {
    rejected = true;
  }
  expect(rejected).toBe(true);
}

describe("database enforces closed value sets", () => {
  test("rejects an invalid message role", async () => {
    await db().insert(chatThreads).values({ id: "thr_role", title: "role check" });
    await expectDbReject(() =>
      db()
        .insert(chatMessages)
        .values({
          id: "msg_bad_role",
          threadId: "thr_role",
          seq: 0,
          role: "system" as "user",
          content: "nope",
        }),
    );
  });
});

describe("database enforces numeric ranges", () => {
  test("rejects supplier quality outside its scale", async () => {
    await expectDbReject(() =>
      db()
        .insert(suppliers)
        .values({
          id: "sup_bad_quality",
          name: "Bad",
          role: "quoting",
          quality: 6,
          priceTier: "mid",
          leadTimeDays: 10,
          paymentTerms: "100% upfront",
          instalments: [{ pct: 100, when: "order" }],
        }),
    );
  });

  test("rejects non-positive lead_time_days", async () => {
    await expectDbReject(() =>
      db()
        .insert(suppliers)
        .values({
          id: "sup_bad_lead",
          name: "Bad lead",
          role: "quoting",
          quality: 4,
          priceTier: "mid",
          leadTimeDays: 0,
          paymentTerms: "100% upfront",
          instalments: [{ pct: 100, when: "order" }],
        }),
    );
  });
});

describe("database enforces foreign keys within a module", () => {
  test("rejects a message with an unknown thread_id", async () => {
    await expectDbReject(() =>
      db()
        .insert(chatMessages)
        .values({
          id: "msg_orphan",
          threadId: "thr_missing",
          seq: 0,
          role: "user",
          content: "orphan",
        }),
    );
  });

  test("rejects a quotation line with an unknown quotation_id", async () => {
    await expectDbReject(() =>
      db()
        .insert(quotationLines)
        .values({
          id: "line_orphan",
          quotationId: "q_missing",
          seq: 0,
          rawSku: "X",
          matchStatus: "exact",
          matchReason: "n/a",
        }),
    );
  });

  test("rejects a quotation tier with an unknown line_id", async () => {
    await expectDbReject(() =>
      db()
        .insert(quotationTiers)
        .values({
          id: "tier_orphan",
          lineId: "line_missing",
          minQty: 1,
          unitPrice: 1,
        }),
    );
  });

  test("rejects a negotiation message with an unknown negotiation_id", async () => {
    await expectDbReject(() =>
      db()
        .insert(negotiationMessages)
        .values({
          id: "nmsg_orphan",
          negotiationId: "neg_missing",
          speaker: "system",
          body: "orphan",
          seq: 0,
        }),
    );
  });

  test("rejects a po_outbox row with an unknown purchase_order_id", async () => {
    await expectDbReject(() =>
      db()
        .insert(poOutbox)
        .values({
          id: "out_orphan",
          purchaseOrderId: "po_missing",
          supplierId: "sup_1",
        }),
    );
  });
});

describe("database accepts valid constrained rows", () => {
  test("parent and child inserts succeed when values and FKs are valid", async () => {
    await db().insert(chatThreads).values({ id: "thr_ok", title: "ok" });
    await db()
      .insert(chatMessages)
      .values({ id: "msg_ok", threadId: "thr_ok", seq: 0, role: "user", content: "hi" });
    await db()
      .insert(chatFiles)
      .values({ id: "file_ok", threadId: "thr_ok", name: "a.csv", kind: "csv", content: "a,b\n1,2" });

    await db().insert(quotations).values({ id: "q_ok", fileName: "q.xlsx", currency: "USD" });
    await db()
      .insert(quotationLines)
      .values({
        id: "line_ok",
        quotationId: "q_ok",
        seq: 0,
        rawSku: "ABC",
        matchStatus: "exact",
        matchReason: "exact",
      });
    await db()
      .insert(quotationTiers)
      .values({ id: "tier_ok", lineId: "line_ok", minQty: 100, unitPrice: 1.5, discountPct: 0 });

    await db()
      .insert(negotiations)
      .values({ id: "neg_ok", status: "pending", guidanceNote: "", baseline: [] });
    await db()
      .insert(negotiationMessages)
      .values({ id: "nmsg_ok", negotiationId: "neg_ok", speaker: "brand", body: "hello", seq: 0 });

    await db()
      .insert(purchaseOrders)
      .values({
        id: "po_ok",
        negotiationId: "neg_ok",
        supplierId: "sup_1",
        status: "issued",
        leadTimeDays: 10,
        paymentTerms: "100% upfront",
        instalments: [{ pct: 100, when: "order" }],
        lines: [{ sku: "ABC", quantity: 1, unitPrice: 1 }],
        total: 1,
        sharePct: 100,
      });
    await db().insert(poOutbox).values({ id: "out_ok", purchaseOrderId: "po_ok", supplierId: "sup_1" });
  });
});
