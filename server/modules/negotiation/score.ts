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
  /** Share of payment due at order placement (0–100). */
  upfrontPct: number;
  fulfilmentPct: number;
};

export type NormalizedScores = Record<ScoreCriterion, number>;

export type OfferScore = {
  supplierId: string;
  metrics: OfferMetrics;
  normalized: NormalizedScores;
  total: number;
  eligible: boolean;
  ineligibilityReasons: string[];
};

export type AwardShare = {
  supplierId: string;
  sharePct: number;
  offer: Offer;
};

export type PackageOption = {
  kind: "single" | "split";
  awards: AwardShare[];
  /** Blend of normalized scores by share, then weighted. */
  totalScore: number;
};

export type RecommendationStatus = "feasible" | "no_feasible_award";

export type Recommendation = {
  status: RecommendationStatus;
  kind: "single" | "split" | "none";
  awards: AwardShare[];
  /** All eligible 100%-coverage candidate packages ranked best-first (for integer allocation verification). */
  rankedPackages: PackageOption[];
  scores: OfferScore[];
  weights: ScoreWeights;
  /** Weighted score of the recommended package. */
  totalScore: number;
  guidance: ParsedGuidance;
  violations: string[];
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

/** Percentage of payment due immediately at order placement (0–100). */
export function upfrontPaymentPct(offer: Offer): number {
  let upfront = 0;
  for (const inst of offer.instalments) {
    if (inst.when === "order") upfront += inst.pct;
  }
  return Math.round(upfront * 100) / 100;
}

function effectiveFulfilment(c: ScoreCandidate): number {
  const offerCap = c.offer.fulfilmentPct ?? 100;
  return Math.min(100, Math.max(0, Math.min(c.fulfilmentPct, offerCap)));
}

function metricsOf(c: ScoreCandidate): OfferMetrics {
  return {
    landedCostPerUnit: landedCostPerUnit(c.offer),
    leadTimeDays: c.offer.leadTimeDays,
    quality: c.quality,
    paymentCashImpact: paymentCashImpact(c.offer),
    upfrontPct: upfrontPaymentPct(c.offer),
    fulfilmentPct: effectiveFulfilment(c),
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
    const { maxLeadTimeDays, maxUpfrontPct, forbidFullUpfront } = guidance.constraints;
    const m = metrics[i]!;
    const ineligibilityReasons: string[] = [];
    if (maxLeadTimeDays != null && c.offer.leadTimeDays > maxLeadTimeDays) {
      ineligibilityReasons.push(
        `Lead time ${c.offer.leadTimeDays} days exceeds the ${maxLeadTimeDays}-day maximum deadline.`,
      );
    }
    if (maxUpfrontPct != null && m.upfrontPct > maxUpfrontPct + 0.01) {
      ineligibilityReasons.push(
        `Upfront payment (${m.upfrontPct}%) exceeds the ${maxUpfrontPct}% maximum upfront constraint.`,
      );
    } else if (forbidFullUpfront && m.upfrontPct >= 99.9) {
      ineligibilityReasons.push("100% upfront payment violates the buyer's no-full-upfront constraint.");
    }
    if (m.fulfilmentPct <= 0) {
      ineligibilityReasons.push("Available capacity is 0%.");
    }
    const eligible = ineligibilityReasons.length === 0;
    return {
      supplierId: c.offer.supplierId,
      metrics: m,
      normalized,
      total,
      eligible,
      ineligibilityReasons,
    };
  });
}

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
  const capOf = (c: ScoreCandidate) => effectiveFulfilment(c);

  const eligibleCandidates = candidates.filter((c) => {
    const s = scores.find((x) => x.supplierId === c.offer.supplierId);
    return Boolean(s?.eligible && capOf(c) > 0);
  });

  // Single-supplier full-coverage packages
  for (const c of eligibleCandidates) {
    if (capOf(c) >= 100) {
      const awards: AwardShare[] = [{ supplierId: c.offer.supplierId, sharePct: 100, offer: c.offer }];
      options.push({ kind: "single", awards, totalScore: packageScore(awards, scores, guidance.weights) });
    }
  }

  // Two-supplier split packages: any partial supplier paired with another eligible supplier covering the remainder.
  const partials = eligibleCandidates.filter((c) => capOf(c) > 0 && capOf(c) < 100);
  for (const partial of partials) {
    const pCap = capOf(partial);
    const need = Number((100 - pCap).toFixed(4));
    for (const other of eligibleCandidates) {
      if (other.offer.supplierId === partial.offer.supplierId) continue;
      if (capOf(other) < need) continue;
      const awards: AwardShare[] = [
        { supplierId: partial.offer.supplierId, sharePct: pCap, offer: partial.offer },
        { supplierId: other.offer.supplierId, sharePct: need, offer: other.offer },
      ];
      options.push({ kind: "split", awards, totalScore: packageScore(awards, scores, guidance.weights) });
    }
  }

  // Three-supplier split packages if two cannot cover 100% (e.g. 40% + 40% + 20%)
  if (eligibleCandidates.length >= 3) {
    const ranked = [...eligibleCandidates].sort((a, b) => {
      const sa = scores.find((s) => s.supplierId === a.offer.supplierId)?.total ?? 0;
      const sb = scores.find((s) => s.supplierId === b.offer.supplierId)?.total ?? 0;
      return sb - sa;
    });
    let remaining = 100;
    const awards: AwardShare[] = [];
    for (const c of ranked) {
      if (remaining <= 0) break;
      const take = Math.min(capOf(c), remaining);
      if (take > 0) {
        awards.push({ supplierId: c.offer.supplierId, sharePct: Number(take.toFixed(4)), offer: c.offer });
        remaining = Number((remaining - take).toFixed(4));
      }
    }
    if (remaining <= 0.0001 && awards.length >= 3) {
      options.push({
        kind: "split",
        awards,
        totalScore: packageScore(awards, scores, guidance.weights),
      });
    }
  }

  // Only packages that cover 100% of the order are commercially feasible.
  return options.filter((o) => o.awards.reduce((s, a) => s + a.sharePct, 0) >= 99.999);
}

