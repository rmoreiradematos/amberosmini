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

type BaselineLine = { sku: string; quantity: number; unitPrice: number };

function parseJsonAfter(label: RegExp, text: string): unknown | null {
  const m = label.exec(text);
  if (!m || m.index == null) return null;
  const from = m.index + m[0].length;
  const slice = text.slice(from).trimStart();
  if (!slice.startsWith("[") && !slice.startsWith("{")) return null;
  try {
    return JSON.parse(slice);
  } catch {
    // Prompt may continue after the JSON; trim to the matching bracket.
    const open = slice[0]!;
    const close = open === "[" ? "]" : "}";
    let depth = 0;
    for (let i = 0; i < slice.length; i++) {
      if (slice[i] === open) depth++;
      else if (slice[i] === close) {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(slice.slice(0, i + 1));
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }
}

function asBaseline(raw: unknown): BaselineLine[] | null {
  if (!Array.isArray(raw) || !raw.length) return null;
  const lines: BaselineLine[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") return null;
    const r = row as Record<string, unknown>;
    if (typeof r.sku !== "string" || typeof r.quantity !== "number" || typeof r.unitPrice !== "number") return null;
    lines.push({ sku: r.sku, quantity: r.quantity, unitPrice: r.unitPrice });
  }
  return lines;
}

function leadTimeFromSystem(system: string): number {
  const m = /lead time is (\d+) days/i.exec(system);
  return m ? Number(m[1]) : 30;
}

function paymentFromSystem(system: string): string {
  const m = /payment terms are ([^.]+)\./i.exec(system);
  return m?.[1]?.trim() || "30/70";
}

function instalmentsFor(terms: string): Array<{ pct: number; when: string }> {
  if (/100%|upfront/i.test(terms)) return [{ pct: 100, when: "order" }];
  if (/40\/60/.test(terms)) return [
    { pct: 40, when: "order" },
    { pct: 60, when: "shipment" },
  ];
  if (/33/.test(terms)) {
    return [
      { pct: 33.34, when: "order" },
      { pct: 33.33, when: "production" },
      { pct: 33.33, when: "shipment" },
    ];
  }
  return [
    { pct: 30, when: "order" },
    { pct: 70, when: "shipment" },
  ];
}

/**
 * Unscripted fake replies: enough for demos and e2e with MODEL_*=fake.
 * Scripted responders from tests still win via setFakeResponder.
 */
const defaultResponder: FakeResponder = ({ system, prompt, wantsJson, tools }) => {
  if (tools.includes("submit_offer")) {
    const baseline =
      asBaseline(parseJsonAfter(/BASELINE LINES[^\n]*:\s*/i, prompt)) ??
      asBaseline(parseJsonAfter(/BASELINE:\s*/i, prompt));
    if (baseline) {
      const paymentTerms = paymentFromSystem(system);
      const priceMul = /Supplier 2/i.test(system) ? 1.25 : /Supplier 3/i.test(system) ? 1.1 : 1;
      return {
        toolCalls: [
          {
            toolName: "submit_offer",
            args: {
              leadTimeDays: leadTimeFromSystem(system),
              paymentTerms,
              instalments: instalmentsFor(paymentTerms),
              lines: baseline.map((l) => ({
                sku: l.sku,
                quantity: l.quantity,
                unitPrice: Number((l.unitPrice * priceMul).toFixed(4)),
              })),
              message: "Fake-model opening offer",
            },
          },
        ],
      };
    }
  }

  if (tools.includes("counter_offer")) {
    const baseline = asBaseline(parseJsonAfter(/BASELINE:\s*/i, prompt));
    const supplierOffer = parseJsonAfter(/SUPPLIER OFFER:\s*/i, prompt) as
      | { supplierId?: string; leadTimeDays?: number; paymentTerms?: string; instalments?: unknown; lines?: BaselineLine[] }
      | null;
    if (baseline && supplierOffer?.supplierId) {
      return {
        toolCalls: [
          {
            toolName: "counter_offer",
            args: {
              supplierId: supplierOffer.supplierId,
              leadTimeDays: Math.max(7, Number(supplierOffer.leadTimeDays ?? 14) - 1),
              paymentTerms: supplierOffer.paymentTerms ?? "30/70",
              instalments: supplierOffer.instalments ?? instalmentsFor(String(supplierOffer.paymentTerms ?? "30/70")),
              lines: baseline.map((l) => ({
                sku: l.sku,
                quantity: l.quantity,
                unitPrice: Number((l.unitPrice * 0.98).toFixed(4)),
              })),
              message: "Fake-model brand counter",
            },
          },
        ],
      };
    }
  }

  if (wantsJson) return JSON.stringify({ reply: "pong" });
  if (/recommendation|cite the numbers/i.test(prompt) || /explaining a sourcing recommendation/i.test(system)) {
    return "Recommendation accepted on the scored numbers: landed cost, lead time, quality, payment cash and fulfilment as provided.";
  }
  return "pong";
};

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
