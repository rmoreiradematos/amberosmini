import { z } from "zod";
import { pingAgent } from "../ai/agents";
import { traceInngest } from "../platform/log";
import { inngest } from "./client";

/**
 * A smoke test for the whole durable path: event → Inngest function →
 * step.run → Mastra agent → structured output. If this runs, the setup works.
 */
export const ping = inngest.createFunction(
  { id: "system-ping", triggers: [{ event: "system/ping" }] },
  async ({ event, step }) =>
    traceInngest("system-ping", event.name, async () => {
    const answer = await step.run("ask-agent", async () => {
      const res = await pingAgent().generate("ping", {
        structuredOutput: { schema: z.object({ reply: z.string() }) },
      });
      return res.object;
    });
    return { ok: answer.reply === "pong", answer };
    }),
);
