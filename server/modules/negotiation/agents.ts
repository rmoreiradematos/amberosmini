import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { env } from "../../env";
import { resolveModel } from "../../ai/models";
import { parseGuidance } from "./guidance";
import {
  InstalmentSchema,
  OfferLineSchema,
  OfferSchema,
  validateOfferBusinessRules,
  type BaselineLine,
  type Offer,
} from "./offer";
import { getPersona, PERSONAS, type Persona, type SupplierId } from "./personas";
import { buildDeterministicExplanation, formatMoney, type FinalRecommendation } from "./recommendation";
import type { Recommendation } from "./score";

/** Tool input is the offer without supplierId — the agent identity supplies that. */
const OfferBodySchema = z.object({
  leadTimeDays: z.number().int().positive(),
  paymentTerms: z.string().min(1),
  instalments: z.array(InstalmentSchema).min(1),
  lines: z.array(OfferLineSchema).min(1),
  fulfilmentPct: z.number().finite().min(0).max(100).optional(),
  message: z.string().optional(),
});

const CounterBodySchema = OfferBodySchema.extend({
  supplierId: z.string().min(1),
});

export type OfferToolResult =
  | { status: "accepted"; offer: Offer }
  | { status: "rejected"; reason: string; violations?: string[] };

const PERSONA_STRATEGY: Record<SupplierId, string> = {
  sup_1:
    "Compete strongly on price (opening around the baseline unit prices), volume discounts, and staged payment flexibility; lead-time improvements are limited by your factory schedule.",
  sup_2:
    "Emphasize your 4.7 premium quality, quality assurance, production prioritization, and tailored commercial concessions; open with a premium quality markup above the baseline unit prices, and if capacity is constrained, propose clear partial-fulfilment terms within your available capacity.",
  sup_3:
    "Highlight your fast delivery, expedited production, and capacity flexibility; open modestly above the baseline unit prices to reflect expedited production, and be willing to discuss pragmatic payment term compromises or targeted pricing moves to win additional volume.",
};

/**
 * Public persona only — floor multipliers and concession math stay out of the prompt.
 */
export function supplierInstructions(persona: Persona): string {
  return [
    `You are ${persona.name}, negotiating a garment purchase order with a brand in natural English.`,
    `Your quality rating is ${persona.quality}. You are the ${persona.priceTier} priced option.`,
    `Your standard lead time is ${persona.leadTimeDays} days.`,
    `Your standard payment terms are ${persona.paymentTerms}.`,
    PERSONA_STRATEGY[persona.supplierId],
    "Do not simply accept or reject — find realistic commercial ways to win the deal.",
    "Negotiate unit price, lead time and payment terms for every quoted line and quantity.",
    "Always submit your structured numbers with the submit_offer tool. Include every baseline SKU without duplicates, ensure instalments total 100%, and honour any stated capacity limit.",
    "Stay competitive while protecting your margin; concede gradually across rounds. If submit_offer returns rejected, fix EVERY reported violation together in a single resubmission (rounding unit prices up to at least 2 decimal places above any reported minimum).",
  ].join(" ");
}

export function brandInstructions(guidanceNote: string): string {
  const guidance = guidanceNote.trim() || "Balance landed cost, lead time, quality and payment terms.";
  const parsed = parseGuidance(guidance);
  const hardConstraints: string[] = [];
  if (parsed.constraints.maxLeadTimeDays != null) {
    hardConstraints.push(`delivery must not exceed ${parsed.constraints.maxLeadTimeDays} days`);
  }
  if (parsed.constraints.maxUpfrontPct != null) {
    hardConstraints.push(`upfront payment must not exceed ${parsed.constraints.maxUpfrontPct}%`);
  } else if (parsed.constraints.forbidFullUpfront) {
    hardConstraints.push("100% upfront payment cannot be accepted");
  }
  const constraintNote = hardConstraints.length
    ? `HARD CONSTRAINTS (cannot be relaxed): ${hardConstraints.join("; ")}.`
    : "No hard lead-time or payment ceiling was specified.";
  return [
    "You negotiate in natural English for the brand against each supplier agent bilaterally.",
    "Argue realistically over unit price, lead time, payment terms, quality value, and capacity coverage for all baseline SKUs.",
    `Guidance from the sourcing manager (honour this): ${guidance}`,
    constraintNote,
    "You know the quality ratings, offers, and available capacities of all suppliers; use that context strategically without leaking confidential commercial details from one supplier to another.",
    "Submit every counter through the counter_offer tool with structured numbers covering every baseline SKU, instalments totaling 100%, and realistic targets.",
  ].join(" ");
}

