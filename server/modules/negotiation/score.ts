import type { Offer } from "./offer";
import { parseGuidance, type ParsedGuidance, type ScoreCriterion, type ScoreWeights } from "./guidance";

/** An offer plus the facts the scorer needs that are not on the offer itself. */
export type ScoreCandidate = {
  offer: Offer;
  quality: number;
  /** 0–100; curveball sets this below 100. */
  fulfilmentPct: number;
};

export type OfferMetrics = {
  landedCostPerUnit: number;
  leadTimeDays: number;
  quality: number;
  /** Higher = cash leaves later (better for the brand). */
  paymentCashImpact: number;
  fulfilmentPct: number;
};

export type NormalizedScores = Record<ScoreCriterion, number>;

export type OfferScore = {
  supplierId: string;
  metrics: OfferMetrics;
  normalized: NormalizedScores;
  total: number;
  eligible: boolean;
};

export type AwardShare = {
  supplierId: string;
  sharePct: number;
  offer: Offer;
};

export type Recommendation = {
  kind: "single" | "split";
  awards: AwardShare[];
  scores: OfferScore[];
  weights: ScoreWeights;
  /** Weighted score of the recommended package. */
  totalScore: number;
  guidance: ParsedGuidance;
};

const WHEN_DAYS: Record<Offer["instalments"][number]["when"], (lead: number) => number> = {
  order: () => 0,
  production: (lead) => Math.max(7, Math.round(lead * 0.4)),
  shipment: (lead) => lead,
  delivery: (lead) => lead + 14,
};

/** Quantity-weighted average unit price across offer lines. */
export function landedCostPerUnit(offer: Offer): number {
  let qty = 0;
  let spend = 0;
  for (const line of offer.lines) {
    qty += line.quantity;
    spend += line.quantity * line.unitPrice;
  }
  return qty > 0 ? spend / qty : 0;
}

/**
 * Expected days until cash leaves, weighted by instalment %.
 * Later payment → higher impact score (better for working capital).
 */
export function paymentCashImpact(offer: Offer): number {
  const lead = offer.leadTimeDays;
  let total = 0;
  for (const inst of offer.instalments) {
    total += (inst.pct / 100) * WHEN_DAYS[inst.when](lead);
  }
  return total;
}

function metricsOf(c: ScoreCandidate): OfferMetrics {
  return {
    landedCostPerUnit: landedCostPerUnit(c.offer),
    leadTimeDays: c.offer.leadTimeDays,
    quality: c.quality,
    paymentCashImpact: paymentCashImpact(c.offer),
    fulfilmentPct: Math.min(100, Math.max(0, c.fulfilmentPct)),
  };
}

/** Higher-is-better raw values for each criterion (before 0–1 normalize). */
function rawHigherBetter(m: OfferMetrics): Record<ScoreCriterion, number> {
  return {
    landedCost: -m.landedCostPerUnit,
    leadTime: -m.leadTimeDays,
    quality: m.quality,
    paymentCash: m.paymentCashImpact,
    fulfilment: m.fulfilmentPct,
  };
}

function minMaxNormalize(values: number[]): number[] {
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (max === min) return values.map(() => 1);
  return values.map((v) => (v - min) / (max - min));
}

function scoreAll(candidates: ScoreCandidate[], guidance: ParsedGuidance): OfferScore[] {
  const metrics = candidates.map(metricsOf);
  const raws = metrics.map(rawHigherBetter);
  const criteria: ScoreCriterion[] = ["landedCost", "leadTime", "quality", "paymentCash", "fulfilment"];
  const normCols: Record<ScoreCriterion, number[]> = {
    landedCost: [],
    leadTime: [],
    quality: [],
    paymentCash: [],
    fulfilment: [],
  };
  for (const c of criteria) {
    normCols[c] = minMaxNormalize(raws.map((r) => r[c]));
  }

  return candidates.map((c, i) => {
    const normalized = {
      landedCost: normCols.landedCost[i]!,
      leadTime: normCols.leadTime[i]!,
      quality: normCols.quality[i]!,
      paymentCash: normCols.paymentCash[i]!,
      fulfilment: normCols.fulfilment[i]!,
    };
    const total = criteria.reduce((s, k) => s + guidance.weights[k] * normalized[k], 0);
    const maxLead = guidance.constraints.maxLeadTimeDays;
    const eligible = maxLead == null || c.offer.leadTimeDays <= maxLead;
    return {
      supplierId: c.offer.supplierId,
      metrics: metrics[i]!,
      normalized,
      total,
      eligible,
    };
  });
}

type PackageOption = {
  kind: "single" | "split";
  awards: AwardShare[];
  /** Blend of normalized scores by share, then weighted. */
  totalScore: number;
};

