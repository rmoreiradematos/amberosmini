/** Shared shapes for prompt evals (graders + runner). */

export type GradeResult = { pass: boolean; reason?: string };

export type EvalCaseResult = {
  prompt: string;
  caseId: string;
  model: string;
  pass: boolean;
  reason?: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Set when the only practical grader is an LLM judge (none in the golden set today). */
  llmJudge?: boolean;
};

export type EvalRow = {
  prompt: string;
  model: string;
  passRate: number;
  passed: number;
  total: number;
  latencyMs: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
};

export type EvalReport = {
  generatedAt: string;
  rows: EvalRow[];
  cases: EvalCaseResult[];
};

export type EvalModels = {
  parser: string;
  assistant: string;
  brand: string;
  supplier: string;
};

export type RunEvalOpts = {
  outDir?: string;
  models: EvalModels;
};
