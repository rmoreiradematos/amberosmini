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

export type FakeResponder = (call: FakeCall) => FakeReply | Promise<FakeReply>;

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
 * Exported so harness tests can wrap it (count calls) without re-implementing scripts.
 */
export const defaultFakeResponder: FakeResponder = ({ system, prompt, wantsJson, tools }) => {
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
      const favourLead = /favour lead time|prioritise lead time|favor lead time|speed matters/i.test(system);
      const favourPrice = /lowest unit price|favour .*price|prioritise .*price|landed cost/i.test(system);
      const supplierLead = Number(supplierOffer.leadTimeDays ?? 14);
      const leadTimeDays = favourLead
        ? Math.max(7, Math.round(supplierLead * 0.4))
        : favourPrice
          ? Math.max(7, supplierLead - 1)
          : Math.max(7, supplierLead - 1);
      const priceMul = favourPrice ? 0.9 : favourLead ? 0.98 : 0.98;
      return {
        toolCalls: [
          {
            toolName: "counter_offer",
            args: {
              supplierId: supplierOffer.supplierId,
              leadTimeDays,
              paymentTerms: supplierOffer.paymentTerms ?? "30/70",
              instalments: supplierOffer.instalments ?? instalmentsFor(String(supplierOffer.paymentTerms ?? "30/70")),
              lines: baseline.map((l) => ({
                sku: l.sku,
                quantity: l.quantity,
                unitPrice: Number((l.unitPrice * priceMul).toFixed(4)),
              })),
              message: "Fake-model brand counter",
            },
          },
        ],
      };
    }
  }

  // Parser header fallback: map every UNPLACED column letter from sample-ish heuristics.
  if (wantsJson && /map the columns of a supplier quotation/i.test(system)) {
    const columns: Array<{ column: string; field: string }> = [];
    for (const line of prompt.split("\n")) {
      const m = /^([A-Z]+)\s+"([^"]*)":/i.exec(line.trim());
      if (!m) continue;
      const column = m[1]!.toUpperCase();
      const header = m[2]!.toLowerCase();
      let field = "ignore";
      if (/c[oó]d|art\.?|料号|sku|ref|货号/.test(header)) field = "sku";
      else if (/qtd|qtde|menge|件数|qty|cant|und/.test(header)) field = "quantity";
      else if (/vlr|pre[cç]o|st[uü]ck|単価|price|unit|fob|imp/.test(header)) field = "unitPrice";
      else if (/desc|nome|产品|品名/.test(header)) field = "description";
      columns.push({ column, field });
    }
    return JSON.stringify({ columns });
  }

  // CoS planner: keyword → tools (mirrors planRules enough for offline eval).
  if (wantsJson && /route a sourcing manager/i.test(system)) {
    const msg = /MESSAGE:\s*([\s\S]*)$/i.exec(prompt)?.[1] ?? prompt;
    const s = msg.toLowerCase();
    if (/\b(csv|export|download)\b/.test(s)) return JSON.stringify({ calls: [{ tool: "export_csv", query: null }] });
    if (/\b[a-z]{2,4}\d{2,4}\b/i.test(msg) || /\blook up\b|\bfind product|\bmatching\b/i.test(s)) {
      const sku = msg.match(/\b[a-z]{2,4}\d{2,4}\b/i)?.[0] ?? "OPP027";
      return JSON.stringify({ calls: [{ tool: "find_products", query: sku.toUpperCase() }] });
    }
    if (/catalog|how many (skus|products)|quantos (skus|produtos)/i.test(s)) {
      return JSON.stringify({ calls: [{ tool: "catalog_summary", query: null }] });
    }
    if (/winner|won|why.*win|quem.*ganh/i.test(s)) return JSON.stringify({ calls: [{ tool: "negotiation_winner", query: msg.trim() }] });
    if (/open negotiat|negocia[cç][oõ]es.*abert/i.test(s)) return JSON.stringify({ calls: [{ tool: "open_negotiations", query: null }] });
    if (/\bpos?\b|purchase order|issued this week|pedidos? de compra/i.test(s)) {
      return JSON.stringify({ calls: [{ tool: "pos_issued_this_week", query: null }] });
    }
    return JSON.stringify({ calls: [{ tool: "suppliers", query: null }] });
  }

  // ⌘K tie-break: pick a destination index from titles, or -1 when not a navigation ask.
  if (wantsJson && /Pick the single destination/i.test(system)) {
    const typed = /<typed>([\s\S]*?)<\/typed>/i.exec(prompt)?.[1] ?? "";
    // Non-destination asks (song, joke, …) → -1. Match the original typed query.
    if (/joke|weather|cartoon|sing a song|not a place|password/i.test(typed.trim())) {
      return JSON.stringify({ index: -1 });
    }
    const lines = [...prompt.matchAll(/^(\d+): (.+) \(/gm)];
    const want = /paperwork|issued|purchase|po\b/i.test(typed)
      ? /purchase orders/i
      : /styles|catalog|product/i.test(typed)
        ? /products/i
        : /supplier|vendor/i.test(typed)
          ? /suppliers/i
          : /negotiat/i.test(typed)
            ? /negotiations/i
            : null;
    if (want) {
      for (const m of lines) {
        if (want.test(m[2]!)) return JSON.stringify({ index: Number(m[1]) });
      }
    }
    return JSON.stringify({ index: -1 });
  }

  if (wantsJson) return JSON.stringify({ reply: "pong" });
  if (/recommendation|cite the numbers/i.test(prompt) || /explaining a sourcing recommendation/i.test(system)) {
    // Cite concrete figures from the score payload when present (prompt evals).
    const lead = /leadTimeDays=(\d+)/i.exec(prompt)?.[1];
    const landed = /landedCostPerUnit=([0-9.]+)/i.exec(prompt)?.[1];
    const quality = /quality=([0-9.]+)/i.exec(prompt)?.[1];
    const share = /(\d+)%/.exec(prompt)?.[1];
    const total = /total=([0-9.]+)/i.exec(prompt)?.[1];
    if (lead || landed) {
      return [
        `Recommend the scored award${share ? ` at ${share}%` : ""}.`,
        landed ? `Landed cost ${landed} per unit.` : "",
        lead ? `Lead time ${lead} days.` : "",
        quality ? `Quality ${quality}.` : "",
        total ? `Total score ${total}.` : "",
      ]
        .filter(Boolean)
        .join(" ");
    }
    return "Recommendation accepted on the scored numbers: landed cost, lead time, quality, payment cash and fulfilment as provided.";
  }
  return "pong";
};

