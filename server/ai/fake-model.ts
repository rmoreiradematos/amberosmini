import type { LanguageModelV4, LanguageModelV4Content } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { applyConcession, PERSONAS, type SupplierId } from "../modules/negotiation/personas";
import type { Offer } from "../modules/negotiation/offer";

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

function supplierIdFromSystem(system: string): SupplierId {
  if (/Supplier 2/i.test(system)) return "sup_2";
  if (/Supplier 3/i.test(system)) return "sup_3";
  return "sup_1";
}

function capacityFromPrompt(prompt: string): number {
  const m = /CURRENT AVAILABLE CAPACITY:\s*(\d+(?:\.\d+)?)%/i.exec(prompt);
  return m ? Math.min(100, Math.max(0, Number(m[1]))) : 100;
}

function roundFromPrompt(prompt: string): number {
  const m = /NEGOTIATION ROUND:\s*(\d+)/i.exec(prompt);
  return m ? Number(m[1]) : 1;
}

function openingMessage(supplierId: SupplierId): string {
  if (supplierId === "sup_1") {
    return "We are offering our most competitive factory pricing right at baseline with balanced 33/33/33 milestone billing. Our standard 50-day production window keeps unit costs low.";
  }
  if (supplierId === "sup_2") {
    return "Our opening quote reflects 4.7-rated premium craftsmanship, full inline QC, 25-day delivery, and 40/60 staged terms to protect your working capital.";
  }
  return "We can deliver the full order in 15 days on an expedited production slot at mid-range pricing with 100% upfront payment to lock materials immediately.";
}

function revisedMessage(supplierId: SupplierId, capPct: number, leadTimeDays: number, paymentTerms: string): string {
  if (supplierId === "sup_1") {
    return `To stay competitive on volume, we improved pricing within our margin limits and tightened production to ${leadTimeDays} days on ${paymentTerms} terms.`;
  }
  if (supplierId === "sup_2") {
    if (capPct < 100) {
      return `Due to our ${capPct}% capacity ceiling, we can guarantee ${capPct}% of every SKU with priority QA, an improved ${leadTimeDays}-day delivery schedule, and a commercial price concession on ${paymentTerms} terms.`;
    }
    return `We can sharpen our unit prices within our quality margin and prioritize your line for ${leadTimeDays}-day delivery on ${paymentTerms} terms.`;
  }
  return `To win the remaining volume, we accelerated production to ${leadTimeDays} days, trimmed unit pricing, and moved to ${paymentTerms} payment terms while maintaining full capacity flexibility.`;
}

function brandCounterMessage(
  supplierId: string,
  targetLead: number,
  targetTerms: string,
  guidance: string,
  opts: { round?: number; capacityPct?: number; remainingDemandPct?: number } = {},
): string {
  if ((opts.round ?? 1) >= 2 && opts.remainingDemandPct != null && opts.remainingDemandPct > 0) {
    if (opts.capacityPct != null && opts.capacityPct < 100) {
      return `${supplierId === "sup_2" ? "Supplier 2" : supplierId}, given your updated ${opts.capacityPct}% capacity ceiling, we want to lock in ${opts.capacityPct}% of each SKU if you can sharpen unit pricing and confirm ${targetLead}-day delivery on ${targetTerms}.`;
    }
    return `${supplierId === "sup_1" ? "Supplier 1" : supplierId === "sup_3" ? "Supplier 3" : supplierId}, another supplier's capacity reduction has opened ${opts.remainingDemandPct}% remaining order volume (or a full 100% award). If you can meet ${targetLead}-day delivery on ${targetTerms} with sharper unit pricing, you can capture this volume.`;
  }
  if (supplierId === "sup_1") {
    return `Supplier 1, your unit pricing is strong, but 50 days is too slow for our schedule (${guidance || "balanced priorities"}). Can you compress lead time toward ${targetLead} days and trim pricing slightly while keeping ${targetTerms}?`;
  }
  if (supplierId === "sup_2") {
    return `Supplier 2, we value your 4.7 quality rating and 40/60 cash flow profile. If you can tighten unit pricing closer to our target and confirm ${targetLead}-day delivery on ${targetTerms}, you are in a strong position to anchor this order.`;
  }
  return `Supplier 3, your speed is compelling, but 100% upfront creates working-capital pressure. Can you offer ${targetTerms} payment terms, trim unit cost, and target ${targetLead} days to compete for a larger share?`;
}

