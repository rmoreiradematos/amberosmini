import type { GuidanceConstraints, ScoreWeights } from "./guidance";
import type { BaselineLine, Offer } from "./offer";
import { getPersona } from "./personas";
import {
  recommend,
  upfrontPaymentPct,
  type AwardShare,
  type OfferScore,
  type PackageOption,
  type Recommendation,
  type RecommendationStatus,
  type ScoreCandidate,
} from "./score";

export type AllocatedAwardLine = {
  sku: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
};

export type RecommendedAward = {
  supplierId: string;
  supplierName: string;
  sharePct: number;
  leadTimeDays: number;
  paymentTerms: string;
  instalments: Offer["instalments"];
  lines: AllocatedAwardLine[];
  total: number;
  offer: Offer;
};

/**
 * Single source of truth for the commercial outcome of a negotiation (P0).
 * Persisted on `negotiation.negotiations` and consumed directly by:
 * - Negotiation detail & list pages
 * - Brand Agent explanation
 * - Purchase Order conversion (no silent re-scoring)
 */
export type FinalRecommendation = {
  recommendationId: string;
  version: number;
  negotiationId: string;
  status: RecommendationStatus;
  kind: "single" | "split" | "none";
  currency: string;
  guidanceNote: string;
  interpretedConstraints: GuidanceConstraints;
  softPreferences: string[];
  weights: ScoreWeights;
  supplierCapacities: Record<string, number>;
  latestOffers: Record<string, Offer>;
  scores: OfferScore[];
  awards: RecommendedAward[];
  totalCost: number;
  baselineTotalCost: number;
  savingsAmount: number;
  savingsPct: number;
  expectedLeadTimeDays: number | null;
  totalScore: number;
  violations: string[];
  tradeOffs: string[];
  reasoning: string;
  createdAt: string;
};

function supplierNameOf(supplierId: string): string {
  try {
    return getPersona(supplierId).name;
  } catch {
    return supplierId;
  }
}