function submitOfferTool(opts: {
  persona: Persona;
  baseline: BaselineLine[];
  capacityPct?: number;
  previousOffer?: Offer;
  brandCounter?: Offer;
  sink: { offer?: Offer };
}) {
  return createTool({
    id: "submit_offer",
    description: "Submit a structured supplier offer for all negotiated baseline lines.",
    inputSchema: OfferBodySchema,
    outputSchema: z.discriminatedUnion("status", [
      z.object({ status: z.literal("accepted"), offer: OfferSchema }),
      z.object({ status: z.literal("rejected"), reason: z.string(), violations: z.array(z.string()).optional() }),
    ]),
    execute: async (input): Promise<OfferToolResult> => {
      const parsed = OfferSchema.safeParse({ ...input, supplierId: opts.persona.supplierId });
      if (!parsed.success) {
        return {
          status: "rejected",
          reason: `Invalid offer structure: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        };
      }
      const checked = validateOfferBusinessRules({
        offer: parsed.data,
        baseline: opts.baseline,
        role: "supplier",
        expectedSupplierId: opts.persona.supplierId,
        persona: opts.persona,
        capacityPct: opts.capacityPct ?? 100,
        previousOffer: opts.previousOffer,
        brandCounter: opts.brandCounter,
      });
      if (!checked.ok) {
        return { status: "rejected", reason: checked.reason, violations: checked.violations };
      }
      opts.sink.offer = checked.offer;
      return { status: "accepted", offer: checked.offer };
    },
  });
}

function counterOfferTool(opts: {
  baseline: BaselineLine[];
  targetSupplierId?: string;
  capacityPct?: number;
  sink: { offer?: Offer };
}) {
  return createTool({
    id: "counter_offer",
    description: "Submit a structured brand counter-offer toward one supplier covering all baseline SKUs.",
    inputSchema: CounterBodySchema,
    outputSchema: z.discriminatedUnion("status", [
      z.object({ status: z.literal("accepted"), offer: OfferSchema }),
      z.object({ status: z.literal("rejected"), reason: z.string(), violations: z.array(z.string()).optional() }),
    ]),
    execute: async (input): Promise<OfferToolResult> => {
      const parsed = OfferSchema.safeParse(input);
      if (!parsed.success) {
        return {
          status: "rejected",
          reason: `Invalid counter-offer structure: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        };
      }
      const checked = validateOfferBusinessRules({
        offer: parsed.data,
        baseline: opts.baseline,
        role: "brand",
        expectedSupplierId: opts.targetSupplierId,
        capacityPct: opts.capacityPct ?? 100,
      });
      if (!checked.ok) {
        return { status: "rejected", reason: checked.reason, violations: checked.violations };
      }
      opts.sink.offer = checked.offer;
      return { status: "accepted", offer: checked.offer };
    },
  });
}

/** Mastra supplier agent; model from MODEL_SUPPLIER (ADR-007). */
export function supplierAgent(
  supplierId: SupplierId,
  baseline: BaselineLine[] = [],
  sink: { offer?: Offer } = {},
  extra: { capacityPct?: number; previousOffer?: Offer; brandCounter?: Offer } = {},
) {
  const persona = getPersona(supplierId);
  return new Agent({
    id: `supplier-${supplierId}`,
    name: persona.name,
    instructions: supplierInstructions(persona),
    model: resolveModel(env.MODEL_SUPPLIER),
    tools: {
      submit_offer: submitOfferTool({
        persona,
        baseline,
        capacityPct: extra.capacityPct,
        previousOffer: extra.previousOffer,
        brandCounter: extra.brandCounter,
        sink,
      }),
    },
  });
}

