import { beforeAll, describe, expect, test } from "bun:test";
import { createApp } from "../server/app";
import type { Quotation } from "../server/modules/quotes";
import { freshDb } from "./helpers";

const fixture = async (n: number) => {
  const file = Bun.file(new URL(`../fixtures/quotations/quotation_${n}.xlsx`, import.meta.url));
  if (!(await file.exists())) throw new Error(`fixtures/quotations/quotation_${n}.xlsx is missing.`);
  return file;
};

async function postQuotation(n: number) {
  const form = new FormData();
  const file = await fixture(n);
  form.append("file", new File([await file.arrayBuffer()], `quotation_${n}.xlsx`));
  const res = await createApp().request("/api/quotations", { method: "POST", body: form });
  if (res.status !== 201) throw new Error(`upload failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as Quotation;
}

async function getQuotation(id: string) {
  const res = await createApp().request(`/api/quotations/${id}`);
  expect(res.status).toBe(200);
  return (await res.json()) as Quotation;
}

beforeAll(freshDb);

describe("quotation review", () => {
  test("saving a guidance note persists it on the quotation", async () => {
    const q = await postQuotation(1);
    expect(q.guidanceNote).toBe("");
    expect(q.readyToNegotiate).toBe(true);

    const res = await createApp().request(`/api/quotations/${q.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ guidanceNote: "speed matters more than price" }),
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as Quotation;
    expect(updated.guidanceNote).toBe("speed matters more than price");
    expect((await getQuotation(q.id)).guidanceNote).toBe("speed matters more than price");
  });

  test("ambiguous lines block start until a candidate is picked", async () => {
    const q = await postQuotation(3);
    expect(q.readyToNegotiate).toBe(false);

    const ambiguous = q.lines.find((l) => l.match.status === "ambiguous");
    expect(ambiguous).toBeTruthy();
    const sku = ambiguous!.match.candidates[0]!;

    const bad = await createApp().request(`/api/quotations/${q.id}/start-negotiation`, { method: "POST" });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/ambiguous/i);

    const resolve = await createApp().request(`/api/quotations/${q.id}/lines/${ambiguous!.id}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sku }),
    });
    expect(resolve.status).toBe(200);
    const afterResolve = (await resolve.json()) as Quotation;
    const line = afterResolve.lines.find((l) => l.id === ambiguous!.id)!;
    expect(line.match.status).toBe("corrected");
    expect(line.match.sku).toBe(sku);
    expect(line.excluded).toBe(false);

    // Still blocked: unmatched lines must be excluded before negotiating.
    expect(afterResolve.readyToNegotiate).toBe(false);
  });

  test("unmatched lines can be excluded so negotiation can start", async () => {
    const q = await postQuotation(3);
    const ambiguous = q.lines.find((l) => l.match.status === "ambiguous")!;
    const unmatched = q.lines.filter((l) => l.match.status === "unmatched");
    expect(unmatched.length).toBeGreaterThan(0);

    await createApp().request(`/api/quotations/${q.id}/lines/${ambiguous.id}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sku: ambiguous.match.candidates[0] }),
    });

    for (const line of unmatched) {
      const res = await createApp().request(`/api/quotations/${q.id}/lines/${line.id}/exclude`, { method: "POST" });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Quotation;
      expect(body.lines.find((l) => l.id === line.id)?.excluded).toBe(true);
    }

    const ready = await getQuotation(q.id);
    expect(ready.readyToNegotiate).toBe(true);
    expect(ready.quantityAsk.kind).toBe("per-line");

    const blocked = await createApp().request(`/api/quotations/${q.id}/start-negotiation`, { method: "POST" });
    expect(blocked.status).toBe(400);

    const chosen = await createApp().request(`/api/quotations/${q.id}/quantity`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "per-line", bound: "lower", source: "option" }),
    });
    expect(chosen.status).toBe(200);

    const start = await createApp().request(`/api/quotations/${q.id}/start-negotiation`, { method: "POST" });
    expect(start.status).toBe(202);
    expect(((await start.json()) as { ok: boolean }).ok).toBe(true);
  });

  test("resolve rejects a SKU that is not a candidate", async () => {
    const q = await postQuotation(3);
    const ambiguous = q.lines.find((l) => l.match.status === "ambiguous")!;
    const res = await createApp().request(`/api/quotations/${q.id}/lines/${ambiguous.id}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sku: "NOT-A-CANDIDATE" }),
    });
    expect(res.status).toBe(400);
  });

  test("quotation_1 stays at the confirmed breakpoint instead of the larger tier", async () => {
    const q = await postQuotation(1);
    expect(q.quantityAsk.kind).toBe("order-tier");
    if (q.quantityAsk.kind !== "order-tier") return;
    expect(q.quantityAsk.prompt).toContain("500");
    expect(q.quantityAsk.prompt).toContain("5,000");

    const blocked = await createApp().request(`/api/quotations/${q.id}/start-negotiation`, { method: "POST" });
    expect(blocked.status).toBe(400);

    const vague = await createApp().request(`/api/quotations/${q.id}/quantity`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "text", text: "vai pelo mais barato" }),
    });
    expect(vague.status).toBe(200);
    const reading = (await vague.json()) as { needsConfirm: boolean; reading: string; proposal: { kind: string; minQty: number; reading: string } };
    expect(reading.needsConfirm).toBe(true);
    expect(reading.proposal.minQty).toBe(5000);

    const forged = await createApp().request(`/api/quotations/${q.id}/quantity`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "order-tier",
        minQty: 500,
        source: "text",
        confirm: true,
        reading: "Negotiate the whole order at 5,000 units.",
      }),
    });
    expect(forged.status).toBe(200);
    const saved = (await forged.json()) as Quotation;
    expect(saved.quantityDecision?.kind).toBe("order-tier");
    if (saved.quantityDecision?.kind === "order-tier") {
      expect(saved.quantityDecision.minQty).toBe(500);
      expect(saved.quantityDecision.reading).toContain("500");
      expect(saved.quantityDecision.reading).not.toContain("5,000");
    }

    const start = await createApp().request(`/api/quotations/${q.id}/start-negotiation`, { method: "POST" });
    expect(start.status).toBe(202);
    const { negotiationId } = (await start.json()) as { negotiationId: string };
    const negotiation = await createApp().request(`/api/negotiations/${negotiationId}`);
    expect(negotiation.status).toBe(200);
    const detail = (await negotiation.json()) as { baseline: { quantity: number }[] };
    expect(detail.baseline.every((l) => l.quantity === 500)).toBe(true);
  });

  test("exclude is only allowed for unmatched lines", async () => {
    const q = await postQuotation(1);
    const exact = q.lines.find((l) => l.match.status === "exact")!;
    const res = await createApp().request(`/api/quotations/${q.id}/lines/${exact.id}/exclude`, { method: "POST" });
    expect(res.status).toBe(400);
  });
});
