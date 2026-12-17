import { describe, expect, test } from "bun:test";
import {
  classifyQuantity,
  interpretQuantity,
  quantitiesInAsk,
  readingForProposal,
  textKeepsQuantities,
  tierForDecision,
  type QuantityDecision,
  type QtyLine,
} from "../server/modules/quotes/quantity";

const line = (sku: string, tiers: { minQty: number; unitPrice: number; discountPct?: number }[], description?: string): QtyLine & { included: boolean } => ({
  sku,
  ...(description ? { description } : {}),
  tiers,
  included: true,
});

describe("quantity confirmation", () => {
  test("a shared ladder is one order-level question", () => {
    const ask = classifyQuantity([
      line("PHS001-OBS-XL", [
        { minQty: 500, unitPrice: 7.92 },
        { minQty: 5000, unitPrice: 7 },
      ], "Contour Jr"),
      line("PHS001-OBS-L", [
        { minQty: 500, unitPrice: 10.49 },
        { minQty: 5000, unitPrice: 9.5 },
      ]),
    ]);
    expect(ask.kind).toBe("order-tier");
    if (ask.kind !== "order-tier") return;
    expect(ask.options.map((o) => o.minQty)).toEqual([500, 5000]);
    expect(ask.prompt).toContain("PHS001-OBS-XL");
    expect(ask.prompt).toContain("7.92");
    expect(ask.prompt).toContain("5,000");
    expect(ask.sharedLineCount).toBe(2);
  });

  test("a line with one breakpoint stays out of the shared choice", () => {
    const ask = classifyQuantity([
      line("OB006-ICB-S", [
        { minQty: 1000, unitPrice: 49 },
        { minQty: 5000, unitPrice: 45 },
      ]),
      line("OJ3008-SRD-XL", [{ minQty: 1000, unitPrice: 60 }]),
    ]);
    expect(ask.kind).toBe("order-tier");
    if (ask.kind !== "order-tier") return;
    expect(ask.exceptions.map((e) => e.sku)).toEqual(["OJ3008-SRD-XL"]);
    const chosen: QuantityDecision = {
      kind: "order-tier",
      minQty: 5000,
      reading: "x",
      source: "option",
      confirmedAt: "2026-12-17T00:00:00.000Z",
    };
    expect(tierForDecision([{ minQty: 1000, unitPrice: 60 }], ask, chosen).minQty).toBe(1000);
    expect(tierForDecision(
      [
        { minQty: 1000, unitPrice: 49 },
        { minQty: 5000, unitPrice: 45 },
      ],
      ask,
      chosen,
    ).unitPrice).toBe(45);
  });

  test("mixed breakpoints ask for lower or upper, not one order quantity", () => {
    const ask = classifyQuantity([
      line("OPP017-LGR-28-28", [
        { minQty: 1000, unitPrice: 45 },
        { minQty: 5000, unitPrice: 45 },
      ]),
      line("EKA010-SLT-S", [
        { minQty: 5000, unitPrice: 18.75 },
        { minQty: 6000, unitPrice: 18.75 },
      ]),
    ]);
    expect(ask.kind).toBe("per-line");
    if (ask.kind !== "per-line") return;
    const upper: QuantityDecision = {
      kind: "per-line",
      bound: "upper",
      reading: "x",
      source: "option",
      confirmedAt: "2026-12-17T00:00:00.000Z",
    };
    expect(tierForDecision(ask.sample[1] ? [
      { minQty: 5000, unitPrice: 18.75 },
      { minQty: 6000, unitPrice: 18.75 },
    ] : [], ask, upper).minQty).toBe(6000);
  });

  test("one quantity per line asks nothing", () => {
    const ask = classifyQuantity([line("AT008-ICB-L", [{ minQty: 1000, unitPrice: 45 }], "Performance Base Layer Tee")]);
    expect(ask.kind).toBe("none");
  });

  test("a vague cheaper reply becomes a reading and does not invent a third volume", () => {
    const ask = classifyQuantity([
      line("PHS001-OBS-XL", [
        { minQty: 500, unitPrice: 7.92 },
        { minQty: 5000, unitPrice: 7 },
      ]),
    ]);
    const read = interpretQuantity(ask, "vai pelo mais barato");
    expect("proposal" in read).toBe(true);
    if (!("proposal" in read)) return;
    expect(read.proposal.kind).toBe("order-tier");
    if (read.proposal.kind !== "order-tier") return;
    expect(read.proposal.minQty).toBe(5000);
    expect(read.proposal.reading).toContain("5,000");
    expect(quantitiesInAsk(ask)).toEqual([500, 5000]);
  });

  test("a rewrite that keeps 5000 and drops 500 does not count", () => {
    expect(textKeepsQuantities("Negotiate at 5000 only", [500, 5000])).toBe(false);
    expect(textKeepsQuantities("500 or 5,000", [500, 5000])).toBe(true);
    expect(textKeepsQuantities("500 or 5000", [500, 5000])).toBe(true);
  });

  test("a missing breakpoint is not replaced by the smaller tier", () => {
    const ask = classifyQuantity([
      line("PHS001-OBS-XL", [
        { minQty: 500, unitPrice: 7.92 },
        { minQty: 5000, unitPrice: 7 },
      ]),
    ]);
    const decision: QuantityDecision = {
      kind: "order-tier",
      minQty: 1000,
      reading: "x",
      source: "option",
      confirmedAt: "2026-12-17T00:00:00.000Z",
    };
    expect(() =>
      tierForDecision(
        [
          { minQty: 500, unitPrice: 7.92 },
          { minQty: 5000, unitPrice: 7 },
        ],
        ask,
        decision,
      ),
    ).toThrow(/breakpoint/);
  });

  test("the stored reading is rebuilt from the proposal, not from client text", () => {
    const ask = classifyQuantity([
      line("PHS001-OBS-XL", [
        { minQty: 500, unitPrice: 7.92 },
        { minQty: 5000, unitPrice: 7 },
      ]),
    ]);
    const reading = readingForProposal(ask, { kind: "order-tier", minQty: 500 });
    expect(reading).toContain("500");
    expect(reading).not.toContain("5,000");
  });

  test("cheaper is refused when lines disagree after discount", () => {
    const ask = classifyQuantity([
      line("OPP017-LGR-28-28", [
        { minQty: 1000, unitPrice: 45, discountPct: 5 },
        { minQty: 5000, unitPrice: 45, discountPct: 10 },
      ]),
      line("FKA015-GLW-S", [
        { minQty: 500, unitPrice: 65, discountPct: 12 },
        { minQty: 5000, unitPrice: 65, discountPct: 10 },
      ]),
    ]);
    const read = interpretQuantity(ask, "vai pelo mais barato", [
      {
        sku: "OPP017-LGR-28-28",
        tiers: [
          { minQty: 1000, unitPrice: 45, discountPct: 5 },
          { minQty: 5000, unitPrice: 45, discountPct: 10 },
        ],
      },
      {
        sku: "FKA015-GLW-S",
        tiers: [
          { minQty: 500, unitPrice: 65, discountPct: 12 },
          { minQty: 5000, unitPrice: 65, discountPct: 10 },
        ],
      },
    ]);
    expect(read).toEqual({ error: "The cheaper breakpoint is not the same on every line. Pick lower or upper." });
  });

  test("abaixo does not select the lower breakpoint", () => {
    const ask = classifyQuantity([
      line("OPP017-LGR-28-28", [
        { minQty: 1000, unitPrice: 45 },
        { minQty: 5000, unitPrice: 40 },
      ]),
    ]);
    const read = interpretQuantity(ask, "abaixo do esperado");
    expect("error" in read).toBe(true);
  });

  test("an unreadable reply stays an error", () => {
    const ask = classifyQuantity([
      line("PHS001-OBS-XL", [
        { minQty: 500, unitPrice: 7.92 },
        { minQty: 5000, unitPrice: 7 },
      ]),
    ]);
    const read = interpretQuantity(ask, "surprise me");
    expect(read).toEqual({ error: "Name one of these volumes: 500 or 5,000." });
  });
});
