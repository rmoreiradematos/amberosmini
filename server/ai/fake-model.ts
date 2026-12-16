import type { LanguageModelV4 } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";

/** What the fake model sees of a call: enough to script a reply. */
export type FakeCall = { system: string; prompt: string; wantsJson: boolean };
export type FakeResponder = (call: FakeCall) => string;

const defaultResponder: FakeResponder = ({ wantsJson }) => (wantsJson ? JSON.stringify({ reply: "pong" }) : "pong");
let responder: FakeResponder = defaultResponder;

/** Tests script the fake model per scenario; reset restores the default. */
export function setFakeResponder(next: FakeResponder | null) {
  responder = next ?? defaultResponder;
}

/**
 * A deterministic model: no network, no cost, same answer every time.
 * Used by tests and by "fake" mode so the app runs without an API key.
 */
export function fakeModel(): LanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: async (options) => {
      const system = options.prompt
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n");
      const prompt = options.prompt
        .filter((m) => m.role !== "system")
        .flatMap((m) => (Array.isArray(m.content) ? (m.content as ReadonlyArray<{ type: string; text?: string }>) : []))
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("\n");
      const text = responder({ system, prompt, wantsJson: options.responseFormat?.type === "json" });
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 0, text: 0, reasoning: 0 },
        },
        warnings: [],
      };
    },
  });
}
