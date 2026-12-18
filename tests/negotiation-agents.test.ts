import { afterEach, describe, expect, test } from "bun:test";
import { setFakeResponder, type FakeCall } from "../server/ai/fake-model";
import {
  OfferSchema,
  PERSONAS,
  applyConcession,
  assertAboveFloor,
  brandAgent,
  brandInstructions,
  floorUnitPrice,
  negotiate,
  runBrandTurn,
  runSupplierTurn,
  supplierAgent,
  supplierInstructions,
  type BaselineLine,
  type Offer,
} from "../server/modules/negotiation";

/**
 * Stage 4 (first card): supplier personas + brand agent.
 * Floor prices and concession rules live in code; every offer is Zod-validated;
 * the fake model scripts the whole exchange without a network call.
 */

const baseline: BaselineLine[] = [
  { sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: 7 },
  { sku: "OPP017-LGR-28-28", quantity: 1000, unitPrice: 45 },
];

afterEach(() => setFakeResponder(null));

/** Script tool-calling agents: first model call submits a tool; second closes the turn. */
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

const sampleOffer = (over: Partial<Offer> & Pick<Offer, "supplierId">): Offer => ({
  supplierId: over.supplierId,
  leadTimeDays: over.leadTimeDays ?? 50,
  paymentTerms: over.paymentTerms ?? "33/33/33",
  instalments: over.instalments ?? [
    { pct: 33.34, when: "order" },
    { pct: 33.33, when: "production" },
    { pct: 33.33, when: "shipment" },
  ],
  lines: over.lines ?? baseline.map((l) => ({ sku: l.sku, quantity: l.quantity, unitPrice: l.unitPrice })),
  message: over.message,
});

describe("supplier personas", () => {
  test("S1, S2 and S3 match the brief (quality, price position, lead time, terms)", () => {
    expect(PERSONAS.sup_1).toMatchObject({
      supplierId: "sup_1",
      quality: 4.0,
      priceTier: "cheapest",
      leadTimeDays: 50,
      paymentTerms: "33/33/33",
    });
    expect(PERSONAS.sup_2).toMatchObject({
      supplierId: "sup_2",
      quality: 4.7,
      priceTier: "premium",
      leadTimeDays: 25,
      paymentTerms: "40/60",
    });
    expect(PERSONAS.sup_3).toMatchObject({
      supplierId: "sup_3",
      quality: 4.0,
      priceTier: "mid",
      leadTimeDays: 15,
      paymentTerms: "100% upfront",
    });
  });

  test("each persona has a floor price and concession rules in code", () => {
    for (const id of ["sup_1", "sup_2", "sup_3"] as const) {
      const p = PERSONAS[id];
      expect(p.floorPriceMultiplier).toBeGreaterThan(0);
      expect(p.floorPriceMultiplier).toBeLessThan(1.5);
      expect(p.concessions.maxPriceCutPerRound).toBeGreaterThan(0);
      expect(p.concessions.minLeadTimeDays).toBeGreaterThan(0);
    }
    // Cheapest opens lowest; premium's floor stays above mid and cheap.
    expect(PERSONAS.sup_1.openPriceMultiplier).toBeLessThan(PERSONAS.sup_3.openPriceMultiplier);
    expect(PERSONAS.sup_3.openPriceMultiplier).toBeLessThan(PERSONAS.sup_2.openPriceMultiplier);
    expect(PERSONAS.sup_1.floorPriceMultiplier).toBeLessThan(PERSONAS.sup_2.floorPriceMultiplier);
  });

  test("floor multipliers and concession numbers are not leaked into agent prompts", () => {
    for (const id of ["sup_1", "sup_2", "sup_3"] as const) {
      const p = PERSONAS[id];
      const prompt = supplierInstructions(p);
      expect(prompt).not.toContain(String(p.floorPriceMultiplier));
      expect(prompt).not.toContain(String(p.concessions.maxPriceCutPerRound));
      expect(prompt).not.toMatch(/floor/i);
      expect(prompt).toContain(p.paymentTerms);
      expect(prompt).toContain(String(p.leadTimeDays));
    }
  });
});

