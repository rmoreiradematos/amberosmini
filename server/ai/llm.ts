import { Agent } from "@mastra/core/agent";
import type { z } from "zod";
import { env } from "../env";
import { log } from "../platform/log";
import { resolveModel } from "./models";

export type LlmUsage = { inputTokens: number; outputTokens: number };

function agent(instructions: string, model: string) {
  return new Agent({ id: "structured-helper", name: "StructuredHelper", instructions, model: resolveModel(model) });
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

async function timed<T>(model: string, fn: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    const value = await fn();
    log("info", "model call", { model, ok: true, durationMs: Math.round(performance.now() - started) });
    return value;
  } catch (err) {
    log("error", "model call", { model, ok: false, durationMs: Math.round(performance.now() - started) });
    throw err;
  }
}

/** Generate a Zod-validated structured object using a role model (defaults to MODEL_PARSER). */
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
  const model = opts.model ?? env.MODEL_PARSER;
  return timed(model, async () => {
    const res = await agent(opts.system, model).generate(opts.prompt, { structuredOutput: { schema: opts.schema } });
    return { object: res.object as T, usage: usageOf(res) };
  });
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
  const model = opts.model ?? env.MODEL_BRAND;
  return timed(model, async () => {
    const res = await agent(opts.system, model).generate(opts.prompt);
    return { text: res.text, usage: usageOf(res) };
  });
}
