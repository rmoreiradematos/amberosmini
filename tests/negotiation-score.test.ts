import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { setFakeResponder, type FakeCall } from "../server/ai/fake-model";
import { createApp } from "../server/app";
import {
  PERSONAS,
  explainRecommendation,
  landedCostPerUnit,
  parseGuidance,
  paymentCashImpact,
  recommend,
  type Offer,
  type ScoreCandidate,
} from "../server/modules/negotiation";
import type { Quotation } from "../server/modules/quotes";
import { freshDb } from "./helpers";

/**
 * Stage 5 (decision card): deterministic scoring over landed cost, lead time,
 * quality, payment-terms cash impact and fulfilment; brand agent explains with
 * the numbers it was given. Split awards when a supplier cannot cover 100%.
 */

const lines = [
  { sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: 7 },
  { sku: "OPP017-LGR-28-28", quantity: 1000, unitPrice: 45 },
];

const offer = (over: Partial<Offer> & Pick<Offer, "supplierId">): Offer => ({
  supplierId: over.supplierId,
  leadTimeDays: over.leadTimeDays ?? 50,
  paymentTerms: over.paymentTerms ?? "33/33/33",
  instalments: over.instalments ?? [
    { pct: 33.34, when: "order" },
    { pct: 33.33, when: "production" },
    { pct: 33.33, when: "shipment" },
  ],
  lines: over.lines ?? lines.map((l) => ({ ...l })),
  message: over.message,
});

function candidate(over: Partial<Offer> & Pick<Offer, "supplierId">, fulfilmentPct = 100): ScoreCandidate {
  const o = offer(over);
  const persona = PERSONAS[o.supplierId as keyof typeof PERSONAS];
  return {
    offer: o,
    quality: persona?.quality ?? 4,
    fulfilmentPct,
  };
}

afterEach(() => setFakeResponder(null));

describe("parseGuidance", () => {
  test("default weights sum to 1 and cover every criterion", () => {
    const g = parseGuidance("");
    const keys = ["landedCost", "leadTime", "quality", "paymentCash", "fulfilment"] as const;
    for (const k of keys) expect(g.weights[k]).toBeGreaterThan(0);
    const sum = keys.reduce((s, k) => s + g.weights[k], 0);
    expect(sum).toBeCloseTo(1, 5);
  });

  test("speed / lead-time guidance boosts leadTime weight over landedCost", () => {
    const balanced = parseGuidance("");
    const speed = parseGuidance("speed matters more than price");
    expect(speed.weights.leadTime).toBeGreaterThan(balanced.weights.leadTime);
    expect(speed.weights.leadTime).toBeGreaterThan(speed.weights.landedCost);
  });

  test("hard lead-time deadline becomes a constraint across natural phrasings", () => {
    expect(parseGuidance("must ship within 30 days").constraints.maxLeadTimeDays).toBe(30);
    expect(parseGuidance("30 day deadline.").constraints.maxLeadTimeDays).toBe(30);
    expect(parseGuidance("Must deliver within 20 days.").constraints.maxLeadTimeDays).toBe(20);
    expect(parseGuidance("Prioritize cost, but delivery cannot exceed 30 days.").constraints.maxLeadTimeDays).toBe(30);
    expect(
      parseGuidance("Prioritize quality and lead time over cost, with a maximum delivery deadline of 30 days.")
        .constraints.maxLeadTimeDays,
    ).toBe(30);
  });

  test("minimize upfront payment boosts paymentCash weight", () => {
    const balanced = parseGuidance("");
    const cash = parseGuidance("Minimize upfront payment.");
    expect(cash.weights.paymentCash).toBeGreaterThan(balanced.weights.paymentCash);
  });

  test("quality over cost boosts quality and de-emphasizes cost", () => {
    const g = parseGuidance("Prioritize quality and lead time over cost, with a maximum delivery deadline of 30 days.");
    expect(g.weights.quality).toBeGreaterThan(g.weights.landedCost);
    expect(g.weights.leadTime).toBeGreaterThan(g.weights.landedCost);
    expect(g.constraints.maxLeadTimeDays).toBe(30);
  });
});

