import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { env } from "../../env";
import { resolveModel } from "../../ai/models";
import { InstalmentSchema, OfferLineSchema, OfferSchema, type BaselineLine, type Offer } from "./offer";
import { assertAboveFloor, getPersona, type Persona, type SupplierId } from "./personas";
import type { Recommendation } from "./score";

/** Tool input is the offer without supplierId — the agent identity supplies that. */
const OfferBodySchema = z.object({
  leadTimeDays: z.number().int().positive(),
  paymentTerms: z.string().min(1),
  instalments: z.array(InstalmentSchema).min(1),
  lines: z.array(OfferLineSchema).min(1),
  message: z.string().optional(),
});

const CounterBodySchema = OfferBodySchema.extend({
  supplierId: z.string().min(1),
});

export type OfferToolResult = { status: "accepted"; offer: Offer } | { status: "rejected"; reason: string };

/**
 * Public persona only — floor multipliers and concession math stay out of the prompt.
 */
export function supplierInstructions(persona: Persona): string {
  return [
    `You are ${persona.name}, negotiating a garment purchase order with a brand.`,
    `Your quality rating is ${persona.quality}. You are the ${persona.priceTier} priced option.`,
    `Your standard lead time is ${persona.leadTimeDays} days.`,
    `Your standard payment terms are ${persona.paymentTerms}.`,
    "Negotiate unit price, lead time and payment terms for the quoted lines and quantities.",
    "Always submit your numbers with the submit_offer tool. Do not invent SKUs or quantities.",
    "Stay competitive but protect your margin; you may concede gradually across rounds.",
  ].join(" ");
}

export function brandInstructions(guidanceNote: string): string {
  const guidance = guidanceNote.trim() || "Balance landed cost, lead time, quality and payment terms.";
  return [
    "You negotiate for the brand against supplier agents.",
    "Argue over unit price, lead time and payment terms for the quoted lines and quantities.",
    `Guidance from the sourcing manager (honour this): ${guidance}`,
    "Submit every counter through the counter_offer tool with structured numbers.",
    "Prefer the supplier that best fits the guidance; you may ask one supplier to move first.",
  ].join(" ");
}

function submitOfferTool(opts: { persona: Persona; baseline: BaselineLine[]; sink: { offer?: Offer } }) {
  return createTool({
    id: "submit_offer",
    description: "Submit a structured supplier offer for the negotiated lines.",
    inputSchema: OfferBodySchema,
    outputSchema: z.discriminatedUnion("status", [
      z.object({ status: z.literal("accepted"), offer: OfferSchema }),
      z.object({ status: z.literal("rejected"), reason: z.string() }),
    ]),
    execute: async (input): Promise<OfferToolResult> => {
      const offer = OfferSchema.parse({ ...input, supplierId: opts.persona.supplierId });
      try {
        assertAboveFloor(offer, opts.persona, opts.baseline);
      } catch (e) {
        return { status: "rejected", reason: e instanceof Error ? e.message : String(e) };
      }
      opts.sink.offer = offer;
      return { status: "accepted", offer };
    },
  });
}

function counterOfferTool(opts: { sink: { offer?: Offer } }) {
  return createTool({
    id: "counter_offer",
    description: "Submit a structured brand counter-offer toward one supplier.",
    inputSchema: CounterBodySchema,
    outputSchema: z.discriminatedUnion("status", [
      z.object({ status: z.literal("accepted"), offer: OfferSchema }),
      z.object({ status: z.literal("rejected"), reason: z.string() }),
    ]),
    execute: async (input): Promise<OfferToolResult> => {
      const offer = OfferSchema.parse(input);
      opts.sink.offer = offer;
      return { status: "accepted", offer };
    },
  });
}

/** Mastra supplier agent; model from MODEL_SUPPLIER (ADR-007). */
export function supplierAgent(supplierId: SupplierId, baseline: BaselineLine[] = [], sink: { offer?: Offer } = {}) {
  const persona = getPersona(supplierId);
  return new Agent({
    id: `supplier-${supplierId}`,
    name: persona.name,
    instructions: supplierInstructions(persona),
    model: resolveModel(env.MODEL_SUPPLIER),
    tools: { submit_offer: submitOfferTool({ persona, baseline, sink }) },
  });
}

