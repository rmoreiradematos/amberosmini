/**
 * Prompt eval harness: golden cases + deterministic graders + table output.
 * `bun run eval` hits configured models (network); `bun test` covers graders/runner on fake.
 */
export {
  gradeParserMappings,
  gradeCosPlan,
  gradeCmdkIndex,
  gradeSupplierOffer,
  gradeBrandCounter,
  gradeExplanationNumbers,
  extractNumbers,
} from "./graders";
export { estimateCostUsd, readUsage, type TokenUsage } from "./cost";
export { formatEvalTable, writeEvalResults, aggregateRows, runPromptEvals, resolveEvalModels } from "./runner";
export { runAllCases } from "./cases";
export type { GradeResult, EvalCaseResult, EvalRow, EvalReport, EvalModels, RunEvalOpts } from "./types";