describe("metric helpers", () => {
  test("landedCostPerUnit is quantity-weighted average unit price", () => {
    // (5000*7 + 1000*45) / 6000 = 80_000 / 6000 ≈ 13.333
    expect(landedCostPerUnit(offer({ supplierId: "sup_1" }))).toBeCloseTo(13.3333, 3);
  });

  test("paymentCashImpact is higher when cash leaves later", () => {
    const upfront = paymentCashImpact(
      offer({
        supplierId: "sup_3",
        leadTimeDays: 15,
        instalments: [{ pct: 100, when: "order" }],
      }),
    );
    const deferred = paymentCashImpact(
      offer({
        supplierId: "sup_2",
        leadTimeDays: 25,
        instalments: [
          { pct: 40, when: "order" },
          { pct: 60, when: "shipment" },
        ],
      }),
    );
    expect(deferred).toBeGreaterThan(upfront);
  });
});

describe("recommend", () => {
  test("picks a single supplier when one fully covers and scores best", () => {
    const result = recommend({
      guidanceNote: "prioritise lead time over price",
      candidates: [
        candidate({ supplierId: "sup_1", leadTimeDays: 50, lines: lines.map((l) => ({ ...l, unitPrice: l.unitPrice * 1.0 })) }),
        candidate({ supplierId: "sup_2", leadTimeDays: 25, lines: lines.map((l) => ({ ...l, unitPrice: l.unitPrice * 1.2 })) }),
        candidate({ supplierId: "sup_3", leadTimeDays: 15, lines: lines.map((l) => ({ ...l, unitPrice: l.unitPrice * 1.1 })) }),
      ],
    });
    expect(result.kind).toBe("single");
    expect(result.awards).toHaveLength(1);
    expect(result.awards[0]!.supplierId).toBe("sup_3");
    expect(result.awards[0]!.sharePct).toBe(100);
    expect(result.weights.leadTime).toBeGreaterThan(result.weights.landedCost);
    for (const s of result.scores) {
      expect(s.metrics.landedCostPerUnit).toBeGreaterThan(0);
      expect(s.normalized.fulfilment).toBeGreaterThanOrEqual(0);
      expect(s.normalized.fulfilment).toBeLessThanOrEqual(1);
    }
  });

  test("60% fulfilment curveball yields a split award covering 100%", () => {
    // S2 leads on quality/speed but can only fulfil 60%; the rest is awarded to another supplier.
    const withPersona = (id: keyof typeof PERSONAS, priceMul: number, fulfilmentPct: number): ScoreCandidate => {
      const p = PERSONAS[id];
      return {
        offer: offer({
          supplierId: id,
          leadTimeDays: p.leadTimeDays,
          paymentTerms: p.paymentTerms,
          instalments: p.instalments,
          lines: lines.map((l) => ({ ...l, unitPrice: Number((l.unitPrice * priceMul).toFixed(4)) })),
        }),
        quality: p.quality,
        fulfilmentPct,
      };
    };

    const result = recommend({
      guidanceNote: "prioritise quality and lead time; cover the full order",
      candidates: [
        withPersona("sup_1", 1.0, 100),
        withPersona("sup_2", 1.18, 60),
        withPersona("sup_3", 1.35, 100),
      ],
    });

    expect(result.kind).toBe("split");
    expect(result.awards).toHaveLength(2);
    const shares = Object.fromEntries(result.awards.map((a) => [a.supplierId, a.sharePct]));
    expect(shares.sup_2).toBe(60);
    const other = result.awards.find((a) => a.supplierId !== "sup_2")!;
    expect(other.sharePct).toBe(40);
    expect(result.awards.reduce((s, a) => s + a.sharePct, 0)).toBe(100);
    expect(result.awards.every((a) => a.sharePct > 0)).toBe(true);
  });

  test("hard max lead-time constraint drops ineligible sole winners", () => {
    const result = recommend({
      guidanceNote: "must ship within 30 days",
      candidates: [
        candidate({ supplierId: "sup_1", leadTimeDays: 50, lines: lines.map((l) => ({ ...l, unitPrice: 5 })) }),
        candidate({ supplierId: "sup_2", leadTimeDays: 25, lines: lines.map((l) => ({ ...l, unitPrice: 9 })) }),
        candidate({ supplierId: "sup_3", leadTimeDays: 15, lines: lines.map((l) => ({ ...l, unitPrice: 8 })) }),
      ],
    });
    expect(result.kind).toBe("single");
    expect(result.awards[0]!.supplierId).not.toBe("sup_1");
    expect(result.scores.find((s) => s.supplierId === "sup_1")?.eligible).toBe(false);
  });

  test("package lead time is max of shares, so a fast partial + slow filler cannot beat an honest cover", () => {
    // Share-blending lead time would let 60% @ 5d + 40% @ 90d look faster than a true 40d cover
    // when lead time is weighted heavily. Full coverage only arrives at max(lead).
    const result = recommend({
      guidanceNote: "prioritise lead time over price",
      candidates: [
        {
          offer: offer({
            supplierId: "sup_1",
            leadTimeDays: 40,
            lines: lines.map((l) => ({ ...l, unitPrice: 12 })),
            instalments: [{ pct: 100, when: "shipment" }],
          }),
          quality: 4.0,
          fulfilmentPct: 100,
        },
        {
          offer: offer({
            supplierId: "sup_2",
            leadTimeDays: 5,
            lines: lines.map((l) => ({ ...l, unitPrice: 10 })),
            instalments: [{ pct: 100, when: "shipment" }],
          }),
          quality: 5.0,
          fulfilmentPct: 60,
        },
        {
          offer: offer({
            supplierId: "sup_3",
            leadTimeDays: 90,
            lines: lines.map((l) => ({ ...l, unitPrice: 10 })),
            instalments: [{ pct: 100, when: "shipment" }],
          }),
          quality: 4.5,
          fulfilmentPct: 100,
        },
      ],
    });
    expect(result.awards.some((a) => a.supplierId === "sup_3")).toBe(false);
    expect(Math.max(...result.awards.map((a) => a.offer.leadTimeDays))).toBeLessThanOrEqual(40);
  });

  test("impossible hard constraint returns no_feasible_award instead of silently relaxing it", () => {
    const result = recommend({
      guidanceNote: "Must deliver within 5 days.",
      candidates: [
        candidate({ supplierId: "sup_1", leadTimeDays: 50 }),
        candidate({ supplierId: "sup_2", leadTimeDays: 25 }),
        candidate({ supplierId: "sup_3", leadTimeDays: 15 }),
      ],
    });
    expect(result.status).toBe("no_feasible_award");
    expect(result.kind).toBe("none");
    expect(result.awards).toEqual([]);
    expect(result.violations.length).toBeGreaterThan(0);
    expect(result.violations[0]).toMatch(/5-day/i);
  });

  test("quality preference changes the outcome away from the cheapest supplier", () => {
    const result = recommend({
      guidanceNote: "Quality matters more than price.",
      candidates: [
        candidate({ supplierId: "sup_1", leadTimeDays: 50, lines: lines.map((l) => ({ ...l, unitPrice: l.unitPrice * 0.95 })) }),
        candidate({
          supplierId: "sup_2",
          leadTimeDays: 25,
          paymentTerms: "40/60",
          instalments: [
            { pct: 40, when: "order" },
            { pct: 60, when: "shipment" },
          ],
          lines: lines.map((l) => ({ ...l, unitPrice: l.unitPrice * 1.15 })),
        }),
        candidate({
          supplierId: "sup_3",
          leadTimeDays: 15,
          paymentTerms: "100% upfront",
          instalments: [{ pct: 100, when: "order" }],
          lines: lines.map((l) => ({ ...l, unitPrice: l.unitPrice * 1.05 })),
        }),
      ],
    });
    expect(result.status).toBe("feasible");
    expect(result.awards[0]!.supplierId).toBe("sup_2");
  });

  test("explanation falls back deterministically if the model fails or hallucinates numbers", async () => {
    const decision = recommend({
      guidanceNote: "Prioritize quality and lead time over cost",
      candidates: [
        candidate({ supplierId: "sup_1", leadTimeDays: 50 }),
        candidate({ supplierId: "sup_2", leadTimeDays: 25 }, 60),
        candidate({ supplierId: "sup_3", leadTimeDays: 15 }),
      ],
    });
    // Model hallucinates a fake number (999999) → fallback must catch and replace it.
    setFakeResponder(() => "Recommend sup_2 with invented savings of $999999.");
    const text = await explainRecommendation({
      guidanceNote: "Prioritize quality and lead time over cost",
      recommendation: decision,
    });
    expect(text).not.toContain("999999");
    expect(text).toMatch(/Recommend|No feasible/i);
  });
});