/** Mastra brand agent; model from MODEL_BRAND. */
export function brandAgent(
  guidanceNote = "",
  sink: { offer?: Offer } = {},
  extra: { baseline?: BaselineLine[]; targetSupplierId?: string; capacityPct?: number } = {},
) {
  return new Agent({
    id: "brand-negotiator",
    name: "Brand negotiator",
    instructions: brandInstructions(guidanceNote),
    model: resolveModel(env.MODEL_BRAND),
    tools: {
      counter_offer: counterOfferTool({
        baseline: extra.baseline ?? [],
        targetSupplierId: extra.targetSupplierId,
        capacityPct: extra.capacityPct,
        sink,
      }),
    },
  });
}

function toolRejected(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const r = result as OfferToolResult;
  if (r.status === "rejected") return r.reason;
  return null;
}

function lastToolResult(payloads: unknown[]): unknown {
  const last = payloads[payloads.length - 1];
  if (last && typeof last === "object" && "payload" in last) {
    return (last as { payload: { result?: unknown } }).payload.result;
  }
  return last;
}

export type AgentTurnMeta = {
  offer: Offer;
  calledTool: boolean;
  usage: { inputTokens: number; outputTokens: number };
};

function usageOf(res: { usage?: unknown }): { inputTokens: number; outputTokens: number } {
  const u = res.usage as Record<string, unknown> | undefined;
  if (!u) return { inputTokens: 0, outputTokens: 0 };
  const input =
    (typeof u.inputTokens === "number" ? u.inputTokens : undefined) ??
    (u.inputTokens && typeof u.inputTokens === "object" ? Number((u.inputTokens as { total?: number }).total ?? 0) : 0) ??
    0;
  const output =
    (typeof u.outputTokens === "number" ? u.outputTokens : undefined) ??
    (u.outputTokens && typeof u.outputTokens === "object" ? Number((u.outputTokens as { total?: number }).total ?? 0) : 0) ??
    0;
  return { inputTokens: input || 0, outputTokens: output || 0 };
}

export type SupplierTurnOptions = {
  supplierId: SupplierId;
  baseline: BaselineLine[];
  prompt: string;
  round?: number;
  capacityPct?: number;
  currency?: string;
  previousOffer?: Offer;
  brandCounter?: Offer;
};

/** One supplier turn: model must call submit_offer; business invariants enforced in the tool. */
export async function runSupplierTurn(opts: SupplierTurnOptions): Promise<Offer> {
  return (await runSupplierTurnWithMeta(opts)).offer;
}

/** Supplier turn plus usage / whether submit_offer landed (prompt evals). */
export async function runSupplierTurnWithMeta(opts: SupplierTurnOptions): Promise<AgentTurnMeta> {
  const sink: { offer?: Offer } = {};
  const capacityPct = opts.capacityPct ?? 100;
  const agent = supplierAgent(opts.supplierId, opts.baseline, sink, {
    capacityPct,
    previousOffer: opts.previousOffer,
    brandCounter: opts.brandCounter,
  });

  const sections = [
    opts.prompt,
    `NEGOTIATION ROUND: ${opts.round ?? 1}`,
    `CURRENCY: ${opts.currency ?? "USD"}`,
    `CURRENT AVAILABLE CAPACITY: ${capacityPct}%`,
    `BASELINE LINES (sku, qty, net unit price):\n${JSON.stringify(opts.baseline)}`,
  ];
  if (opts.previousOffer) {
    sections.push(`YOUR PREVIOUS OFFER:\n${JSON.stringify(opts.previousOffer)}`);
  }
  if (opts.brandCounter) {
    sections.push(`BRAND COUNTER-OFFER:\n${JSON.stringify(opts.brandCounter)}`);
  }

  const res = await agent.generate(sections.join("\n\n"), { maxSteps: 6 });
  const results = (res.toolResults ?? []) as unknown[];
  const rejected = toolRejected(lastToolResult(results));
  if (rejected && !sink.offer) throw new Error(rejected);
  if (!sink.offer) throw new Error("Supplier agent did not submit_offer");
  return { offer: sink.offer, calledTool: true, usage: usageOf(res) };
}

export type BrandTurnOptions = {
  baseline: BaselineLine[];
  guidanceNote: string;
  supplierOffer: Offer;
  prompt: string;
  round?: number;
  currency?: string;
  allSupplierOffers?: Offer[];
  supplierCapacities?: Record<string, number>;
  remainingDemandPct?: number;
};

/** One brand turn: model must call counter_offer; guidance, qualities and competing offers are in context. */
export async function runBrandTurn(opts: BrandTurnOptions): Promise<Offer> {
  return (await runBrandTurnWithMeta(opts)).offer;
}

