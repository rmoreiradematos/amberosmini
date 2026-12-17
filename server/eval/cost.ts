/**
 * Rough USD token prices for the eval table. Fake models cost 0.
 * Rates are approximate list prices; update when providers change.
 */
const PER_MILLION: Record<string, { input: number; output: number }> = {
  "anthropic/claude-sonnet-5-5": { input: 3, output: 15 },
  "anthropic/claude-haiku-5-5": { input: 1, output: 5 },
  "google/gemini-3-flash": { input: 0.15, output: 0.6 },
  "google/gemini-2.5-flash": { input: 0.15, output: 0.6 },
  fake: { input: 0, output: 0 },
};

export type TokenUsage = { inputTokens: number; outputTokens: number };

export function estimateCostUsd(model: string, usage: TokenUsage): number {
  const rates = PER_MILLION[model] ?? { input: 3, output: 15 };
  return (usage.inputTokens / 1_000_000) * rates.input + (usage.outputTokens / 1_000_000) * rates.output;
}

export function readUsage(raw: unknown): TokenUsage {
  if (!raw || typeof raw !== "object") return { inputTokens: 0, outputTokens: 0 };
  const u = raw as Record<string, unknown>;
  const input =
    num(u.inputTokens) ??
    num(u.promptTokens) ??
    (u.inputTokens && typeof u.inputTokens === "object" ? num((u.inputTokens as { total?: unknown }).total) : undefined) ??
    0;
  const output =
    num(u.outputTokens) ??
    num(u.completionTokens) ??
    (u.outputTokens && typeof u.outputTokens === "object" ? num((u.outputTokens as { total?: unknown }).total) : undefined) ??
    0;
  return { inputTokens: input, outputTokens: output };
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
