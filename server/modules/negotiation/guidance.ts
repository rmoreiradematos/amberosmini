import { z } from "zod";
import { generateStructured } from "../../ai/llm";
import { env } from "../../env";

/**
 * Turn the free-text guidance note into scorer weights, hard constraints, and
 * explicit review warnings (ADR-005). Deterministic validation is always
 * authoritative; optional structured LLM extraction can enrich semantic parsing
 * when a live model is enabled, but never overrides or relaxes hard rules.
 */

export type ScoreCriterion = "landedCost" | "leadTime" | "quality" | "paymentCash" | "fulfilment";

export type ScoreWeights = Record<ScoreCriterion, number>;

export type GuidanceConstraints = {
  /** Offers slower than this are ineligible. Hard constraint: never silently relaxed. */
  maxLeadTimeDays?: number;
  /** Offers requiring more than this % upfront (at order) are ineligible. */
  maxUpfrontPct?: number;
  /** When true, offers requiring 100% upfront payment are ineligible. */
  forbidFullUpfront?: boolean;
};

export type ParsedGuidance = {
  weights: ScoreWeights;
  constraints: GuidanceConstraints;
  /** Human-readable soft priorities derived from the buyer's note. */
  softPreferences: string[];
  /** Unsupported or ambiguous hard-sounding buyer instructions flagged for review. */
  warnings: string[];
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
  const sum = CRITERIA.reduce((s, k) => s + Math.max(0.01, w[k]), 0);
  if (sum <= 0) return { ...DEFAULT_WEIGHTS };
  const out = { ...w };
  for (const k of CRITERIA) out[k] = Math.max(0.01, w[k]) / sum;
  return out;
}