/** Mastra brand agent; model from MODEL_BRAND. */
export function brandAgent(guidanceNote = "", sink: { offer?: Offer } = {}) {
  return new Agent({
    id: "brand-negotiator",
    name: "Brand negotiator",
    instructions: brandInstructions(guidanceNote),
    model: resolveModel(env.MODEL_BRAND),
    tools: { counter_offer: counterOfferTool({ sink }) },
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

/** One supplier turn: model must call submit_offer; floor rejects happen in the tool. */
export async function runSupplierTurn(opts: { supplierId: SupplierId; baseline: BaselineLine[]; prompt: string }): Promise<Offer> {
  return (await runSupplierTurnWithMeta(opts)).offer;
}

/** Supplier turn plus usage / whether submit_offer landed (prompt evals). */
export async function runSupplierTurnWithMeta(opts: {
  supplierId: SupplierId;
  baseline: BaselineLine[];
  prompt: string;
}): Promise<AgentTurnMeta> {
  const sink: { offer?: Offer } = {};
  const agent = supplierAgent(opts.supplierId, opts.baseline, sink);
  const baselineJson = JSON.stringify(opts.baseline);
  const res = await agent.generate(`${opts.prompt}\n\nBASELINE LINES (sku, qty, unit price):\n${baselineJson}`);
  const results = (res.toolResults ?? []) as unknown[];
  const rejected = toolRejected(lastToolResult(results));
  if (rejected && !sink.offer) throw new Error(rejected);
  if (!sink.offer) throw new Error("Supplier agent did not submit_offer");
  return { offer: sink.offer, calledTool: true, usage: usageOf(res) };
}

/** One brand turn: model must call counter_offer; guidance is in the agent instructions. */
export async function runBrandTurn(opts: {
  baseline: BaselineLine[];
  guidanceNote: string;
  supplierOffer: Offer;
  prompt: string;
}): Promise<Offer> {
  return (await runBrandTurnWithMeta(opts)).offer;
}

/** Brand turn plus usage (prompt evals). */
export async function runBrandTurnWithMeta(opts: {
  baseline: BaselineLine[];
  guidanceNote: string;
  supplierOffer: Offer;
  prompt: string;
}): Promise<AgentTurnMeta> {
  const sink: { offer?: Offer } = {};
  const agent = brandAgent(opts.guidanceNote, sink);
  const res = await agent.generate(
    `${opts.prompt}\n\nBASELINE:\n${JSON.stringify(opts.baseline)}\n\nSUPPLIER OFFER:\n${JSON.stringify(opts.supplierOffer)}`,
  );
  const results = (res.toolResults ?? []) as unknown[];
  const rejected = toolRejected(lastToolResult(results));
  if (rejected && !sink.offer) throw new Error(rejected);
  if (!sink.offer) throw new Error("Brand agent did not counter_offer");
  return { offer: sink.offer, calledTool: true, usage: usageOf(res) };
}

export type NegotiateResult = {
  opening: Offer[];
  brandCounter: Offer | null;
  concession: Offer | null;
};

/**
 * Deterministic path for tests: opening offers from each supplier, one brand
 * counter at the fastest opener, then one concession turn from that supplier.
 * The Inngest workflow (`runNegotiation`) owns durable rounds and persistence.
 */
export async function negotiate(opts: {
  baseline: BaselineLine[];
  guidanceNote: string;
  supplierIds?: SupplierId[];
}): Promise<NegotiateResult> {
  const ids = opts.supplierIds ?? (["sup_1", "sup_2", "sup_3"] as SupplierId[]);
  const opening: Offer[] = [];
  for (const id of ids) {
    opening.push(await runSupplierTurn({ supplierId: id, baseline: opts.baseline, prompt: "Submit your opening offer for these lines." }));
  }
  const preferFast = [...opening].sort((a, b) => a.leadTimeDays - b.leadTimeDays)[0] ?? null;
  if (!preferFast) return { opening, brandCounter: null, concession: null };

  const brandCounter = await runBrandTurn({
    baseline: opts.baseline,
    guidanceNote: opts.guidanceNote,
    supplierOffer: preferFast,
    prompt: "Counter the supplier that best fits the guidance. Honour the guidance note.",
  });

  const counterId = brandCounter.supplierId;
  if (counterId !== "sup_1" && counterId !== "sup_2" && counterId !== "sup_3") {
    throw new Error(`unknown supplierId from brand turn: ${counterId}`);
  }
  const concession = await runSupplierTurn({
    supplierId: counterId,
    baseline: opts.baseline,
    prompt: `The brand countered:\n${JSON.stringify(brandCounter)}\nSubmit your revised offer.`,
  });

  return { opening, brandCounter, concession };
}

/** Payload the brand agent sees — every number the explanation must be able to cite. */
export function recommendationExplainPrompt(recommendation: Recommendation): string {
  const weights = recommendation.weights;
  const weightLine = `Weights: landed cost ${pct(weights.landedCost)}, lead time ${pct(weights.leadTime)}, quality ${pct(weights.quality)}, payment cash ${pct(weights.paymentCash)}, fulfilment ${pct(weights.fulfilment)}.`;
  const awards = recommendation.awards
    .map((a) => `${a.supplierId} at ${a.sharePct}%`)
    .join(", ");
  const scoreLines = recommendation.scores.map((s) => {
    const m = s.metrics;
    return (
      `${s.supplierId}: landedCostPerUnit=${m.landedCostPerUnit.toFixed(4)}, ` +
      `leadTimeDays=${m.leadTimeDays}, quality=${m.quality}, ` +
      `paymentCashImpact=${m.paymentCashImpact.toFixed(2)}, fulfilmentPct=${m.fulfilmentPct}, ` +
      `total=${s.total.toFixed(4)}, eligible=${s.eligible}`
    );
  });
  return [
    `Recommendation kind: ${recommendation.kind}.`,
    `Awards: ${awards || "none"}.`,
    `Package totalScore: ${recommendation.totalScore.toFixed(4)}.`,
    weightLine,
    "Per-supplier scores:",
    ...scoreLines,
  ].join("\n");
}

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}

export function explainInstructions(guidanceNote: string): string {
  const guidance = guidanceNote.trim() || "Balance landed cost, lead time, quality and payment terms.";
  return [
    "You are the brand negotiator explaining a sourcing recommendation.",
    "The winner was chosen by deterministic scoring — you do not change it.",
    `Guidance from the sourcing manager: ${guidance}`,
    "Write a short plain-English explanation that cites the concrete numbers you were given",
    "(landed cost per unit, lead time days, quality, payment cash impact, fulfilment, weights and share percentages).",
    "When the recommendation is a split award, explain the trade-off of splitting",
    "(for example keeping a preferred supplier on the share they can fulfil and covering the rest elsewhere).",
    "Do not invent numbers that are not in the score payload.",
  ].join(" ");
}

/**
 * Brand agent narrates the recommendation using the score numbers it is given
 * (ADR-005). Arithmetic stays in code; the model only writes prose.
 */
export async function explainRecommendation(opts: {
  guidanceNote: string;
  recommendation: Recommendation;
}): Promise<string> {
  return (await explainRecommendationWithMeta(opts)).text;
}

/** Explanation plus usage (prompt evals). */
export async function explainRecommendationWithMeta(opts: {
  guidanceNote: string;
  recommendation: Recommendation;
}): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number }; input: string }> {
  const input = recommendationExplainPrompt(opts.recommendation);
  const agent = new Agent({
    id: "brand-explainer",
    name: "Brand explainer",
    instructions: explainInstructions(opts.guidanceNote),
    model: resolveModel(env.MODEL_BRAND),
  });
  const res = await agent.generate(`Explain this recommendation. Cite the numbers.\n\n${input}`);
  const text = typeof res.text === "string" ? res.text.trim() : "";
  if (!text) throw new Error("Brand agent returned an empty explanation");
  return { text, usage: usageOf(res), input };
}
