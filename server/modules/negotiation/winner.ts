import { getPersona } from "./personas";
import { recommend, type Recommendation, type ScoreCandidate } from "./score";
import { get, list, type NegotiationDetail, type NegotiationSummary } from "./store";

export type WinnerExplanation = {
  negotiationId: string;
  recommendation: Recommendation;
  /** Plain-English lines citing only scored numbers (no model). */
  lines: string[];
};

/** Negotiations still in flight (pending or running). */
export async function listOpen(): Promise<NegotiationSummary[]> {
  return (await list()).filter((n) => n.status === "pending" || n.status === "running");
}

function latestSupplierCandidates(detail: NegotiationDetail): ScoreCandidate[] {
  const latest = new Map<string, (typeof detail.offers)[number]>();
  for (const row of [...detail.offers].sort((a, b) => a.seq - b.seq)) {
    if (row.speaker !== "supplier") continue;
    latest.set(row.supplierId, row);
  }
  const out: ScoreCandidate[] = [];
  for (const row of latest.values()) {
    let quality = 4;
    try {
      quality = getPersona(row.supplierId).quality;
    } catch {
      /* unknown supplier id — keep a neutral quality */
    }
    out.push({ offer: row.offer, quality, fulfilmentPct: 100 });
  }
  return out;
}

function supplierLabel(supplierId: string): string {
  try {
    return getPersona(supplierId).name;
  } catch {
    return supplierId;
  }
}

function formatWinner(recommendation: Recommendation): string[] {
  if (!recommendation.awards.length) {
    return ["No recommendation yet — there are no scored supplier offers on this negotiation."];
  }
  const names = recommendation.awards.map((a) => `${supplierLabel(a.supplierId)} (${a.sharePct}%)`).join(", ");
  const kind = recommendation.kind === "split" ? "split award" : "sole award";
  const lines = [`**${names}** won as a ${kind} with package score **${recommendation.totalScore.toFixed(3)}**.`];
  for (const a of recommendation.awards) {
    const score = recommendation.scores.find((s) => s.supplierId === a.supplierId);
    if (!score) continue;
    const m = score.metrics;
    lines.push(
      `${supplierLabel(a.supplierId)}: landed cost **$${m.landedCostPerUnit.toFixed(2)}**/unit, lead time **${m.leadTimeDays} days**, quality **${m.quality}**, payment cash impact **${m.paymentCashImpact.toFixed(1)}**, fulfilment **${m.fulfilmentPct}%** (score ${score.total.toFixed(3)}).`,
    );
  }
  const w = recommendation.weights;
  lines.push(
    `Weights used: landed cost ${(w.landedCost * 100).toFixed(0)}%, lead time ${(w.leadTime * 100).toFixed(0)}%, quality ${(w.quality * 100).toFixed(0)}%, payment ${(w.paymentCash * 100).toFixed(0)}%, fulfilment ${(w.fulfilment * 100).toFixed(0)}%.`,
  );
  return lines;
}

/**
 * Deterministic “why did they win?” from the negotiation’s latest supplier
 * offers and the scorer (ADR-005). Optional supplierId filters to a negotiation
 * where that supplier is among the awards; otherwise the newest completed run.
 */
export async function explainWinner(opts: { negotiationId?: string; supplierId?: string } = {}): Promise<WinnerExplanation | null> {
  let detail: NegotiationDetail | null = null;

  if (opts.negotiationId) {
    detail = await get(opts.negotiationId);
  } else {
    const completed = (await list()).filter((n) => n.status === "completed");
    for (const summary of completed) {
      const d = await get(summary.id);
      if (!d || !d.offers.some((o) => o.speaker === "supplier")) continue;
      const candidates = latestSupplierCandidates(d);
      if (!candidates.length) continue;
      const recommendation = recommend({ guidanceNote: d.guidanceNote, candidates });
      if (opts.supplierId && !recommendation.awards.some((a) => a.supplierId === opts.supplierId)) continue;
      detail = d;
      break;
    }
  }

  if (!detail) return null;

  const candidates = latestSupplierCandidates(detail);
  if (!candidates.length) return null;

  const recommendation = recommend({ guidanceNote: detail.guidanceNote, candidates });
  return {
    negotiationId: detail.id,
    recommendation,
    lines: formatWinner(recommendation),
  };
}