describe("offer schema and floor enforcement", () => {
  test("OfferSchema accepts a well-formed offer and rejects missing lines", () => {
    const ok = OfferSchema.safeParse(sampleOffer({ supplierId: "sup_1" }));
    expect(ok.success).toBe(true);
    const bad = OfferSchema.safeParse({ supplierId: "sup_1", leadTimeDays: 10, paymentTerms: "x", instalments: [], lines: [] });
    expect(bad.success).toBe(false);
  });

  test("assertAboveFloor rejects a unit price below the persona floor", () => {
    const floor = floorUnitPrice(PERSONAS.sup_1, 7);
    const under = sampleOffer({
      supplierId: "sup_1",
      lines: [{ sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: floor - 0.01 }],
    });
    expect(() => assertAboveFloor(under, PERSONAS.sup_1, baseline)).toThrow(/floor/i);
    const atFloor = sampleOffer({
      supplierId: "sup_1",
      lines: baseline.map((l) => ({ sku: l.sku, quantity: l.quantity, unitPrice: floorUnitPrice(PERSONAS.sup_1, l.unitPrice) })),
    });
    expect(() => assertAboveFloor(atFloor, PERSONAS.sup_1, baseline)).not.toThrow();
  });

  test("applyConcession never drops a line below the floor", () => {
    const open = sampleOffer({
      supplierId: "sup_2",
      leadTimeDays: 25,
      paymentTerms: "40/60",
      instalments: [
        { pct: 40, when: "order" },
        { pct: 60, when: "shipment" },
      ],
      lines: baseline.map((l) => ({
        sku: l.sku,
        quantity: l.quantity,
        unitPrice: Number((l.unitPrice * PERSONAS.sup_2.openPriceMultiplier).toFixed(4)),
      })),
    });
    const brandAsk = sampleOffer({
      supplierId: "sup_2",
      leadTimeDays: 10,
      paymentTerms: "10/90",
      instalments: [
        { pct: 10, when: "order" },
        { pct: 90, when: "shipment" },
      ],
      lines: baseline.map((l) => ({ sku: l.sku, quantity: l.quantity, unitPrice: l.unitPrice * 0.5 })),
    });
    // Many concession steps still cannot undercut the floor.
    let current = open;
    for (let i = 0; i < 20; i++) current = applyConcession(PERSONAS.sup_2, current, brandAsk, baseline);
    expect(() => assertAboveFloor(current, PERSONAS.sup_2, baseline)).not.toThrow();
    for (const line of current.lines) {
      const base = baseline.find((b) => b.sku === line.sku)!;
      expect(line.unitPrice).toBeGreaterThanOrEqual(floorUnitPrice(PERSONAS.sup_2, base.unitPrice));
    }
    expect(current.leadTimeDays).toBeGreaterThanOrEqual(PERSONAS.sup_2.concessions.minLeadTimeDays);
  });
});

