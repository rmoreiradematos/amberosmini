import type { LanguageModelV4, LanguageModelV4Content } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";

/** What the fake model sees of a call: enough to script a reply. */
export type FakeCall = {
  system: string;
  prompt: string;
  wantsJson: boolean;
  tools: string[];
};

/** A scripted tool call the fake model emits so Mastra runs the real tool. */
export type FakeToolCall = { toolName: string; args: unknown; toolCallId?: string };

/** Text, or tool calls (and optional closing text). Existing scripts that return a string keep working. */
export type FakeReply = string | { text?: string; toolCalls?: FakeToolCall[] };

export type FakeResponder = (call: FakeCall) => FakeReply;

const defaultResponder: FakeResponder = ({ wantsJson }) => (wantsJson ? JSON.stringify({ reply: "pong" }) : "pong");
let responder: FakeResponder = defaultResponder;

/** Tests script the fake model per scenario; reset restores the default. */
export function setFakeResponder(next: FakeResponder | null) {
  responder = next ?? defaultResponder;
}

const emptyUsage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};

/**
 * A deterministic model: no network, no cost, same answer every time.
 * Used by tests and by "fake" mode so the app runs without an API key.
 * Can emit tool calls so agent+tool loops run offline.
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
      const tools = (options.tools ?? []).map((t) => ("name" in t ? t.name : "")).filter(Boolean);
      const reply = responder({ system, prompt, wantsJson: options.responseFormat?.type === "json", tools });

      if (typeof reply !== "string" && reply.toolCalls?.length) {
        const content: LanguageModelV4Content[] = reply.toolCalls.map((tc, i) => ({
          type: "tool-call",
          toolCallId: tc.toolCallId ?? `fake_tc_${i}`,
          toolName: tc.toolName,
          input: JSON.stringify(tc.args),
        }));
        if (reply.text) content.push({ type: "text", text: reply.text });
        return {
          content,
          finishReason: { unified: "tool-calls", raw: "tool-calls" },
          usage: emptyUsage,
          warnings: [],
        };
      }

      const text = typeof reply === "string" ? reply : (reply.text ?? "");
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: emptyUsage,
        warnings: [],
      };
    },
  });
}