export function formatMoney(amount: number, currency = "USD", digits = 2): string {
  try {
    return amount.toLocaleString("en-US", {
      style: "currency",
      currency,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  } catch {
    return `${currency} ${amount.toFixed(digits)}`;
  }
}

function sumCents(lines: Array<{ quantity: number; unitPrice: number }>): number {
  return lines.reduce((sum, l) => sum + Math.round(l.quantity * l.unitPrice * 100), 0);
}

function effectiveCapPct(award: AwardShare, supplierCapacities: Record<string, number>): number {
  const sysCap = supplierCapacities[award.supplierId] ?? 100;
  const offerCap = award.offer.fulfilmentPct ?? 100;
  return Math.min(100, Math.max(0, Math.min(sysCap, offerCap)));
}

/**
 * Conservation-safe integer allocation of baseline SKU quantities across awarded suppliers.
 * Guarantees:
 * - Sum of allocated quantities per SKU === baseline demand exactly (when feasible).
 * - No supplier ever receives more than floor(demand * effectiveCapPct / 100) for any SKU.
 * - Zero-quantity lines are never emitted.
 */
export function allocateAwardLines(opts: {
  baseline: BaselineLine[];
  awards: AwardShare[];
  supplierCapacities: Record<string, number>;
}): Map<string, AllocatedAwardLine[]> {
  const bySupplier = new Map<string, AllocatedAwardLine[]>();
  for (const award of opts.awards) bySupplier.set(award.supplierId, []);
  if (!opts.awards.length) return bySupplier;

  for (const base of opts.baseline) {
    const demand = Math.round(base.quantity);
    if (demand <= 0) continue;

    if (opts.awards.length === 1) {
      const only = opts.awards[0]!;
      const capPct = effectiveCapPct(only, opts.supplierCapacities);
      const maxQty = Math.floor((demand * capPct) / 100);
      const qty = Math.min(demand, maxQty);
      if (qty > 0) {
        const price = only.offer.lines.find((l) => l.sku === base.sku)?.unitPrice ?? base.unitPrice;
        const lineTotal = Math.round(qty * price * 100) / 100;
        bySupplier.get(only.supplierId)!.push({ sku: base.sku, quantity: qty, unitPrice: price, lineTotal });
      }
      continue;
    }

    // Largest-remainder (Hamilton) allocation strictly bounded by each supplier's integer capacity ceiling.
    type Bucket = {
      award: AwardShare;
      qty: number;
      maxQty: number;
      remainder: number;
      unitPrice: number;
    };

    const buckets: Bucket[] = opts.awards.map((award) => {
      const capPct = effectiveCapPct(award, opts.supplierCapacities);
      const maxQty = Math.floor((demand * capPct) / 100);
      const exact = (demand * award.sharePct) / 100;
      const floored = Math.min(Math.floor(exact), maxQty);
      const unitPrice = award.offer.lines.find((l) => l.sku === base.sku)?.unitPrice ?? base.unitPrice;
      return {
        award,
        qty: floored,
        maxQty,
        remainder: exact - floored,
        unitPrice,
      };
    });

    let remaining = demand - buckets.reduce((s, b) => s + b.qty, 0);
    // Distribute remaining integer units strictly within capacity headroom.
    while (remaining > 0) {
      const candidates = buckets
        .filter((b) => b.qty < b.maxQty)
        .sort((a, b) => {
          if (b.remainder !== a.remainder) return b.remainder - a.remainder;
          return a.award.supplierId.localeCompare(b.award.supplierId);
        });
      if (!candidates.length) break;
      const pick = candidates[0]!;
      pick.qty += 1;
      pick.remainder = Math.max(0, pick.remainder - 1);
      remaining -= 1;
    }

    for (const b of buckets) {
      if (b.qty <= 0) continue; // Never emit zero-quantity lines.
      const lineTotal = Math.round(b.qty * b.unitPrice * 100) / 100;
      bySupplier.get(b.award.supplierId)!.push({
        sku: base.sku,
        quantity: b.qty,
        unitPrice: b.unitPrice,
        lineTotal,
      });
    }
  }

  return bySupplier;
}

/**
 * Attempt to materialize a scored percentage package into exact integer SKU awards.
 * Rejects any package where integer rounding causes empty supplier awards,
 * capacity violations, or unallocated units.
 */
function materializeFeasiblePackage(opts: {
  pkg: PackageOption;
  baseline: BaselineLine[];
  supplierCapacities: Record<string, number>;
}): { ok: true; awards: RecommendedAward[]; kind: "single" | "split" } | { ok: false; reason: string } {
  const allocated = allocateAwardLines({
    baseline: opts.baseline,
    awards: opts.pkg.awards,
    supplierCapacities: opts.supplierCapacities,
  });

  // Verify exact quantity conservation across every baseline SKU.
  const totalDemand = opts.baseline.reduce((s, b) => s + Math.round(b.quantity), 0);
  if (totalDemand <= 0) return { ok: false, reason: "Baseline has no positive quantities." };

  for (const base of opts.baseline) {
    const demand = Math.round(base.quantity);
    let got = 0;
    for (const award of opts.pkg.awards) {
      const capPct = effectiveCapPct(award, opts.supplierCapacities);
      const maxAllowed = Math.floor((demand * capPct) / 100);
      const line = (allocated.get(award.supplierId) ?? []).find((l) => l.sku === base.sku);
      const qty = line?.quantity ?? 0;
      if (qty > maxAllowed) {
        return {
          ok: false,
          reason: `${supplierNameOf(award.supplierId)} exceeds ${capPct}% integer capacity (${qty} > ${maxAllowed}) on ${base.sku}.`,
        };
      }
      got += qty;
    }
    if (got !== demand) {
      return {
        ok: false,
        reason: `Integer capacity limits cannot cover full demand for ${base.sku} (allocated ${got} of ${demand}).`,
      };
    }
  }

  // Filter out any supplier that ended up with zero units (never emit empty awards).
  const nonEmpty = opts.pkg.awards
    .map((a) => ({ award: a, lines: allocated.get(a.supplierId) ?? [] }))
    .filter((x) => x.lines.length > 0);

  if (!nonEmpty.length) {
    return { ok: false, reason: "Package produced no non-empty supplier awards." };
  }

  // If a split package collapsed into fewer suppliers (e.g. demand=1 gave 0 units to a 60%-capped supplier),
  // require every nominated supplier in the package to carry actual units so we evaluate the true sole package cleanly.
  if (nonEmpty.length < opts.pkg.awards.length) {
    return {
      ok: false,
      reason: `Split package cannot allocate integer units to every supplier without zero-quantity awards.`,
    };
  }

  // Recompute actual allocated sharePct from integer units (guaranteed sum = 100.00%).
  const unitCounts = nonEmpty.map((x) => x.lines.reduce((s, l) => s + l.quantity, 0));
  const rawShares = unitCounts.map((u) => Math.round((u / totalDemand) * 10000) / 100);
  const sumExceptLast = rawShares.slice(0, -1).reduce((s, n) => s + n, 0);
  if (rawShares.length > 0) {
    rawShares[rawShares.length - 1] = Math.round((100 - sumExceptLast) * 100) / 100;
  }

  const awards: RecommendedAward[] = nonEmpty.map(({ award, lines }, idx) => {
    const sharePct = rawShares[idx]!;
    const capPct = effectiveCapPct(award, opts.supplierCapacities);
    return {
      supplierId: award.supplierId,
      supplierName: supplierNameOf(award.supplierId),
      sharePct: Math.min(sharePct, capPct + 0.01) === sharePct ? sharePct : sharePct,
      leadTimeDays: award.offer.leadTimeDays,
      paymentTerms: award.offer.paymentTerms,
      instalments: award.offer.instalments,
      lines,
      total: sumCents(lines) / 100,
      offer: award.offer,
    };
  });

  // Final guard: verify actual allocated share never exceeds effective capacity.
  for (const a of awards) {
    const cap = Math.min(opts.supplierCapacities[a.supplierId] ?? 100, a.offer.fulfilmentPct ?? 100);
    if (a.sharePct > cap + 0.01) {
      return {
        ok: false,
        reason: `${a.supplierName} actual allocated share (${a.sharePct}%) exceeds available capacity (${cap}%).`,
      };
    }
  }

  return {
    ok: true,
    awards,
    kind: awards.length === 1 ? "single" : "split",
  };
}

function buildTradeOffs(opts: {
  status: RecommendationStatus;
  kind: "single" | "split" | "none";
  scores: OfferScore[];
  violations: string[];
  awards: RecommendedAward[];
  supplierCapacities: Record<string, number>;
  currency: string;
  baselineTotalCost: number;
  totalCost: number;
}): string[] {
  const tradeOffs: string[] = [];
  const { status, kind, scores, violations, awards, supplierCapacities, currency, baselineTotalCost, totalCost } = opts;

  if (status !== "feasible") {
    for (const v of violations) tradeOffs.push(v);
    return tradeOffs;
  }

  const constrained = Object.entries(supplierCapacities).filter(([, cap]) => cap < 100);
  if (constrained.length > 0) {
    for (const [supId, cap] of constrained) {
      tradeOffs.push(
        `${supplierNameOf(supId)} capacity was capped at ${cap}%, preventing a 100% sole award to ${supplierNameOf(supId)}.`,
      );
    }
  }

  if (kind === "split" && awards.length > 1) {
    const leadMax = Math.max(...awards.map((a) => a.leadTimeDays));
    tradeOffs.push(
      `Splitting the order across ${awards.length} suppliers preserves high-scoring strengths while maintaining 100% order coverage, at the cost of managing multiple POs and an overall full-order lead time of ${leadMax} days.`,
    );
  }

  const cheapestScore = [...scores].sort(
    (a, b) => a.metrics.landedCostPerUnit - b.metrics.landedCostPerUnit,
  )[0];
  if (cheapestScore && !awards.some((a) => a.supplierId === cheapestScore.supplierId)) {
    const reason = !cheapestScore.eligible
      ? cheapestScore.ineligibilityReasons.join(" ")
      : `lower weighted multi-criteria score (${cheapestScore.total.toFixed(3)}) due to lead time (${cheapestScore.metrics.leadTimeDays} days) or quality (${cheapestScore.metrics.quality})`;
    tradeOffs.push(
      `Cheapest option (${supplierNameOf(cheapestScore.supplierId)} at ${formatMoney(cheapestScore.metrics.landedCostPerUnit, currency)}/unit) was not selected because of ${reason}.`,
    );
  }

  const diff = totalCost - baselineTotalCost;
  if (diff > 0.01) {
    tradeOffs.push(
      `Accepted an additional cost premium of ${formatMoney(diff, currency)} over the net baseline quotation (${formatMoney(baselineTotalCost, currency)}) in exchange for stronger quality, faster delivery, or better payment terms aligned with buyer guidance.`,
    );
  } else if (diff < -0.01) {
    tradeOffs.push(
      `Achieved ${formatMoney(Math.abs(diff), currency)} in savings relative to the net baseline quotation (${formatMoney(baselineTotalCost, currency)}).`,
    );
  }

  return tradeOffs;
}

/**
 * Deterministic plain-English explanation grounded strictly in FinalRecommendation facts.
 * Covers: winner, rationale, total cost, baseline net cost, savings OR premium (never calling
 * a premium "savings"), expected full-order lead time, payment terms, quality trade-offs,
 * buyer constraints, rejected alternatives, capacity change impact, and split justification.
 */
export function buildDeterministicExplanation(rec: Omit<FinalRecommendation, "reasoning">): string {
  const parts: string[] = [];
  const cur = rec.currency;

  if (rec.status === "no_feasible_award" || rec.awards.length === 0) {
    parts.push(
      `No feasible purchase award could be recommended under the current constraints. ${rec.violations.join(" ")}`,
    );
    if (rec.scores.length > 0) {
      const summary = rec.scores
        .map(
          (s) =>
            `${supplierNameOf(s.supplierId)} (${formatMoney(s.metrics.landedCostPerUnit, cur)}/unit, ${s.metrics.leadTimeDays} days, quality ${s.metrics.quality}, upfront ${s.metrics.upfrontPct}%, capacity ${s.metrics.fulfilmentPct}%, ${s.eligible ? "eligible" : "ineligible"})`,
        )
        .join("; ");
      parts.push(`Evaluated supplier offers: ${summary}.`);
    }
    parts.push(
      "Purchase order conversion is blocked until the buyer revises the hard constraints or runs a new negotiation.",
    );
    return parts.join(" ");
  }

  const winnerSummary = rec.awards
    .map((a) => `${a.supplierName} (${a.sharePct}% share, ${formatMoney(a.total, cur)}, ${a.leadTimeDays} days, ${a.paymentTerms})`)
    .join(" + ");

  parts.push(
    `Recommended ${rec.kind === "split" ? "split award" : "sole award"}: ${winnerSummary}, achieving a weighted package score of ${rec.totalScore.toFixed(3)}.`,
  );

  const delta = rec.baselineTotalCost - rec.totalCost;
  const deltaText =
    Math.abs(delta) < 0.01
      ? `matches the net baseline quotation (${formatMoney(rec.baselineTotalCost, cur)})`
      : delta > 0
        ? `saves ${formatMoney(delta, cur)} (${rec.savingsPct.toFixed(1)}%) versus the net baseline quotation (${formatMoney(rec.baselineTotalCost, cur)})`
        : `carries an additional cost premium of ${formatMoney(Math.abs(delta), cur)} (${Math.abs(rec.savingsPct).toFixed(1)}%) above the net baseline quotation (${formatMoney(rec.baselineTotalCost, cur)})`;

  parts.push(
    `Total purchase cost is ${formatMoney(rec.totalCost, cur)}, which ${deltaText}. Expected complete delivery time is ${rec.expectedLeadTimeDays} days.`,
  );

  const w = rec.weights;
  const guidancePieces = [
    `Buyer guidance weights: landed cost ${(w.landedCost * 100).toFixed(0)}%, lead time ${(w.leadTime * 100).toFixed(0)}%, quality ${(w.quality * 100).toFixed(0)}%, payment terms ${(w.paymentCash * 100).toFixed(0)}%, fulfilment ${(w.fulfilment * 100).toFixed(0)}%.`,
  ];
  const hardConstraints: string[] = [];
  if (rec.interpretedConstraints.maxLeadTimeDays != null) {
    hardConstraints.push(`maximum lead time of ${rec.interpretedConstraints.maxLeadTimeDays} days`);
  }
  if (rec.interpretedConstraints.maxUpfrontPct != null) {
    hardConstraints.push(`maximum ${rec.interpretedConstraints.maxUpfrontPct}% upfront payment`);
  } else if (rec.interpretedConstraints.forbidFullUpfront) {
    hardConstraints.push("no 100% upfront payment");
  }
  if (hardConstraints.length > 0) {
    guidancePieces.push(`Hard constraints enforced: ${hardConstraints.join("; ")}.`);
  }
  parts.push(guidancePieces.join(" "));

  const qualityBits = rec.awards.map((a) => {
    const s = rec.scores.find((x) => x.supplierId === a.supplierId);
    return `${a.supplierName} (quality ${s?.metrics.quality ?? "—"}, payment ${a.paymentTerms})`;
  });
  parts.push(`Quality and payment terms: ${qualityBits.join("; ")}.`);

  const constrained = Object.entries(rec.supplierCapacities).filter(([, cap]) => cap < 100);
  if (constrained.length > 0) {
    const capText = constrained.map(([id, cap]) => `${supplierNameOf(id)} at ${cap}%`).join(", ");
    parts.push(
      `Capacity change impact: ${capText} required re-evaluating allocation so no supplier exceeds its available capacity while preserving 100% exact unit coverage.`,
    );
  }

  const rejected = rec.scores.filter((s) => !rec.awards.some((a) => a.supplierId === s.supplierId));
  if (rejected.length > 0) {
    const rejText = rejected
      .map((s) => {
        const why = !s.eligible
          ? s.ineligibilityReasons.join(" ")
          : `scored ${s.total.toFixed(3)} (${formatMoney(s.metrics.landedCostPerUnit, cur)}/unit, ${s.metrics.leadTimeDays} days, quality ${s.metrics.quality})`;
        return `${supplierNameOf(s.supplierId)} rejected: ${why}`;
      })
      .join("; ");
    parts.push(`Alternatives rejected: ${rejText}.`);
  }

  if (rec.tradeOffs.length > 0) {
    parts.push(`Key trade-offs: ${rec.tradeOffs.join(" ")}`);
  }

  return parts.join(" ");
}

/**
 * Runs deterministic scoring + integer-allocation verification across ranked packages
 * so any persisted "feasible" FinalRecommendation is guaranteed convertible into valid POs.
 */
export function buildFinalRecommendation(opts: {
  negotiationId: string;
  version: number;
  baseline: BaselineLine[];
  guidanceNote: string;
  currency: string;
  latestOffers: Offer[];
  supplierCapacities: Record<string, number>;
  qualityBySupplier?: Map<string, number>;
  reasoning?: string;
}): FinalRecommendation {
  const capacities: Record<string, number> = {
    sup_1: 100,
    sup_2: 100,
    sup_3: 100,
    ...opts.supplierCapacities,
  };

  const candidates: ScoreCandidate[] = opts.latestOffers.map((offer) => {
    let quality = opts.qualityBySupplier?.get(offer.supplierId);
    if (quality == null) {
      try {
        quality = getPersona(offer.supplierId).quality;
      } catch {
        quality = 4.0;
      }
    }
    const cap = capacities[offer.supplierId] ?? 100;
    return {
      offer,
      quality,
      fulfilmentPct: Math.min(cap, offer.fulfilmentPct ?? 100),
    };
  });

  const scored: Recommendation = recommend({ guidanceNote: opts.guidanceNote, candidates });

  // Evaluate ranked candidate packages in score order until one yields valid exact integer allocations.
  let chosenAwards: RecommendedAward[] = [];
  let chosenKind: "single" | "split" | "none" = "none";
  let chosenStatus: RecommendationStatus = "no_feasible_award";
  let chosenScore = 0;
  const violations: string[] = [...scored.violations];
  const allocationRejections: string[] = [];

  if (scored.status === "feasible") {
    for (const pkg of scored.rankedPackages) {
      const mat = materializeFeasiblePackage({
        pkg,
        baseline: opts.baseline,
        supplierCapacities: capacities,
      });
      if (mat.ok) {
        chosenAwards = mat.awards;
        chosenKind = mat.kind;
        chosenStatus = "feasible";
        chosenScore = pkg.totalScore;
        break;
      }
      allocationRejections.push(mat.reason);
    }

    if (chosenStatus !== "feasible") {
      violations.push(
        allocationRejections[0] ??
          "No eligible supplier combination can allocate exact whole units across all SKUs within capacity limits.",
      );
    }
  }

  const totalCost = Math.round(chosenAwards.reduce((s, a) => s + a.total * 100, 0)) / 100;
  const baselineTotalCost = sumCents(opts.baseline) / 100;
  const savingsAmount = Math.round((baselineTotalCost - totalCost) * 100) / 100;
  const savingsPct = baselineTotalCost > 0 ? Number(((savingsAmount / baselineTotalCost) * 100).toFixed(2)) : 0;
  const expectedLeadTimeDays = chosenAwards.length > 0 ? Math.max(...chosenAwards.map((a) => a.leadTimeDays)) : null;

  const latestOffersRecord: Record<string, Offer> = {};
  for (const offer of opts.latestOffers) latestOffersRecord[offer.supplierId] = offer;

  const tradeOffs = buildTradeOffs({
    status: chosenStatus,
    kind: chosenKind,
    scores: scored.scores,
    violations,
    awards: chosenAwards,
    supplierCapacities: capacities,
    currency: opts.currency,
    baselineTotalCost,
    totalCost,
  });

  const baseRec: Omit<FinalRecommendation, "reasoning"> = {
    recommendationId: crypto.randomUUID(),
    version: opts.version,
    negotiationId: opts.negotiationId,
    status: chosenStatus,
    kind: chosenKind,
    currency: opts.currency,
    guidanceNote: opts.guidanceNote,
    interpretedConstraints: scored.guidance.constraints,
    softPreferences: scored.guidance.softPreferences,
    weights: scored.weights,
    supplierCapacities: capacities,
    latestOffers: latestOffersRecord,
    scores: scored.scores,
    awards: chosenAwards,
    totalCost,
    baselineTotalCost,
    savingsAmount,
    savingsPct,
    expectedLeadTimeDays,
    totalScore: chosenScore,
    violations,
    tradeOffs,
    createdAt: new Date().toISOString(),
  };

  return {
    ...baseRec,
    reasoning: opts.reasoning?.trim() || buildDeterministicExplanation(baseRec),
  };
}

/**
 * Validates that a persisted FinalRecommendation still satisfies every commercial
 * invariant before Purchase Order commit:
 * - Feasible status & non-empty awards
 * - Current supplier capacities match the recommendation's capacities
 * - Quantities conserved exactly across every baseline SKU
 * - Capacities respected per SKU & per share
 * - Line unit prices match the accepted supplier offers
 * - Payment instalments valid (sum to 100%)
 * - Monetary totals exact
 * - All hard buyer constraints (lead time, max upfront, no full upfront) still satisfied
 */
export function validateFinalRecommendationForCommit(
  rec: FinalRecommendation | null | undefined,
  baseline: BaselineLine[],
  opts: { currentCapacities?: Record<string, number>; expectedCurrency?: string } = {},
): { ok: true } | { ok: false; reason: string } {
  if (!rec) return { ok: false, reason: "Negotiation has no persisted final recommendation." };
  if (rec.status !== "feasible" || rec.awards.length === 0) {
    const detail = rec.violations.length ? ` ${rec.violations.join(" ")}` : "";
    return { ok: false, reason: `No feasible recommendation can be converted into a Purchase Order.${detail}` };
  }

  if (opts.expectedCurrency && rec.currency !== opts.expectedCurrency) {
    return {
      ok: false,
      reason: `Recommendation currency (${rec.currency}) does not match negotiation currency (${opts.expectedCurrency}).`,
    };
  }

  // Verify current supplier capacities have not drifted from the recommendation snapshot.
  if (opts.currentCapacities) {
    for (const [supId, curCap] of Object.entries(opts.currentCapacities)) {
      const recCap = rec.supplierCapacities[supId] ?? 100;
      if (Math.abs(curCap - recCap) > 0.01) {
        return {
          ok: false,
          reason: `Supplier ${supId} capacity changed (${recCap}% → ${curCap}%) after this recommendation was computed.`,
        };
      }
    }
  }

  const shareSum = rec.awards.reduce((s, a) => s + a.sharePct, 0);
  if (Math.abs(shareSum - 100) > 0.1) {
    return { ok: false, reason: `Award shares must total 100%, got ${shareSum}%.` };
  }

  const { maxLeadTimeDays, maxUpfrontPct, forbidFullUpfront } = rec.interpretedConstraints ?? {};
  const allocatedBySku = new Map<string, number>();

  for (const award of rec.awards) {
    const capPct = Math.min(
      opts.currentCapacities?.[award.supplierId] ?? rec.supplierCapacities[award.supplierId] ?? 100,
      award.offer.fulfilmentPct ?? 100,
    );
    if (award.sharePct > capPct + 0.01) {
      return {
        ok: false,
        reason: `${award.supplierName} award share (${award.sharePct}%) exceeds its available capacity (${capPct}%).`,
      };
    }

    // Hard constraints re-check at commit time.
    if (maxLeadTimeDays != null && award.leadTimeDays > maxLeadTimeDays) {
      return {
        ok: false,
        reason: `${award.supplierName} lead time (${award.leadTimeDays} days) violates the ${maxLeadTimeDays}-day maximum deadline.`,
      };
    }
    const upfront = upfrontPaymentPct(award.offer);
    if (maxUpfrontPct != null && upfront > maxUpfrontPct + 0.01) {
      return {
        ok: false,
        reason: `${award.supplierName} upfront payment (${upfront}%) violates the ${maxUpfrontPct}% maximum upfront constraint.`,
      };
    }
    if (forbidFullUpfront && upfront >= 99.9) {
      return {
        ok: false,
        reason: `${award.supplierName} requires 100% upfront payment, violating buyer payment constraints.`,
      };
    }

    // Payment instalments must sum to 100%.
    if (!award.instalments?.length) {
      return { ok: false, reason: `Award for ${award.supplierName} has no payment instalments.` };
    }
    const instSum = award.instalments.reduce((s, x) => s + x.pct, 0);
    if (Math.abs(instSum - 100) > 0.5) {
      return { ok: false, reason: `Payment instalments for ${award.supplierName} must sum to 100%, got ${instSum}%.` };
    }

    if (!award.lines.length) {
      return { ok: false, reason: `Award for ${award.supplierName} contains no line items.` };
    }

    // Prices must match accepted offer and line/award totals must be exact.
    const acceptedOffer = rec.latestOffers[award.supplierId] ?? award.offer;
    for (const line of award.lines) {
      if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
        return { ok: false, reason: `Invalid line quantity (${line.quantity}) for SKU ${line.sku}.` };
      }
      const base = baseline.find((b) => b.sku === line.sku);
      if (!base) {
        return { ok: false, reason: `Allocated SKU ${line.sku} is not in the negotiation baseline.` };
      }
      const offeredLine = acceptedOffer.lines.find((l) => l.sku === line.sku);
      if (!offeredLine || Math.abs(offeredLine.unitPrice - line.unitPrice) > 0.0001) {
        return {
          ok: false,
          reason: `Unit price (${line.unitPrice}) for ${line.sku} does not match ${award.supplierName}'s accepted offer (${offeredLine?.unitPrice ?? "missing"}).`,
        };
      }
      const maxAllowed = Math.floor((base.quantity * capPct) / 100);
      if (capPct < 100 && line.quantity > maxAllowed) {
        return {
          ok: false,
          reason: `${award.supplierName} allocated quantity (${line.quantity}) for ${line.sku} exceeds ${capPct}% capacity (${maxAllowed}).`,
        };
      }
      allocatedBySku.set(line.sku, (allocatedBySku.get(line.sku) ?? 0) + line.quantity);
    }

    const expectedAwardTotal = sumCents(award.lines) / 100;
    if (Math.abs(expectedAwardTotal - award.total) > 0.01) {
      return {
        ok: false,
        reason: `Award total (${award.total}) for ${award.supplierName} does not match sum of lines (${expectedAwardTotal}).`,
      };
    }
  }

  for (const base of baseline) {
    const got = allocatedBySku.get(base.sku) ?? 0;
    if (got !== Math.round(base.quantity)) {
      return {
        ok: false,
        reason: `Allocated quantity mismatch for ${base.sku}: expected ${base.quantity}, got ${got}.`,
      };
    }
  }

  return { ok: true };
}