describe("guidance weights in the quotation UI payload", () => {
  beforeAll(freshDb);

  test("PATCH guidance returns weights the UI can show", async () => {
    const file = Bun.file(new URL("../fixtures/quotations/quotation_1.xlsx", import.meta.url));
    if (!(await file.exists())) throw new Error("fixtures/quotations/quotation_1.xlsx is missing.");
    const form = new FormData();
    form.append("file", new File([await file.arrayBuffer()], "quotation_1.xlsx"));
    const created = await createApp().request("/api/quotations", { method: "POST", body: form });
    expect(created.status).toBe(201);
    const q = (await created.json()) as Quotation & { guidance?: { weights: Record<string, number> } };

    const res = await createApp().request(`/api/quotations/${q.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ guidanceNote: "speed matters more than price" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Quotation & {
      guidance: { weights: { leadTime: number; landedCost: number }; constraints: { maxLeadTimeDays?: number } };
    };
    expect(body.guidance.weights.leadTime).toBeGreaterThan(body.guidance.weights.landedCost);
    const sum = Object.values(body.guidance.weights).reduce((s, n) => s + n, 0);
    expect(sum).toBeCloseTo(1, 5);
  });
});

describe("explainRecommendation", () => {
  test("brand agent prompt includes scores and the explanation cites the numbers", async () => {
    const decision = recommend({
      guidanceNote: "speed matters more than price",
      candidates: [
        candidate({ supplierId: "sup_1", leadTimeDays: 50 }),
        candidate({ supplierId: "sup_3", leadTimeDays: 15, lines: lines.map((l) => ({ ...l, unitPrice: l.unitPrice * 1.1 })) }),
      ],
    });

    const calls: FakeCall[] = [];
    setFakeResponder((call) => {
      calls.push(call);
      const winner = decision.awards[0]!;
      const score = decision.scores.find((s) => s.supplierId === winner.supplierId)!;
      return (
        `Recommend ${winner.supplierId} at ${winner.sharePct}% share. ` +
        `Landed cost $${score.metrics.landedCostPerUnit.toFixed(2)}/unit, ` +
        `lead time ${score.metrics.leadTimeDays} days, quality ${score.metrics.quality}, ` +
        `total score ${score.total.toFixed(3)}.`
      );
    });

    const text = await explainRecommendation({ guidanceNote: "speed matters more than price", recommendation: decision });
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const prompt = `${calls[0]!.system}\n${calls[0]!.prompt}`;
    expect(prompt).toMatch(/landedCostPerUnit|landed cost/i);
    expect(prompt).toContain(String(decision.scores[0]!.metrics.leadTimeDays));
    expect(prompt).toMatch(/weight/i);

    const winnerScore = decision.scores.find((s) => s.supplierId === decision.awards[0]!.supplierId)!;
    expect(text).toContain(String(winnerScore.metrics.leadTimeDays));
    expect(text).toMatch(/\$?\d/);
  });
});
