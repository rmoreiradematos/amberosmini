import { runAllCases } from "./cases";
import { aggregateRows, formatEvalTable, writeEvalResults } from "./report";
import type { EvalModels, EvalReport, RunEvalOpts } from "./types";

export function resolveEvalModels(opts?: {
  evalModel?: string;
  envModels?: Partial<EvalModels> & {
    MODEL_PARSER?: string;
    MODEL_ASSISTANT?: string;
    MODEL_BRAND?: string;
    MODEL_SUPPLIER?: string;
  };
}): EvalModels {
  const override = opts?.evalModel?.trim();
  if (override) {
    return { parser: override, assistant: override, brand: override, supplier: override };
  }
  const e = opts?.envModels ?? {};
  return {
    parser: e.parser ?? e.MODEL_PARSER ?? "fake",
    assistant: e.assistant ?? e.MODEL_ASSISTANT ?? "fake",
    brand: e.brand ?? e.MODEL_BRAND ?? "fake",
    supplier: e.supplier ?? e.MODEL_SUPPLIER ?? "fake",
  };
}

/** Run the golden set, aggregate pass rate / latency / cost, optionally write eval-results/. */
export async function runPromptEvals(opts: RunEvalOpts): Promise<EvalReport> {
  const cases = await runAllCases(opts.models);
  const report: EvalReport = {
    generatedAt: new Date().toISOString(),
    cases,
    rows: aggregateRows(cases),
  };
  if (opts.outDir) writeEvalResults(report, opts.outDir);
  return report;
}

export { formatEvalTable, writeEvalResults, aggregateRows };