function packageScore(awards: AwardShare[], scores: OfferScore[], weights: ScoreWeights): number {
  const criteria: ScoreCriterion[] = ["landedCost", "leadTime", "quality", "paymentCash", "fulfilment"];
  const blended: Record<ScoreCriterion, number> = {
    landedCost: 0,
    leadTime: 0,
    quality: 0,
    paymentCash: 0,
    fulfilment: 0,
  };
  for (const a of awards) {
    const s = scores.find((x) => x.supplierId === a.supplierId);
    if (!s) continue;
    const w = a.sharePct / 100;
    for (const k of criteria) blended[k] += s.normalized[k] * w;
  }
  // Package fulfilment is the sum of shares (capped at 100), not the blend of individual coverage.
  const coverage = Math.min(100, awards.reduce((s, a) => s + a.sharePct, 0));
  blended.fulfilment = coverage / 100;
  // Package lead time is max(leadTimeDays): the order is only fully covered when the slowest share arrives.
  const packageLeadDays = Math.max(...awards.map((a) => a.offer.leadTimeDays));
  const slowest = awards.find((a) => a.offer.leadTimeDays === packageLeadDays);
  const slowestScore = slowest && scores.find((x) => x.supplierId === slowest.supplierId);
  if (slowestScore) blended.leadTime = slowestScore.normalized.leadTime;
  return criteria.reduce((s, k) => s + weights[k] * blended[k], 0);
}

function buildPackages(candidates: ScoreCandidate[], scores: OfferScore[], guidance: ParsedGuidance): PackageOption[] {
  const options: PackageOption[] = [];

  for (const c of candidates) {
    const score = scores.find((s) => s.supplierId === c.offer.supplierId)!;
    if (!score.eligible) continue;
    if (c.fulfilmentPct >= 100) {
      const awards: AwardShare[] = [{ supplierId: c.offer.supplierId, sharePct: 100, offer: c.offer }];
      options.push({ kind: "single", awards, totalScore: packageScore(awards, scores, guidance.weights) });
    }
  }

  // Partial suppliers: pair with a complementary full (or remaining) supplier.
  const partials = candidates.filter((c) => c.fulfilmentPct > 0 && c.fulfilmentPct < 100);
  for (const partial of partials) {
    const pScore = scores.find((s) => s.supplierId === partial.offer.supplierId)!;
    if (!pScore.eligible) continue;
    const need = 100 - partial.fulfilmentPct;
    for (const other of candidates) {
      if (other.offer.supplierId === partial.offer.supplierId) continue;
      const oScore = scores.find((s) => s.supplierId === other.offer.supplierId)!;
      if (!oScore.eligible) continue;
      if (other.fulfilmentPct < need) continue;
      const awards: AwardShare[] = [
        { supplierId: partial.offer.supplierId, sharePct: partial.fulfilmentPct, offer: partial.offer },
        { supplierId: other.offer.supplierId, sharePct: need, offer: other.offer },
      ];
      options.push({ kind: "split", awards, totalScore: packageScore(awards, scores, guidance.weights) });
    }
  }

  // Prefer packages that cover the order; drop incomplete singles when a full package exists.
  const covering = options.filter((o) => o.awards.reduce((s, a) => s + a.sharePct, 0) >= 100);
  return covering.length ? covering : options;
}

/**
 * Deterministic recommendation (ADR-005). Code picks the winner; the model
 * only narrates. Supports a single supplier or a split award (e.g. 60/40).
 */
export function recommend(opts: { guidanceNote: string; candidates: ScoreCandidate[] }): Recommendation {
  if (opts.candidates.length === 0) {
    const guidance = parseGuidance(opts.guidanceNote);
    return { kind: "single", awards: [], scores: [], weights: guidance.weights, totalScore: 0, guidance };
  }

  const guidance = parseGuidance(opts.guidanceNote);
  const scores = scoreAll(opts.candidates, guidance);
  const packages = buildPackages(opts.candidates, scores, guidance);

  if (packages.length === 0) {
    // Everything failed constraints — still surface the highest raw score as a single if possible.
    const best = [...scores].sort((a, b) => b.total - a.total)[0]!;
    const c = opts.candidates.find((x) => x.offer.supplierId === best.supplierId)!;
    return {
      kind: "single",
      awards: [{ supplierId: c.offer.supplierId, sharePct: Math.min(100, c.fulfilmentPct), offer: c.offer }],
      scores,
      weights: guidance.weights,
      totalScore: best.total,
      guidance,
    };
  }

  packages.sort((a, b) => b.totalScore - a.totalScore);
  const winner = packages[0]!;
  return {
    kind: winner.kind,
    awards: winner.awards,
    scores,
    weights: guidance.weights,
    totalScore: winner.totalScore,
    guidance,
  };
}