describe("Mastra agents with fake model", () => {
  test("supplier and brand agents are distinct Mastra agents wired for each role", () => {
    const s1 = supplierAgent("sup_1");
    const s2 = supplierAgent("sup_2");
    const b = brandAgent("speed first");
    expect(s1.id).toBe("supplier-sup_1");
    expect(s2.id).toBe("supplier-sup_2");
    expect(b.id).toBe("brand-negotiator");
    expect(s1.name).toBe("Supplier 1");
    expect(s2.name).toBe("Supplier 2");
    expect(b.name).toMatch(/brand/i);
  });

  test("runSupplierTurn returns a Zod-validated offer from submit_offer; below-floor tool input is rejected", async () => {
    const floor = floorUnitPrice(PERSONAS.sup_1, 7);
    const calls = scriptToolTurns([
      {
        toolName: "submit_offer",
        args: {
          leadTimeDays: 50,
          paymentTerms: "33/33/33",
          instalments: [
            { pct: 33.34, when: "order" },
            { pct: 33.33, when: "production" },
            { pct: 33.33, when: "shipment" },
          ],
          lines: [
            { sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: floor - 1 },
            { sku: "OPP017-LGR-28-28", quantity: 1000, unitPrice: floorUnitPrice(PERSONAS.sup_1, 45) },
          ],
          message: "opening",
        },
      },
      "I cannot go that low.",
    ]);
    await expect(runSupplierTurn({ supplierId: "sup_1", baseline, prompt: "Submit your opening offer." })).rejects.toThrow(/floor/i);
    expect(calls.length).toBeGreaterThan(0);
  });

  test("runSupplierTurn accepts an offer at or above the floor via submit_offer", async () => {
    const lines = baseline.map((l) => ({
      sku: l.sku,
      quantity: l.quantity,
      unitPrice: floorUnitPrice(PERSONAS.sup_1, l.unitPrice),
    }));
    scriptToolTurns([
      {
        toolName: "submit_offer",
        args: {
          leadTimeDays: 50,
          paymentTerms: "33/33/33",
          instalments: [
            { pct: 33.34, when: "order" },
            { pct: 33.33, when: "production" },
            { pct: 33.33, when: "shipment" },
          ],
          lines,
          message: "best I can do",
        },
      },
      "Offer submitted.",
    ]);
    const offer = await runSupplierTurn({ supplierId: "sup_1", baseline, prompt: "Submit your opening offer." });
    expect(offer.supplierId).toBe("sup_1");
    expect(offer.lines).toEqual(lines);
    expect(offer.leadTimeDays).toBe(50);
  });

  test("runBrandTurn counters with counter_offer and the guidance note is in the brand prompt", async () => {
    const guidance = "prioritise lead time over price";
    expect(brandInstructions(guidance)).toContain(guidance);

    const supplierOffer = sampleOffer({
      supplierId: "sup_3",
      leadTimeDays: 15,
      paymentTerms: "100% upfront",
      instalments: [{ pct: 100, when: "order" }],
      lines: baseline.map((l) => ({
        sku: l.sku,
        quantity: l.quantity,
        unitPrice: Number((l.unitPrice * PERSONAS.sup_3.openPriceMultiplier).toFixed(4)),
      })),
    });

    scriptToolTurns([
      {
        toolName: "counter_offer",
        args: {
          supplierId: "sup_3",
          leadTimeDays: 12,
          paymentTerms: "50/50",
          instalments: [
            { pct: 50, when: "order" },
            { pct: 50, when: "shipment" },
          ],
          lines: baseline.map((l) => ({ sku: l.sku, quantity: l.quantity, unitPrice: l.unitPrice })),
          message: "Need faster and staged payment",
        },
      },
      "Counter sent.",
    ]);

    const counter = await runBrandTurn({
      baseline,
      guidanceNote: guidance,
      supplierOffer,
      prompt: "Counter this supplier offer.",
    });
    expect(counter.supplierId).toBe("sup_3");
    expect(counter.leadTimeDays).toBe(12);
    expect(counter.paymentTerms).toBe("50/50");
    expect(counter.lines[0]?.unitPrice).toBe(7);
  });
});

