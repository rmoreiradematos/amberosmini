/**
 * Turn the free-text guidance note into scorer weights and hard constraints
 * (ADR-005). Shown back to the user so they can see how the note was read.
 */

export type ScoreCriterion = "landedCost" | "leadTime" | "quality" | "paymentCash" | "fulfilment";

export type ScoreWeights = Record<ScoreCriterion, number>;

export type GuidanceConstraints = {
  /** Offers slower than this are ineligible as sole winners. */
  maxLeadTimeDays?: number;
};

export type ParsedGuidance = {
  weights: ScoreWeights;
  constraints: GuidanceConstraints;
};

const CRITERIA: ScoreCriterion[] = ["landedCost", "leadTime", "quality", "paymentCash", "fulfilment"];

/** Balanced defaults when the note is empty or silent on priorities. */
export const DEFAULT_WEIGHTS: ScoreWeights = {
  landedCost: 0.3,
  leadTime: 0.25,
  quality: 0.2,
  paymentCash: 0.15,
  fulfilment: 0.1,
};

function renormalize(w: ScoreWeights): ScoreWeights {
  const sum = CRITERIA.reduce((s, k) => s + w[k], 0);
  if (sum <= 0) return { ...DEFAULT_WEIGHTS };
  const out = { ...w };
  for (const k of CRITERIA) out[k] = w[k] / sum;
  return out;
}

const LEAD_DEADLINE =
  /(?:within|under|max(?:imum)?|no more than|at most|deadline(?: of)?|by)\s+(\d+)\s*days?|(\d+)\s*-?\s*day(?:s)?\s+(?:deadline|max|maximum|limit)/i;

/**
 * Keyword boosts: the note nudges weights; hard numbers become constraints.
 * Pure TypeScript — the model never picks the weights.
 */
export function parseGuidance(note: string): ParsedGuidance {
  const text = note.trim().toLowerCase();
  const weights: ScoreWeights = { ...DEFAULT_WEIGHTS };
  const constraints: GuidanceConstraints = {};

  if (!text) return { weights: renormalize(weights), constraints };

  const boost = (key: ScoreCriterion, amount: number) => {
    weights[key] += amount;
  };

  if (/(speed|fast|lead\s*time|quick|urgent|asap|prazo)/.test(text)) boost("leadTime", 0.35);
  if (/(price|cost|cheap|landed|budget|pre[cç]o|custo)/.test(text)) boost("landedCost", 0.35);
  if (/(quality|premium|qualidade)/.test(text)) boost("quality", 0.3);
  if (/(payment|cash|terms|working capital|pagamento|caixa)/.test(text)) boost("paymentCash", 0.3);
  if (/(fulfil|fulfill|cover|coverage|capacity|full order|cobertura)/.test(text)) boost("fulfilment", 0.25);

  // "more than price" / "over price" → de-emphasise cost when speed/quality already boosted.
  if (/(more than|over|instead of|rather than).{0,20}(price|cost)/.test(text)) {
    weights.landedCost = Math.max(0.05, weights.landedCost - 0.15);
  }

  const m = text.match(LEAD_DEADLINE);
  if (m) {
    const days = Number(m[1] ?? m[2]);
    if (Number.isFinite(days) && days > 0) constraints.maxLeadTimeDays = days;
  }

  return { weights: renormalize(weights), constraints };
}