function diagnoseInfeasibility(candidates: ScoreCandidate[], scores: OfferScore[], guidance: ParsedGuidance): string[] {
  const violations: string[] = [];
  const { maxLeadTimeDays, maxUpfrontPct, forbidFullUpfront } = guidance.constraints;
  const eligibleScores = scores.filter((s) => s.eligible);

  if (eligibleScores.length === 0) {
    if (maxLeadTimeDays != null && candidates.every((c) => c.offer.leadTimeDays > maxLeadTimeDays)) {
      const fastest = Math.min(...candidates.map((c) => c.offer.leadTimeDays));
      violations.push(
        `No supplier satisfies the ${maxLeadTimeDays}-day delivery deadline (fastest available offer is ${fastest} days).`,
      );
    }
    if (maxUpfrontPct != null && scores.every((s) => s.metrics.upfrontPct > maxUpfrontPct + 0.01)) {
      const lowest = Math.min(...scores.map((s) => s.metrics.upfrontPct));
      violations.push(
        `No supplier satisfies the ${maxUpfrontPct}% maximum upfront payment constraint (lowest upfront offered is ${lowest}%).`,
      );
    } else if (forbidFullUpfront && scores.every((s) => s.metrics.upfrontPct >= 99.9)) {
      violations.push("All supplier offers require 100% upfront payment, violating the buyer's payment constraint.");
    }
    if (!violations.length) {
      const reasons = [...new Set(scores.flatMap((s) => s.ineligibilityReasons))];
      violations.push(
        reasons.length
          ? `All suppliers were eliminated by hard constraints: ${reasons.join(" ")}`
          : "No supplier has available capacity to fulfil the order.",
      );
    }
    return violations;
  }

  const totalEligibleCapacity = eligibleScores.reduce((s, x) => s + x.metrics.fulfilmentPct, 0);
  if (totalEligibleCapacity < 100) {
    violations.push(
      `Eligible suppliers can only cover ${totalEligibleCapacity.toFixed(0)}% of the order; 100% coverage is required.`,
    );
  }
  if (maxLeadTimeDays != null) {
    const eliminated = scores.filter((s) => !s.eligible && s.metrics.leadTimeDays > maxLeadTimeDays);
    if (eliminated.length) {
      violations.push(
        `${eliminated.map((e) => e.supplierId).join(", ")} eliminated by the ${maxLeadTimeDays}-day maximum lead-time constraint.`,
      );
    }
  }
  if (maxUpfrontPct != null) {
    const eliminated = scores.filter((s) => !s.eligible && s.metrics.upfrontPct > maxUpfrontPct + 0.01);
    if (eliminated.length) {
      violations.push(
        `${eliminated.map((e) => e.supplierId).join(", ")} eliminated by the ${maxUpfrontPct}% maximum upfront payment constraint.`,
      );
    }
  } else if (forbidFullUpfront) {
    const eliminated = scores.filter((s) => !s.eligible && s.metrics.upfrontPct >= 99.9);
    if (eliminated.length) {
      violations.push(
        `${eliminated.map((e) => e.supplierId).join(", ")} eliminated because 100% upfront payment is not accepted.`,
      );
    }
  }
  if (!violations.length) {
    violations.push("No feasible supplier package satisfies all commercial constraints.");
  }
  return violations;
}

/**
 * Deterministic recommendation (ADR-005). Code picks the winner; the model
 * only narrates. Supports a single supplier, a split award (e.g. 60/40), or
 * an explicit `no_feasible_award` when hard constraints or capacity cannot be met.
 */
export function recommend(opts: { guidanceNote: string; candidates: ScoreCandidate[] }): Recommendation {
  const guidance = parseGuidance(opts.guidanceNote);
  if (opts.candidates.length === 0) {
    return {
      status: "no_feasible_award",
      kind: "none",
      awards: [],
      rankedPackages: [],
      scores: [],
      weights: guidance.weights,
      totalScore: 0,
      guidance,
      violations: ["No valid supplier offers were submitted."],
    };
  }

  const scores = scoreAll(opts.candidates, guidance);
  const packages = buildPackages(opts.candidates, scores, guidance);

  if (packages.length === 0) {
    // Hard constraints are never silently relaxed.
    return {
      status: "no_feasible_award",
      kind: "none",
      awards: [],
      rankedPackages: [],
      scores,
      weights: guidance.weights,
      totalScore: 0,
      guidance,
      violations: diagnoseInfeasibility(opts.candidates, scores, guidance),
    };
  }

  packages.sort((a, b) => {
    if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
    return a.awards.map((x) => x.supplierId).join(",").localeCompare(b.awards.map((x) => x.supplierId).join(","));
  });
  const winner = packages[0]!;
  return {
    status: "feasible",
    kind: winner.kind,
    awards: winner.awards,
    rankedPackages: packages,
    scores,
    weights: guidance.weights,
    totalScore: winner.totalScore,
    guidance,
    violations: [],
  };
}