let responder: FakeResponder = defaultFakeResponder;

/** Tests script the fake model per scenario; reset restores the default. */
export function setFakeResponder(next: FakeResponder | null) {
  responder = next ?? defaultFakeResponder;
}

/** Fake token counts from text length so prompt-eval wiring can be tested offline. */
function fakeUsage(system: string, prompt: string, outputChars: number) {
  const input = Math.max(1, system.length + prompt.length);
  const output = Math.max(1, outputChars);
  return {
    inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: output, text: output, reasoning: 0 },
  };
}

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
      const reply = await responder({ system, prompt, wantsJson: options.responseFormat?.type === "json", tools });

      if (typeof reply !== "string" && reply.toolCalls?.length) {
        const content: LanguageModelV4Content[] = reply.toolCalls.map((tc, i) => ({
          type: "tool-call",
          toolCallId: tc.toolCallId ?? `fake_tc_${i}`,
          toolName: tc.toolName,
          input: JSON.stringify(tc.args),
        }));
        if (reply.text) content.push({ type: "text", text: reply.text });
        const outLen = content.reduce((n, c) => n + (c.type === "text" ? c.text.length : JSON.stringify(c).length), 0);
        return {
          content,
          finishReason: { unified: "tool-calls", raw: "tool-calls" },
          usage: fakeUsage(system, prompt, outLen),
          warnings: [],
        };
      }

      const text = typeof reply === "string" ? reply : (reply.text ?? "");
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: fakeUsage(system, prompt, text.length),
        warnings: [],
      };
    },
  });
}