const LEAD_DEADLINE_PATTERNS: RegExp[] = [
  /(?:within|under|in|max(?:imum)?(?:\s+delivery|\s+lead\s*time)?(?:\s+deadline)?(?:\s+of)?|no\s+more\s+than|at\s+most|cannot\s+exceed|can't\s+exceed|must\s+not\s+exceed|no\s+later\s+than|deadline(?:\s+of)?|limit(?:\s+of)?|by|<=|≤)\s+(\d+)\s*days?\b/i,
  /\b(?:deliver(?:ed|y)?|ship(?:ped|ment)?|arrive|ready)\s+(?:must\s+be\s+)?(?:in|within|under|by)\s+(\d+)\s*days?\b/i,
  /\b(\d+)\s*-?\s*days?\s+(?:delivery\s+)?(?:deadline|max|maximum|limit|cap)\b/i,
];

const LEAD_WEEKS_PATTERNS: RegExp[] = [
  /(?:within|under|in|max(?:imum)?(?:\s+delivery|\s+lead\s*time)?(?:\s+of)?|no\s+more\s+than|at\s+most|cannot\s+exceed|deadline(?:\s+of)?)\s+(\d+)\s*weeks?\b/i,
  /\b(\d+)\s*-?\s*weeks?\s+(?:delivery\s+)?(?:deadline|max|maximum|limit|cap)\b/i,
];

const MAX_UPFRONT_PATTERNS: RegExp[] = [
  /(?:no\s+more\s+than|max(?:imum)?(?:\s+of)?|at\s+most|up\s+to|cap(?:ped)?\s+at|cannot\s+exceed|can't\s+exceed|must\s+not\s+exceed|limit(?:ed)?\s+to|<=|≤)\s+(\d+(?:\.\d+)?)\s*%\s*(?:upfront|up-front|deposit|advance|down\s*payment|at\s+order)\b/i,
  /\b(?:upfront|up-front|deposit|advance)\s*(?:payment|terms?)?\s*(?:must\s+be|cannot\s+exceed|can't\s+exceed|at\s+most|max(?:imum)?|under|below|<=|≤)\s*(\d+(?:\.\d+)?)\s*%/i,
];

const FORBID_FULL_UPFRONT_PATTERNS: RegExp[] = [
  /(?:cannot|can't|won't|will\s+not|refuse|never|do\s+not|don't|unable\s+to|must\s+not|no)\s+(?:accept|allow|do|pay|approve)?\s*(?:a\s+)?(?:full|100\s*%|100\s+percent|all)\s*(?:upfront|up-front|in\s+advance|advance\s+payment)/i,
  /\bno\s+(?:full|100\s*%)\s*(?:upfront|up-front)\b/i,
];

const CRITERION_TERMS: Record<ScoreCriterion, RegExp> = {
  landedCost: /\b(?:price|cost|pricing|unit\s+price|landed\s+cost|budget|cheap(?:est|er)?|lowest\s+price|pre[cç]o|custo)\b/i,
  leadTime: /\b(?:lead\s*time|delivery\s+time|delivery\s+speed|speed|fast(?:er|est)?|quick(?:er)?|urgent|asap|timeline|turnaround|prazo)\b/i,
  quality: /\b(?:quality|craftsmanship|premium|rating|defect|qualidade)\b/i,
  paymentCash: /\b(?:payment(?:\s+terms?)?|cash(?:\s*flow)?|working\s+capital|upfront|deposit|terms|pagamento|caixa)\b/i,
  fulfilment: /\b(?:fulfil(?:l)?ment|coverage|capacity|full\s+order|cobertura)\b/i,
};

const COMPARE_SEP = /\b(?:over|more\s+than|above|ahead\s+of|instead\s+of|rather\s+than|before)\b/i;

function criteriaInPhrase(phrase: string): ScoreCriterion[] {
  const hits: ScoreCriterion[] = [];
  for (const k of CRITERIA) {
    if (CRITERION_TERMS[k].test(phrase)) hits.push(k);
  }
  return hits;
}

/**
 * Detect explicit comparative phrases like:
 * - "Prioritize lead time over cost" -> favored=[leadTime], deemphasized=[landedCost]
 * - "Prioritize cost over lead time" -> favored=[landedCost], deemphasized=[leadTime]
 * - "Quality matters more than price" -> favored=[quality], deemphasized=[landedCost]
 * - "Prioritize quality and lead time over cost" -> favored=[quality, leadTime], deemphasized=[landedCost]
 */
function parseRelativeComparisons(text: string): {
  favored: Set<ScoreCriterion>;
  deemphasized: Set<ScoreCriterion>;
} {
  const favored = new Set<ScoreCriterion>();
  const deemphasized = new Set<ScoreCriterion>();
  const clauses = text.split(/[.;,]+|\bwith\b|\bbut\b/i);
  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    if (!clause) continue;
    const m = COMPARE_SEP.exec(clause);
    if (!m || m.index === undefined) continue;
    const left = clause.slice(0, m.index);
    const right = clause.slice(m.index + m[0].length);
    const leftCriteria = criteriaInPhrase(left);
    const rightCriteria = criteriaInPhrase(right);
    if (leftCriteria.length > 0 && rightCriteria.length > 0) {
      for (const c of leftCriteria) favored.add(c);
      for (const c of rightCriteria) {
        if (!favored.has(c)) deemphasized.add(c);
      }
    }
  }
  return { favored, deemphasized };
}

/**
 * Detect hard-sounding constraints in the buyer's note that are not captured by
 * supported deterministic rules (lead time deadline, upfront cap, no full upfront),
 * so the UI can ask the buyer to review/clarify instead of silently ignoring them.
 */
function detectUnsupportedWarnings(text: string, constraints: GuidanceConstraints): string[] {
  const warnings: string[] = [];
  // Currency/budget hard cap not modeled as a hard constraint yet.
  if (/(?:budget|spend|total|cost)\s+(?:must\s+not\s+exceed|cannot\s+exceed|under|max(?:imum)?|cap(?:ped)?\s+at|below)\s*(?:\$|€|£|usd|eur)?\s*\d/i.test(text)) {
    warnings.push("Total budget cap detected in guidance note: cost is strongly weighted, but total spend caps are not enforced as a hard exclusion filter.");
  }
  // Minimum quality threshold (e.g. "quality >= 4.5" or "only suppliers rated above 4.5")
  if (/(?:quality|rating)\s*(?:must\s+be|at\s+least|above|over|>=|≥|>|min(?:imum)?)\s*\d/i.test(text)) {
    warnings.push("Numeric minimum quality rating detected: quality is weighted strongly, but minimum numeric quality thresholds should be verified on the recommendation.");
  }
  // Explicit supplier exclusion/inclusion
  if (/\b(?:exclude|do\s+not\s+use|never\s+use|ban|only\s+use)\s+supplier\s*\d/i.test(text)) {
    warnings.push("Supplier-specific exclusion/inclusion rule detected: verify awarded suppliers before PO conversion.");
  }
  // Ambiguous deadline mention without a parseable day/week number
  if (
    constraints.maxLeadTimeDays == null &&
    /\b(?:deadline|hard\s+cutoff|must\s+deliver\s+by|delivered\s+by)\b/i.test(text) &&
    !/\d+\s*(?:days?|weeks?)\b/i.test(text)
  ) {
    warnings.push("A delivery deadline was mentioned without a numeric day/week count (e.g. '30 days'); clarify as a day limit to enforce it as a hard constraint.");
  }
  // Ambiguous upfront restriction without a percentage
  if (
    constraints.maxUpfrontPct == null &&
    !constraints.forbidFullUpfront &&
    /\b(?:cannot|can't|must\s+not|no)\b.*\b(?:upfront|deposit|advance)\b/i.test(text) &&
    !/\b(?:full|100\s*%|\d+\s*%)\b/i.test(text)
  ) {
    warnings.push("An upfront payment restriction was mentioned without a clear percentage (e.g. 'no more than 20% upfront' or 'no full upfront payment').");
  }
  return warnings;
}

/**
 * Deterministic natural-language parser for buyer guidance.
 * Distinguishes hard constraints, soft preferences, relative priorities, and
 * unsupported/ambiguous instructions.
 */
export function parseGuidance(note: string): ParsedGuidance {
  const raw = note.trim();
  const text = raw.toLowerCase();
  const weights: ScoreWeights = { ...DEFAULT_WEIGHTS };
  const constraints: GuidanceConstraints = {};
  const softPreferences: string[] = [];

  if (!text) return { weights: renormalize(weights), constraints, softPreferences, warnings: [] };

  const { favored, deemphasized } = parseRelativeComparisons(text);

  // 1. Parse hard lead-time deadline (days or weeks).
  for (const pattern of LEAD_DEADLINE_PATTERNS) {
    const m = text.match(pattern);
    if (m) {
      const days = Number(m[1]);
      if (Number.isFinite(days) && days > 0) {
        constraints.maxLeadTimeDays = Math.round(days);
        break;
      }
    }
  }
  if (constraints.maxLeadTimeDays == null) {
    for (const pattern of LEAD_WEEKS_PATTERNS) {
      const m = text.match(pattern);
      if (m) {
        const weeks = Number(m[1]);
        if (Number.isFinite(weeks) && weeks > 0) {
          constraints.maxLeadTimeDays = Math.round(weeks * 7);
          break;
        }
      }
    }
  }

  // 2. Parse hard payment upfront constraints.
  for (const pattern of MAX_UPFRONT_PATTERNS) {
    const m = text.match(pattern);
    if (m) {
      const pct = Number(m[1]);
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
        constraints.maxUpfrontPct = pct;
        if (pct < 100) constraints.forbidFullUpfront = true;
        break;
      }
    }
  }
  if (!constraints.forbidFullUpfront) {
    for (const pattern of FORBID_FULL_UPFRONT_PATTERNS) {
      if (pattern.test(text)) {
        constraints.forbidFullUpfront = true;
        break;
      }
    }
  }

  // 3. Apply relative priorities first so "X over Y" always gives X strictly greater weight than Y.
  const boost = (key: ScoreCriterion, amount: number) => {
    weights[key] += amount;
  };

  if (favored.size > 0) {
    for (const c of favored) boost(c, 0.55);
    for (const c of deemphasized) weights[c] = Math.max(0.05, weights[c] - 0.12);
  }

  // 4. Apply non-deemphasized soft mentions.
  if (!deemphasized.has("leadTime") && CRITERION_TERMS.leadTime.test(text)) {
    if (!favored.has("leadTime")) boost("leadTime", 0.45);
    softPreferences.push("Prioritize shorter lead time");
  }
  if (!deemphasized.has("landedCost") && CRITERION_TERMS.landedCost.test(text)) {
    if (!favored.has("landedCost")) boost("landedCost", 0.45);
    softPreferences.push("Prioritize lower landed cost");
  }
  if (!deemphasized.has("quality") && CRITERION_TERMS.quality.test(text)) {
    if (!favored.has("quality")) boost("quality", 0.45);
    softPreferences.push("Prioritize higher supplier quality");
  }
  if (!deemphasized.has("paymentCash") && CRITERION_TERMS.paymentCash.test(text)) {
    if (!favored.has("paymentCash")) boost("paymentCash", 0.35);
    softPreferences.push("Favor cash-friendly payment terms");
  }
  if (!deemphasized.has("fulfilment") && CRITERION_TERMS.fulfilment.test(text)) {
    if (!favored.has("fulfilment")) boost("fulfilment", 0.25);
    softPreferences.push("Prioritize full order coverage");
  }

  for (const c of deemphasized) {
    const label =
      c === "landedCost"
        ? "unit cost"
        : c === "leadTime"
          ? "lead time"
          : c === "quality"
            ? "quality"
            : c === "paymentCash"
              ? "payment terms"
              : "fulfilment";
    softPreferences.push(`De-emphasize ${label} relative to higher-priority criteria`);
  }

  // Ensure every explicitly favored criterion strictly outranks every explicitly deemphasized criterion.
  for (const hi of favored) {
    for (const lo of deemphasized) {
      if (weights[hi] <= weights[lo]) {
        weights[hi] = weights[lo] + 0.25;
      }
    }
  }

  const warnings = detectUnsupportedWarnings(text, constraints);

  return {
    weights: renormalize(weights),
    constraints,
    softPreferences: [...new Set(softPreferences)],
    warnings,
  };
}

const GuidanceExtractionSchema = z.object({
  prioritize: z.array(z.enum(["landedCost", "leadTime", "quality", "paymentCash", "fulfilment"])).default([]),
  deemphasize: z.array(z.enum(["landedCost", "leadTime", "quality", "paymentCash", "fulfilment"])).default([]),
  maxLeadTimeDays: z.number().int().positive().nullable().default(null),
  maxUpfrontPct: z.number().min(0).max(100).nullable().default(null),
  forbidFullUpfront: z.boolean().default(false),
  unsupportedNote: z.string().nullable().default(null),
});

/**
 * Optional structured LLM enrichment for complex phrasing when running a live model.
 * Deterministic `parseGuidance()` is always executed first and acts as the safety floor:
 * - Never relaxes a deterministic hard constraint.
 * - Never lets the LLM pick arbitrary numeric weights directly.
 * - Falls back cleanly to deterministic `parseGuidance()` in fake mode or on error.
 */
export async function interpretGuidance(note: string, opts: { model?: string } = {}): Promise<ParsedGuidance> {
  const base = parseGuidance(note);
  const model = opts.model ?? env.MODEL_BRAND;
  if (!note.trim() || model === "fake") return base;

  try {
    const extracted = await generateStructured({
      model,
      schema: GuidanceExtractionSchema,
      system:
        "Extract structured sourcing priorities and hard commercial constraints from a buyer's guidance note. " +
        "Do not invent constraints that are not explicitly stated. Criteria: landedCost, leadTime, quality, paymentCash, fulfilment.",
      prompt: `Buyer guidance note:\n${note}`,
    });

    const weights: ScoreWeights = { ...base.weights };
    for (const c of extracted.prioritize) weights[c] += 0.25;
    for (const c of extracted.deemphasize) {
      if (!extracted.prioritize.includes(c)) weights[c] = Math.max(0.05, weights[c] - 0.1);
    }

    const constraints: GuidanceConstraints = { ...base.constraints };
    // Tightening only: never relax an already-detected deterministic hard constraint.
    if (extracted.maxLeadTimeDays != null) {
      constraints.maxLeadTimeDays =
        constraints.maxLeadTimeDays != null
          ? Math.min(constraints.maxLeadTimeDays, extracted.maxLeadTimeDays)
          : extracted.maxLeadTimeDays;
    }
    if (extracted.maxUpfrontPct != null) {
      constraints.maxUpfrontPct =
        constraints.maxUpfrontPct != null
          ? Math.min(constraints.maxUpfrontPct, extracted.maxUpfrontPct)
          : extracted.maxUpfrontPct;
    }
    if (extracted.forbidFullUpfront) constraints.forbidFullUpfront = true;

    const warnings = [...base.warnings];
    if (extracted.unsupportedNote?.trim()) warnings.push(extracted.unsupportedNote.trim());

    return {
      weights: renormalize(weights),
      constraints,
      softPreferences: base.softPreferences,
      warnings: [...new Set(warnings)],
    };
  } catch {
    return base;
  }
}
