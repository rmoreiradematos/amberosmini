import { env } from "../env";
import {
  explainRecommendationWithMeta,
  floorUnitPrice,
  getPersona,
  recommend,
  runBrandTurnWithMeta,
  runSupplierTurnWithMeta,
  type BaselineLine,
  type Offer,
  type SupplierId,
} from "../modules/negotiation";
import { parseQuotationWithMeta, type Cell, type ColumnField, type Sheet } from "../modules/quotes";
import { estimateCostUsd, type TokenUsage } from "./cost";
import {
  gradeBrandCounter,
  gradeExplanationNumbers,
  gradeParserMappings,
  gradeSupplierOffer,
} from "./graders";
import type { EvalCaseResult, EvalModels } from "./types";

const sheet = (name: string, rows: Cell[][]): Sheet => ({ name, rows });

async function timedUsage<T>(
  model: string,
  run: () => Promise<{ value: T; usage: TokenUsage }>,
): Promise<{ value: T; latencyMs: number; usage: TokenUsage; costUsd: number }> {
  const t0 = performance.now();
  const { value, usage } = await run();
  const latencyMs = performance.now() - t0;
  return { value, latencyMs, usage, costUsd: estimateCostUsd(model, usage) };
}

function caseResult(
  prompt: string,
  caseId: string,
  model: string,
  pass: boolean,
  meta: { latencyMs: number; usage: TokenUsage; costUsd: number; reason?: string },
): EvalCaseResult {
  return {
    prompt,
    caseId,
    model,
    pass,
    reason: meta.reason,
    latencyMs: meta.latencyMs,
    inputTokens: meta.usage.inputTokens,
    outputTokens: meta.usage.outputTokens,
    costUsd: meta.costUsd,
  };
}

function failCase(prompt: string, caseId: string, model: string, e: unknown): EvalCaseResult {
  return caseResult(prompt, caseId, model, false, {
    latencyMs: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
    costUsd: 0,
    reason: e instanceof Error ? e.message : String(e),
  });
}

// ── Parser header fallback ───────────────────────────────────────────────────

/** SKU stays dictionary-known so a header row is found; other labels force the model fallback. */
const PARSER_CASES: Array<{ id: string; expected: Record<string, ColumnField>; rows: Cell[][] }> = [
  {
    id: "pt-abbr",
    expected: { Qtde: "quantity", "Vlr. Unitário": "unitPrice" },
    rows: [
      ["SKU", "Qtde", "Vlr. Unitário"],
      ["AB001-RED-M", 1000, 12.5],
      ["AB002-RED-M", 500, 9],
    ],
  },
  {
    id: "es-abbr",
    expected: { "Qtd.": "quantity", "Preço/un": "unitPrice" },
    rows: [
      ["SKU", "Qtd.", "Preço/un"],
      ["XY100-NVY-L", 2000, 8.25],
    ],
  },
  {
    id: "zh-abbr",
    expected: { 件数: "quantity", 単価: "unitPrice" },
    rows: [
      ["SKU", "件数", "単価"],
      ["ZH001-BLK-M", 800, 11],
    ],
  },
];

async function runParserCases(model: string): Promise<EvalCaseResult[]> {
  const out: EvalCaseResult[] = [];
  for (const c of PARSER_CASES) {
    try {
      const { value, latencyMs, usage, costUsd } = await timedUsage(model, async () => {
        const r = await parseQuotationWithMeta([sheet("Eval", c.rows)], { model });
        return { value: r.quote, usage: r.usage };
      });
      const mapped = value.issues
        .filter((i): i is typeof i & { field: ColumnField } => i.kind === "model-mapped-column" && !!i.field)
        .map((i) => {
          const header = Object.keys(c.expected).find((h) => i.message.includes(`"${h}"`)) ?? "";
          return { header, field: i.field };
        })
        .filter((m) => m.header);
      const grade = gradeParserMappings({ expected: c.expected, mapped });
      out.push(caseResult("parser-header-fallback", c.id, model, grade.pass, { latencyMs, usage, costUsd, reason: grade.reason }));
    } catch (e) {
      out.push(failCase("parser-header-fallback", c.id, model, e));
    }
  }
  return out;
}

// ── Supplier + brand + explanation ───────────────────────────────────────────

const BASELINE: BaselineLine[] = [
  { sku: "PHS001-OBS-XL", quantity: 5000, unitPrice: 7 },
  { sku: "OPP017-LGR-28-28", quantity: 1000, unitPrice: 45 },
];

