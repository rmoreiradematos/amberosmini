import { afterEach, describe, expect, test } from "bun:test";
import { setFakeResponder, type FakeCall } from "../server/ai/fake-model";
import { resolveModel } from "../server/ai/models";

/**
 * Default fake model must drive negotiation tool calls without a scripted
 * responder, so `MODEL_*=fake` can run the upload→PO path (e2e / demos).
 */

afterEach(() => setFakeResponder(null));

async function generate(tools: string[], prompt: string, system = "") {
  const model = resolveModel("fake");
  const result = await model.doGenerate({
    prompt: [
      ...(system ? [{ role: "system" as const, content: system }] : []),
      { role: "user" as const, content: [{ type: "text" as const, text: prompt }] },
    ],
    tools: tools.map((name) => ({ type: "function" as const, name, description: name, inputSchema: {} })),
  } as never);
  return result;
}

describe("fake model default negotiation tools", () => {
  test("submit_offer emits a tool call built from BASELINE LINES in the prompt", async () => {
    const baseline = [
      { sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: 7 },
      { sku: "OPP017-LGR-28-28", quantity: 1000, unitPrice: 45 },
    ];
    const result = await generate(
      ["submit_offer"],
      `Submit your opening offer.\n\nBASELINE LINES (sku, qty, unit price):\n${JSON.stringify(baseline)}`,
      "You are Supplier 1, negotiating. Your standard lead time is 50 days. Your standard payment terms are 33/33/33.",
    );
    const tool = result.content.find((c) => c.type === "tool-call");
    expect(tool).toBeTruthy();
    expect(tool).toMatchObject({ type: "tool-call", toolName: "submit_offer" });
    const args = JSON.parse((tool as { input: string }).input) as {
      leadTimeDays: number;
      paymentTerms: string;
      lines: { sku: string; quantity: number; unitPrice: number }[];
    };
    expect(args.leadTimeDays).toBe(50);
    expect(args.paymentTerms).toBe("33/33/33");
    expect(args.lines).toEqual(baseline.map((l) => ({ sku: l.sku, quantity: l.quantity, unitPrice: l.unitPrice })));
  });

  test("counter_offer targets the supplier in the SUPPLIER OFFER payload", async () => {
    const baseline = [{ sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: 7 }];
    const supplierOffer = {
      supplierId: "sup_3",
      leadTimeDays: 15,
      paymentTerms: "100% upfront",
      instalments: [{ pct: 100, when: "order" }],
      lines: baseline.map((l) => ({ ...l, unitPrice: 7.7 })),
    };
    const result = await generate(
      ["counter_offer"],
      `Counter the supplier.\n\nBASELINE:\n${JSON.stringify(baseline)}\n\nSUPPLIER OFFER:\n${JSON.stringify(supplierOffer)}`,
    );
    const tool = result.content.find((c) => c.type === "tool-call");
    expect(tool).toMatchObject({ type: "tool-call", toolName: "counter_offer" });
    const args = JSON.parse((tool as { input: string }).input) as { supplierId: string; lines: unknown[] };
    expect(args.supplierId).toBe("sup_3");
    expect(args.lines).toHaveLength(1);
  });

  test("a scripted responder still overrides the default", async () => {
    const calls: FakeCall[] = [];
    setFakeResponder((call) => {
      calls.push(call);
      return "scripted-pong";
    });
    const result = await generate(["submit_offer"], "anything");
    expect(calls).toHaveLength(1);
    expect(result.content).toEqual([{ type: "text", text: "scripted-pong" }]);
  });
});
