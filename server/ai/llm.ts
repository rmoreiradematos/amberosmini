import { Agent } from "@mastra/core/agent";
import type { z } from "zod";
import { env } from "../env";
import { resolveModel } from "./models";

/**
 * The assistant's model seam: ⌘K and the Chief of Staff ask for "structured
 * output" or "text" and never import a provider. With MODEL_ASSISTANT=fake
 * they run on rules alone, which is also the fallback whenever a call fails.
 */
export const llmAvailable = () => env.MODEL_ASSISTANT !== "fake";
export const llmLabel = () => env.MODEL_ASSISTANT;

export type LlmUsage = { inputTokens: number; outputTokens: number };

function agent(instructions: string, model = env.MODEL_ASSISTANT) {
  return new Agent({ id: "assistant", name: "Assistant", instructions, model: resolveModel(model) });
}

function usageOf(res: { usage?: unknown }): LlmUsage {
  const u = res.usage as Record<string, unknown> | undefined;
  if (!u) return { inputTokens: 0, outputTokens: 0 };
  const input =
    (typeof u.inputTokens === "number" ? u.inputTokens : undefined) ??
    (typeof u.promptTokens === "number" ? u.promptTokens : undefined) ??
    (u.inputTokens && typeof u.inputTokens === "object" ? Number((u.inputTokens as { total?: number }).total ?? 0) : 0);
  const output =
    (typeof u.outputTokens === "number" ? u.outputTokens : undefined) ??
    (typeof u.completionTokens === "number" ? u.completionTokens : undefined) ??
    (u.outputTokens && typeof u.outputTokens === "object" ? Number((u.outputTokens as { total?: number }).total ?? 0) : 0);
  return { inputTokens: input || 0, outputTokens: output || 0 };
}

/** `model` is a model spec for another role (e.g. env.MODEL_PARSER); it defaults to MODEL_ASSISTANT. */
export async function generateStructured<T>(opts: { system: string; prompt: string; schema: z.ZodType<T>; model?: string }): Promise<T> {
  const { object } = await generateStructuredWithUsage(opts);
  return object;
}

/** Same as generateStructured, plus token usage for prompt evals. */
export async function generateStructuredWithUsage<T>(opts: {
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
  model?: string;
}): Promise<{ object: T; usage: LlmUsage }> {
  const res = await agent(opts.system, opts.model).generate(opts.prompt, { structuredOutput: { schema: opts.schema } });
  return { object: res.object as T, usage: usageOf(res) };
}

export async function generateText(opts: { system: string; prompt: string; model?: string }): Promise<string> {
  const { text } = await generateTextWithUsage(opts);
  return text;
}

export async function generateTextWithUsage(opts: {
  system: string;
  prompt: string;
  model?: string;
}): Promise<{ text: string; usage: LlmUsage }> {
  const res = await agent(opts.system, opts.model).generate(opts.prompt);
  return { text: res.text, usage: usageOf(res) };
}