async function runSupplierCases(model: string): Promise<EvalCaseResult[]> {
  const out: EvalCaseResult[] = [];
  for (const id of ["sup_1", "sup_2", "sup_3"] as SupplierId[]) {
    try {
      const persona = getPersona(id);
      const { value, latencyMs, usage, costUsd } = await timedUsage(model, async () => {
        const r = await runSupplierTurnWithMeta({
          supplierId: id,
          baseline: BASELINE,
          prompt: "Submit your opening offer for these lines.",
        });
        return { value: r, usage: r.usage };
      });
      const floorBySku = Object.fromEntries(BASELINE.map((l) => [l.sku, floorUnitPrice(persona, l.unitPrice)]));
      const grade = gradeSupplierOffer({
        calledSubmitOffer: value.calledTool,
        offer: value.offer,
        baseline: BASELINE,
        floorBySku,
      });
      out.push(caseResult("supplier-agent", id, model, grade.pass, { latencyMs, usage, costUsd, reason: grade.reason }));
    } catch (e) {
      out.push(failCase("supplier-agent", id, model, e));
    }
  }
  return out;
}

async function runBrandCases(model: string): Promise<EvalCaseResult[]> {
  const persona = getPersona("sup_1");
  const supplierOffer: Offer = {
    supplierId: "sup_1",
    leadTimeDays: persona.leadTimeDays,
    paymentTerms: persona.paymentTerms,
    instalments: persona.instalments,
    lines: BASELINE.map((l) => ({
      sku: l.sku,
      quantity: l.quantity,
      unitPrice: Number((l.unitPrice * persona.openPriceMultiplier).toFixed(4)),
    })),
    message: "opening",
  };
  try {
    const t0 = performance.now();
    const lead = await runBrandTurnWithMeta({
      baseline: BASELINE,
      guidanceNote: "favour lead time over price",
      supplierOffer,
      prompt: "Counter the supplier that best fits the guidance. Honour the guidance note.",
    });
    const price = await runBrandTurnWithMeta({
      baseline: BASELINE,
      guidanceNote: "favour lowest unit price over lead time",
      supplierOffer,
      prompt: "Counter the supplier that best fits the guidance. Honour the guidance note.",
    });
    const latencyMs = performance.now() - t0;
    const usage = {
      inputTokens: lead.usage.inputTokens + price.usage.inputTokens,
      outputTokens: lead.usage.outputTokens + price.usage.outputTokens,
    };
    const grade = gradeBrandCounter({
      calledCounterOffer: lead.calledTool && price.calledTool,
      leadTimeGuidanceAskDays: lead.offer.leadTimeDays,
      priceGuidanceAskDays: price.offer.leadTimeDays,
      supplierLeadTimeDays: supplierOffer.leadTimeDays,
    });
    return [
      caseResult("brand-agent", "favour-lead-time", model, grade.pass, {
        latencyMs,
        usage,
        costUsd: estimateCostUsd(model, usage),
        reason: grade.reason,
      }),
    ];
  } catch (e) {
    return [failCase("brand-agent", "favour-lead-time", model, e)];
  }
}

async function runExplanationCases(model: string): Promise<EvalCaseResult[]> {
  const offers: Offer[] = (["sup_1", "sup_2", "sup_3"] as SupplierId[]).map((id) => {
    const p = getPersona(id);
    return {
      supplierId: id,
      leadTimeDays: p.leadTimeDays,
      paymentTerms: p.paymentTerms,
      instalments: p.instalments,
      lines: BASELINE.map((l) => ({
        sku: l.sku,
        quantity: l.quantity,
        unitPrice: Number((l.unitPrice * p.openPriceMultiplier).toFixed(4)),
      })),
    };
  });
  const recommendation = recommend({
    guidanceNote: "prioritise lead time over price",
    candidates: offers.map((offer) => ({
      offer,
      quality: getPersona(offer.supplierId as SupplierId).quality,
      fulfilmentPct: 100,
    })),
  });
  try {
    const { value, latencyMs, usage, costUsd } = await timedUsage(model, async () => {
      const r = await explainRecommendationWithMeta({
        guidanceNote: "prioritise lead time over price",
        recommendation,
      });
      return { value: r, usage: r.usage };
    });
    const grade = gradeExplanationNumbers({ text: value.text, input: value.input });
    return [caseResult("explanation", "cite-numbers", model, grade.pass, { latencyMs, usage, costUsd, reason: grade.reason })];
  } catch (e) {
    return [failCase("explanation", "cite-numbers", model, e)];
  }
}

/** Run every golden case against the given role models. */
export async function runAllCases(models: EvalModels): Promise<EvalCaseResult[]> {
  const prev = {
    MODEL_BRAND: env.MODEL_BRAND,
    MODEL_SUPPLIER: env.MODEL_SUPPLIER,
    MODEL_PARSER: env.MODEL_PARSER,
  };
  Object.assign(env, {
    MODEL_BRAND: models.brand,
    MODEL_SUPPLIER: models.supplier,
    MODEL_PARSER: models.parser,
  });
  try {
    const batches = await Promise.all([
      runParserCases(models.parser),
      runSupplierCases(models.supplier),
      runBrandCases(models.brand),
      runExplanationCases(models.brand),
    ]);
    return batches.flat();
  } finally {
    Object.assign(env, prev);
  }
}