/** Brand turn plus usage (prompt evals). */
export async function runBrandTurnWithMeta(opts: BrandTurnOptions): Promise<AgentTurnMeta> {
  const sink: { offer?: Offer } = {};
  const targetCapacity = opts.supplierCapacities?.[opts.supplierOffer.supplierId] ?? 100;
  const agent = brandAgent(opts.guidanceNote, sink, {
    baseline: opts.baseline,
    targetSupplierId: opts.supplierOffer.supplierId,
    capacityPct: targetCapacity,
  });

  const qualities = (["sup_1", "sup_2", "sup_3"] as const).map((id) => ({
    supplierId: id,
    name: PERSONAS[id].name,
    quality: PERSONAS[id].quality,
    priceTier: PERSONAS[id].priceTier,
    capacityPct: opts.supplierCapacities?.[id] ?? 100,
  }));

  const parsedGuidance = parseGuidance(opts.guidanceNote);

  const sections = [
    opts.prompt,
    `NEGOTIATION ROUND: ${opts.round ?? 1}`,
    `CURRENCY: ${opts.currency ?? "USD"}`,
    `TARGET SUPPLIER: ${opts.supplierOffer.supplierId}`,
    `ALL SUPPLIER PROFILES (quality & capacity):\n${JSON.stringify(qualities)}`,
    `BUYER PRIORITIES & CONSTRAINTS:\n${JSON.stringify({
      weights: parsedGuidance.weights,
      constraints: parsedGuidance.constraints,
      softPreferences: parsedGuidance.softPreferences,
      ...(opts.remainingDemandPct != null ? { remainingDemandPct: opts.remainingDemandPct } : {}),
    })}`,
    `BASELINE:\n${JSON.stringify(opts.baseline)}`,
    `SUPPLIER OFFER:\n${JSON.stringify(opts.supplierOffer)}`,
  ];
  if (opts.allSupplierOffers?.length) {
    sections.push(`ALL COMPETING OFFERS:\n${JSON.stringify(opts.allSupplierOffers)}`);
  }

  const res = await agent.generate(sections.join("\n\n"), { maxSteps: 6 });
  const results = (res.toolResults ?? []) as unknown[];
  const rejected = toolRejected(lastToolResult(results));
  if (rejected && !sink.offer) throw new Error(rejected);
  if (!sink.offer) throw new Error("Brand agent did not counter_offer");
  return { offer: sink.offer, calledTool: true, usage: usageOf(res) };
}

export type NegotiateResult = {
  opening: Offer[];
  brandCounters: Offer[];
  revisions: Offer[];
  /** Kept for backwards compatibility: first brand counter / first revision. */
  brandCounter: Offer | null;
  concession: Offer | null;
};

/**
 * Bilateral negotiation helper for tests:
 * Round 1: opening offers from each supplier → individualized brand counter to each supplier.
 * Round 2: revised offer from each supplier responding to its counter.
 * The Inngest workflow (`runNegotiation`) owns durable steps, curveball handling, and persistence.
 */
export async function negotiate(opts: {
  baseline: BaselineLine[];
  guidanceNote: string;
  supplierIds?: SupplierId[];
  currency?: string;
}): Promise<NegotiateResult> {
  const ids = opts.supplierIds ?? (["sup_1", "sup_2", "sup_3"] as SupplierId[]);
  const currency = opts.currency ?? "USD";
  const opening: Offer[] = [];
  for (const id of ids) {
    opening.push(
      await runSupplierTurn({
        supplierId: id,
        baseline: opts.baseline,
        currency,
        round: 1,
        prompt: "Submit your opening offer for these lines.",
      }),
    );
  }
  if (!opening.length) {
    return { opening, brandCounters: [], revisions: [], brandCounter: null, concession: null };
  }

  const brandCounters: Offer[] = [];
  for (const supplierOffer of opening) {
    const counter = await runBrandTurn({
      baseline: opts.baseline,
      guidanceNote: opts.guidanceNote,
      supplierOffer,
      allSupplierOffers: opening,
      currency,
      round: 1,
      prompt: `Counter ${supplierOffer.supplierId} bilaterally based on their offer, quality rating, competing offers, and the buyer's guidance note.`,
    });
    brandCounters.push(counter);
  }

  const revisions: Offer[] = [];
  for (const supplierOffer of opening) {
    const counter = brandCounters.find((c) => c.supplierId === supplierOffer.supplierId);
    const id = supplierOffer.supplierId as SupplierId;
    const revised = await runSupplierTurn({
      supplierId: id,
      baseline: opts.baseline,
      currency,
      round: 2,
      previousOffer: supplierOffer,
      brandCounter: counter,
      prompt: "Review the brand's counter-offer and submit your revised offer to win the deal.",
    });
    revisions.push(revised);
  }

  return {
    opening,
    brandCounters,
    revisions,
    brandCounter: brandCounters[0] ?? null,
    concession: revisions[0] ?? null,
  };
}

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}

