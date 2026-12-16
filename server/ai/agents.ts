import { Agent } from "@mastra/core/agent";
import { env } from "../env";
import { resolveModel } from "./models";

/**
 * Agents are built per call from configuration, so a test or an env change
 * swaps the model without touching the code that uses the agent.
 * Mastra runs the inner loop (prompt, tools, structured output); durability,
 * retries and ordering belong to Inngest, which wraps every call in a step.
 */
export function pingAgent() {
  return new Agent({
    id: "ping",
    name: "Ping",
    instructions: 'You check that the agent pipeline works. Reply with JSON: {"reply": "pong"}.',
    model: resolveModel(env.MODEL_SUPPLIER),
  });
}