describe("commercial offer validation invariants", () => {
  test("rejects incomplete offers missing a baseline SKU", async () => {
    scriptToolTurns([
      {
        toolName: "submit_offer",
        args: {
          leadTimeDays: 50,
          paymentTerms: "33/33/33",
          instalments: [
            { pct: 33.34, when: "order" },
            { pct: 33.33, when: "production" },
            { pct: 33.33, when: "shipment" },
          ],
          // Missing OPP017-LGR-28-28
          lines: [{ sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: 7 }],
        },
      },
      "Incomplete offer.",
    ]);
    await expect(runSupplierTurn({ supplierId: "sup_1", baseline, prompt: "Submit opening." })).rejects.toThrow(
      /Missing required baseline SKU/i,
    );
  });

  test("rejects duplicate SKUs, invalid instalment sums, and below-minimum lead times", async () => {
    scriptToolTurns([
      {
        toolName: "submit_offer",
        args: {
          leadTimeDays: 20, // sup_1 minLeadTimeDays is 40
          paymentTerms: "50/50",
          instalments: [
            { pct: 50, when: "order" },
            { pct: 30, when: "shipment" }, // sums to 80%
          ],
          lines: [
            { sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: 7 },
            { sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: 7 },
            { sku: "OPP017-LGR-28-28", quantity: 1000, unitPrice: 45 },
          ],
        },
      },
      "Invalid.",
    ]);
    await expect(runSupplierTurn({ supplierId: "sup_1", baseline, prompt: "Submit opening." })).rejects.toThrow(
      /instalments must total 100%|Duplicate SKU|minimum feasible lead time/i,
    );
  });

  test("allows an agent to recover on retry when submit_offer returns a structured rejection", async () => {
    const validLines = baseline.map((l) => ({
      sku: l.sku,
      quantity: l.quantity,
      unitPrice: Number((l.unitPrice * PERSONAS.sup_1.openPriceMultiplier).toFixed(4)),
    }));
    scriptToolTurns([
      // Attempt 1: missing SKU → rejected with structured error
      {
        toolName: "submit_offer",
        args: {
          leadTimeDays: 50,
          paymentTerms: "33/33/33",
          instalments: PERSONAS.sup_1.instalments,
          lines: [validLines[0]!],
        },
      },
      // Attempt 2: corrected offer with all baseline SKUs → accepted
      {
        toolName: "submit_offer",
        args: {
          leadTimeDays: 50,
          paymentTerms: "33/33/33",
          instalments: PERSONAS.sup_1.instalments,
          lines: validLines,
          message: "Corrected complete offer",
        },
      },
      "Submitted.",
    ]);
    const offer = await runSupplierTurn({ supplierId: "sup_1", baseline, prompt: "Submit opening." });
    expect(offer.lines).toHaveLength(2);
    expect(offer.message).toBe("Corrected complete offer");
  });

  test("brand turn prompt explicitly includes quality ratings for all three suppliers", async () => {
    const supplierOffer = sampleOffer({ supplierId: "sup_2", leadTimeDays: 25, paymentTerms: "40/60", instalments: PERSONAS.sup_2.instalments });
    const calls = scriptToolTurns([
      {
        toolName: "counter_offer",
        args: {
          supplierId: "sup_2",
          leadTimeDays: 22,
          paymentTerms: "40/60",
          instalments: PERSONAS.sup_2.instalments,
          lines: baseline.map((l) => ({ sku: l.sku, quantity: l.quantity, unitPrice: l.unitPrice })),
          message: "Counter to S2",
        },
      },
      "Sent.",
    ]);
    await runBrandTurn({
      baseline,
      guidanceNote: "Prioritize quality over cost",
      supplierOffer,
      prompt: "Counter Supplier 2.",
    });
    const combinedPrompt = `${calls[0]!.system}\n${calls[0]!.prompt}`;
    expect(combinedPrompt).toContain("4.7");
    expect(combinedPrompt).toContain("sup_1");
    expect(combinedPrompt).toContain("sup_2");
    expect(combinedPrompt).toContain("sup_3");
  });
});

describe("full bilateral negotiation on the fake model", () => {
  test("negotiate runs opening offers, bilateral brand counters, and revised offers for all three suppliers", async () => {
    const result = await negotiate({
      baseline,
      guidanceNote: "Prioritize quality and lead time over cost",
      supplierIds: ["sup_1", "sup_2", "sup_3"],
    });

    expect(result.opening).toHaveLength(3);
    expect(result.opening.map((o) => o.supplierId).sort()).toEqual(["sup_1", "sup_2", "sup_3"]);
    expect(result.brandCounters).toHaveLength(3);
    expect(result.brandCounters.map((o) => o.supplierId).sort()).toEqual(["sup_1", "sup_2", "sup_3"]);
    expect(result.revisions).toHaveLength(3);
    expect(result.revisions.map((o) => o.supplierId).sort()).toEqual(["sup_1", "sup_2", "sup_3"]);
    // Each supplier's revised offer should improve or hold within concession limits.
    for (const id of ["sup_1", "sup_2", "sup_3"] as const) {
      const open = result.opening.find((o) => o.supplierId === id)!;
      const rev = result.revisions.find((o) => o.supplierId === id)!;
      expect(rev.leadTimeDays).toBeGreaterThanOrEqual(PERSONAS[id].concessions.minLeadTimeDays);
      expect(rev.lines[0]!.unitPrice).toBeLessThanOrEqual(open.lines[0]!.unitPrice);
    }
  });
});