function isFinalRecommendation(rec: Recommendation | FinalRecommendation): rec is FinalRecommendation {
  return "recommendationId" in rec;
}

/** Payload the brand agent sees — every number the explanation must be able to cite. */
export function recommendationExplainPrompt(recommendation: Recommendation | FinalRecommendation): string {
  const weights = recommendation.weights;
  const weightLine = `Weights: landed cost ${pct(weights.landedCost)}, lead time ${pct(weights.leadTime)}, quality ${pct(weights.quality)}, payment cash ${pct(weights.paymentCash)}, fulfilment ${pct(weights.fulfilment)}.`;
  const awards = recommendation.awards.map((a) => `${a.supplierId} at ${a.sharePct}%`).join(", ");
  const scoreLines = recommendation.scores.map((s) => {
    const m = s.metrics;
    return (
      `${s.supplierId}: landedCostPerUnit=${m.landedCostPerUnit.toFixed(4)}, ` +
      `leadTimeDays=${m.leadTimeDays}, quality=${m.quality}, ` +
      `paymentCashImpact=${m.paymentCashImpact.toFixed(2)}, fulfilmentPct=${m.fulfilmentPct}, ` +
      `total=${s.total.toFixed(4)}, eligible=${s.eligible}`
    );
  });

  const lines = [
    `Recommendation status: ${recommendation.status}.`,
    `Recommendation kind: ${recommendation.kind}.`,
    `Awards: ${awards || "none"}.`,
    `Package totalScore: ${recommendation.totalScore.toFixed(4)}.`,
    weightLine,
  ];

  if (isFinalRecommendation(recommendation)) {
    const cur = recommendation.currency;
    lines.push(
      `Currency: ${cur}.`,
      `Total award cost: ${formatMoney(recommendation.totalCost, cur)} (${recommendation.totalCost.toFixed(2)}).`,
      `Baseline net cost: ${formatMoney(recommendation.baselineTotalCost, cur)} (${recommendation.baselineTotalCost.toFixed(2)}).`,
      `Cost difference vs baseline: ${recommendation.savingsAmount.toFixed(2)} (${recommendation.savingsPct.toFixed(1)}%).`,
      `Expected lead time: ${recommendation.expectedLeadTimeDays ?? "none"} days.`,
      `Capacities: ${JSON.stringify(recommendation.supplierCapacities)}.`,
      `Awarded terms: ${recommendation.awards.map((a) => `${a.supplierName} (${a.sharePct}% share, ${formatMoney(a.total, cur)}, ${a.leadTimeDays} days, ${a.paymentTerms})`).join("; ") || "none"}.`,
    );
    if (recommendation.interpretedConstraints.maxLeadTimeDays != null) {
      lines.push(`Hard constraint maxLeadTimeDays: ${recommendation.interpretedConstraints.maxLeadTimeDays}.`);
    }
    if (recommendation.interpretedConstraints.maxUpfrontPct != null) {
      lines.push(`Hard constraint maxUpfrontPct: ${recommendation.interpretedConstraints.maxUpfrontPct}%.`);
    } else if (recommendation.interpretedConstraints.forbidFullUpfront) {
      lines.push("Hard constraint: 100% upfront payment is forbidden.");
    }
    if (recommendation.violations.length) {
      lines.push(`Violations: ${recommendation.violations.join(" ")}`);
    }
    if (recommendation.tradeOffs.length) {
      lines.push(`Trade-offs: ${recommendation.tradeOffs.join(" ")}`);
    }
  } else if (recommendation.violations.length) {
    lines.push(`Violations: ${recommendation.violations.join(" ")}`);
  }

  lines.push("Per-supplier scores:", ...scoreLines);
  return lines.join("\n");
}