/**
 * Unscripted fake replies: deterministic offline mode for tests, E2E and demo recordings
 * with MODEL_*=fake. Uses real persona concession math (`applyConcession`) in Round 2.
 */
export const defaultFakeResponder: FakeResponder = ({ system, prompt, wantsJson, tools }) => {
  if (tools.includes("submit_offer")) {
    const baseline =
      asBaseline(parseJsonAfter(/BASELINE LINES[^\n]*:\s*/i, prompt)) ??
      asBaseline(parseJsonAfter(/BASELINE:\s*/i, prompt));
    if (baseline) {
      const supplierId = supplierIdFromSystem(system);
      const persona = PERSONAS[supplierId];
      const round = roundFromPrompt(prompt);
      const capPct = capacityFromPrompt(prompt);
      const previousOffer = parseJsonAfter(/YOUR PREVIOUS OFFER:\s*/i, prompt) as Offer | null;
      const brandCounter = parseJsonAfter(/BRAND COUNTER-OFFER:\s*/i, prompt) as Offer | null;

      if (round >= 2 && previousOffer && brandCounter) {
        const conceded = applyConcession(persona, previousOffer, brandCounter, baseline);
        return {
          toolCalls: [
            {
              toolName: "submit_offer",
              args: {
                leadTimeDays: conceded.leadTimeDays,
                paymentTerms: conceded.paymentTerms,
                instalments: conceded.instalments,
                lines: conceded.lines,
                ...(capPct < 100 ? { fulfilmentPct: capPct } : {}),
                message: revisedMessage(supplierId, capPct, conceded.leadTimeDays, conceded.paymentTerms),
              },
            },
          ],
        };
      }

      return {
        toolCalls: [
          {
            toolName: "submit_offer",
            args: {
              leadTimeDays: persona.leadTimeDays,
              paymentTerms: persona.paymentTerms,
              instalments: persona.instalments,
              lines: baseline.map((l) => ({
                sku: l.sku,
                quantity: l.quantity,
                unitPrice: Number((l.unitPrice * persona.openPriceMultiplier).toFixed(4)),
              })),
              ...(capPct < 100 ? { fulfilmentPct: capPct } : {}),
              message: openingMessage(supplierId),
            },
          },
        ],
      };
    }
  }

  if (tools.includes("counter_offer")) {
    const baseline = asBaseline(parseJsonAfter(/BASELINE:\s*/i, prompt));
    const supplierOffer = parseJsonAfter(/SUPPLIER OFFER:\s*/i, prompt) as Offer | null;
    if (baseline && supplierOffer?.supplierId) {
      const favourLead = /favour lead time|prioriti[sz]e.*lead time|favor lead time|speed matters/i.test(system);
      const favourPrice = /lowest unit price|favour .*price|prioriti[sz]e.*(?:price|cost)|landed cost/i.test(system) && !/over\s+(?:price|cost)/i.test(system);
      const supplierLead = Number(supplierOffer.leadTimeDays ?? 25);

      const leadTimeDays = favourLead
        ? Math.max(7, Math.round(supplierLead * 0.6))
        : favourPrice
          ? Math.max(7, supplierLead - 1)
          : Math.max(7, Math.round(supplierLead * 0.8));

      // Counter toward staged payment terms when supplier demands 100% upfront.
      const isUpfront = /100%|upfront/i.test(supplierOffer.paymentTerms);
      const paymentTerms = isUpfront ? "50/50" : supplierOffer.paymentTerms;
      const instalments = isUpfront
        ? [
            { pct: 50, when: "order" as const },
            { pct: 50, when: "shipment" as const },
          ]
        : supplierOffer.instalments;

      const discountFactor = favourPrice ? 0.92 : 0.95;
      const lines = baseline.map((b) => {
        const offered = supplierOffer.lines.find((l) => l.sku === b.sku)?.unitPrice ?? b.unitPrice;
        return {
          sku: b.sku,
          quantity: b.quantity,
          unitPrice: Number((offered * discountFactor).toFixed(4)),
        };
      });

      const guidanceMatch = /Guidance from the sourcing manager[^:]*:\s*([^\n.]+)/i.exec(system);
      const round = roundFromPrompt(prompt);
      const priorities = parseJsonAfter(/BUYER PRIORITIES & CONSTRAINTS:\s*/i, prompt) as {
        remainingDemandPct?: number;
      } | null;
      const profiles = parseJsonAfter(/ALL SUPPLIER PROFILES[^\n]*:\s*/i, prompt) as Array<{
        supplierId: string;
        capacityPct?: number;
      }> | null;
      const targetCap = profiles?.find((p) => p.supplierId === supplierOffer.supplierId)?.capacityPct;
      return {
        toolCalls: [
          {
            toolName: "counter_offer",
            args: {
              supplierId: supplierOffer.supplierId,
              leadTimeDays,
              paymentTerms,
              instalments,
              lines,
              ...(targetCap != null && targetCap < 100 ? { fulfilmentPct: targetCap } : {}),
              message: brandCounterMessage(
                supplierOffer.supplierId,
                leadTimeDays,
                paymentTerms,
                guidanceMatch?.[1]?.trim() ?? "",
                {
                  round,
                  capacityPct: targetCap,
                  remainingDemandPct: priorities?.remainingDemandPct,
                },
              ),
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
      const samples = line.slice(m[0].length).toLowerCase();
      let field = "ignore";
      if (/c[oó]d|art\.?|料号|sku|ref|货号|part|style|ident/.test(header)) field = "sku";
      else if (/qtd|qtde|menge|件数|qty|cant|und|vol|batch|lot/.test(header)) field = "quantity";
      else if (/vlr|pre[cç]o|st[uü]ck|単価|price|unit|fob|imp|rate|tariff|cost/.test(header)) field = "unitPrice";
      else if (/desc|nome|产品|品名|label|title/.test(header)) field = "description";
      else if (/disc|rebate|off/.test(header)) field = "discountPct";
      else if (/tot|sum|ext|amt/.test(header)) field = "total";
      else if (/[a-z]{2,4}\d{2,4}-[a-z0-9]+/i.test(samples)) field = "sku";
      columns.push({ column, field });
    }
    return JSON.stringify({ columns });
  }

  if (wantsJson) return JSON.stringify({ reply: "pong" });
  if (/recommendation|cite the numbers/i.test(prompt) || /explaining a sourcing recommendation/i.test(system)) {
    // Grounded prose strictly citing figures from the score payload.
    const status = /Recommendation status:\s*(\S+)\./i.exec(prompt)?.[1];
    const kind = /Recommendation kind:\s*(\S+)\./i.exec(prompt)?.[1];
    const awards = /Awards:\s*([^\n.]+)\./i.exec(prompt)?.[1];
    const totalScore = /Package totalScore:\s*([0-9.]+)/i.exec(prompt)?.[1];
    const totalCost = /Total award cost:\s*([^\n(]+)/i.exec(prompt)?.[1]?.trim();
    const baselineCost = /Baseline net cost:\s*([^\n(]+)/i.exec(prompt)?.[1]?.trim();
    const expectedLead = /Expected lead time:\s*(\d+)\s*days/i.exec(prompt)?.[1];
    const awardedTerms = /Awarded terms:\s*([^\n]+)\./i.exec(prompt)?.[1];
    const violations = /Violations:\s*([^\n]+)/i.exec(prompt)?.[1];
    const tradeOffs = /Trade-offs:\s*([^\n]+)/i.exec(prompt)?.[1];

    if (status === "no_feasible_award") {
      return `No feasible award can be recommended. ${violations ?? "Hard constraints eliminate all candidate packages."} Purchase order conversion is blocked until constraints are revised.`;
    }
    if (awards && totalCost) {
      return [
        `Recommended ${kind === "split" ? "split" : "sole"} award: ${awards} (package score ${totalScore ?? ""}).`,
        `Total spend is ${totalCost}${baselineCost ? ` against the net baseline quotation of ${baselineCost}` : ""}${expectedLead ? `, with an expected full-order lead time of ${expectedLead} days` : ""}.`,
        awardedTerms ? `Agreed terms: ${awardedTerms}.` : "",
        tradeOffs ? `Key trade-offs: ${tradeOffs}` : "",
      ]
        .filter(Boolean)
        .join(" ");
    }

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
