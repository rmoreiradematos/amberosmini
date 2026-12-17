import { Agent } from "@mastra/core/agent";
import type { z } from "zod";
import { env } from "../env";
import { chargePaidModel } from "./budget";
import { resolveModel } from "./models";

/**
 * The assistant's model seam: ⌘K and the Chief of Staff ask for "structured
 * output" or "text" and never import a provider. With MODEL_ASSISTANT=fake
 * they run on rules alone, which is also the fallback whenever a call fails.
 */
export const llmAvailable = () => env.MODEL_ASSISTANT !== "fake";
export const llmLabel = () => env.MODEL_ASSISTANT;

function agent(instructions: string, model = env.MODEL_ASSISTANT) {
  return new Agent({ id: "assistant", name: "Assistant", instructions, model: resolveModel(model) });
}

/** `model` is a model spec for another role (e.g. env.MODEL_PARSER); it defaults to MODEL_ASSISTANT. */
export async function generateStructured<T>(opts: { system: string; prompt: string; schema: z.ZodType<T>; model?: string }): Promise<T> {
  const spec = opts.model ?? env.MODEL_ASSISTANT;
  chargePaidModel(spec);
  const res = await agent(opts.system, spec).generate(opts.prompt, { structuredOutput: { schema: opts.schema } });
  return res.object as T;
}

export async function generateText(opts: { system: string; prompt: string }): Promise<string> {
  chargePaidModel(env.MODEL_ASSISTANT);
  const res = await agent(opts.system).generate(opts.prompt);
  return res.text;
}