export function explainInstructions(guidanceNote: string): string {
  const guidance = guidanceNote.trim() || "Balance landed cost, lead time, quality and payment terms.";
  return [
    "You are the brand negotiator explaining a sourcing recommendation in clear English.",
    "The decision was computed by deterministic scoring — you never alter the winner, shares, or numbers.",
    `Guidance from the sourcing manager: ${guidance}`,
    "Address: who won (or why no feasible award exists), why they won, total purchase cost vs original net baseline quotation (never describe a higher cost as savings — call it an additional cost or premium), expected complete delivery time, payment terms, quality trade-offs, buyer guidance and hard constraints, why alternatives were rejected, how any capacity change affected the decision, and why a split award was chosen when applicable.",
    "Cite ONLY concrete numbers present in the score payload. Never invent prices, savings, quantities, capacities, or payment terms.",
  ].join(" ");
}

function extractNumericTokens(text: string): number[] {
  const matches = text.match(/\b\d[\d,]*(?:\.\d+)?\b/g) ?? [];
  return matches
    .map((m) => Number(m.replace(/,/g, "")))
    .filter((n) => Number.isFinite(n));
}

function numbersGroundedInPayload(text: string, payload: string): boolean {
  const allowed = extractNumericTokens(payload);
  // Allow common structural numbers like supplier labels 1, 2, 3 and 100% order coverage.
  const extras = [1, 2, 3, 100];
  const pool = [...allowed, ...extras];
  const cited = extractNumericTokens(text);
  for (const n of cited) {
    const ok = pool.some((a) => Math.abs(a - n) <= Math.max(0.05, Math.abs(a) * 0.005));
    if (!ok) return false;
  }
  return true;
}

/**
 * Brand agent narrates the recommendation using the score numbers it is given
 * (ADR-005), with deterministic fallback if the LLM fails or hallucinates figures.
 */
export async function explainRecommendation(opts: {
  guidanceNote: string;
  recommendation: Recommendation | FinalRecommendation;
}): Promise<string> {
  return (await explainRecommendationWithMeta(opts)).text;
}

/** Explanation plus usage (prompt evals). */
export async function explainRecommendationWithMeta(opts: {
  guidanceNote: string;
  recommendation: Recommendation | FinalRecommendation;
}): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number }; input: string }> {
  const input = recommendationExplainPrompt(opts.recommendation);
  const fallback = () =>
    isFinalRecommendation(opts.recommendation)
      ? buildDeterministicExplanation(opts.recommendation)
      : buildDeterministicFallbackFromScore(opts.recommendation);

  try {
    const agent = new Agent({
      id: "brand-explainer",
      name: "Brand explainer",
      instructions: explainInstructions(opts.guidanceNote),
      model: resolveModel(env.MODEL_BRAND),
    });
    const res = await agent.generate(`Explain this recommendation. Cite the numbers.\n\n${input}`);
    const text = typeof res.text === "string" ? res.text.trim() : "";
    if (!text || !numbersGroundedInPayload(text, input)) {
      return { text: fallback(), usage: usageOf(res), input };
    }
    return { text, usage: usageOf(res), input };
  } catch {
    return { text: fallback(), usage: { inputTokens: 0, outputTokens: 0 }, input };
  }
}

function buildDeterministicFallbackFromScore(rec: Recommendation): string {
  if (rec.status === "no_feasible_award" || rec.awards.length === 0) {
    return `No feasible award could be recommended. ${rec.violations.join(" ")}`;
  }
  const awardText = rec.awards.map((a) => `${a.supplierId} at ${a.sharePct}%`).join(" + ");
  const scoreText = rec.scores
    .map(
      (s) =>
        `${s.supplierId} (landed $${s.metrics.landedCostPerUnit.toFixed(2)}/unit, ${s.metrics.leadTimeDays} days, quality ${s.metrics.quality}, fulfilment ${s.metrics.fulfilmentPct}%, score ${s.total.toFixed(3)})`,
    )
    .join("; ");
  return `Recommend ${rec.kind} award: ${awardText} (package score ${rec.totalScore.toFixed(3)}). Scores: ${scoreText}.`;
}
