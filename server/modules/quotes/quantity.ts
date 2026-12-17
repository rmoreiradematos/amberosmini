/**
 * Purchase quantity when a quotation has price tiers and no single order size.
 * The code classifies the pattern and is the only thing that writes a quantity.
 * A free-text reply is read into a proposal and saved only after a second confirm.
 */

export type QtyTier = { minQty: number; unitPrice: number; discountPct?: number };

export type QtyLine = {
  sku: string;
  description?: string;
  tiers: QtyTier[];
};

export type QuantityAsk =
  | { kind: "none"; prompt: "" }
  | {
      kind: "order-tier";
      prompt: string;
      options: { minQty: number; unitPrice: number }[];
      exampleSku: string;
      exampleDescription?: string;
      sharedLineCount: number;
      exceptions: { sku: string; minQty: number; unitPrice: number }[];
    }
  | {
      kind: "per-line";
      prompt: string;
      sample: { sku: string; description?: string; lower: QtyTier; upper: QtyTier }[];
    };

export type QuantityProposal =
  | { kind: "order-tier"; minQty: number; reading: string }
  | { kind: "per-line"; bound: "lower" | "upper"; reading: string };

export type QuantityDecision = QuantityProposal & {
  source: "option" | "text";
  confirmedAt: string;
};

type AskLine = QtyLine & { included: boolean };

const money = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const units = (n: number) => n.toLocaleString("en-US");

function net(t: QtyTier) {
  return t.unitPrice * (1 - (t.discountPct ?? 0) / 100);
}

function sorted(tiers: QtyTier[]) {
  return [...tiers].sort((a, b) => a.minQty - b.minQty);
}

function breakpointKey(tiers: QtyTier[]) {
  return sorted(tiers)
    .map((t) => t.minQty)
    .join(",");
}

function tierAt(tiers: QtyTier[], minQty: number) {
  return tiers.find((t) => t.minQty === minQty);
}

/** One question for a shared ladder, one question for mixed ladders, or none when every line has a single quantity. */
export function classifyQuantity(lines: AskLine[]): QuantityAsk {
  const active = lines.filter((l) => l.included && l.tiers.length > 0);
  const multi = active.filter((l) => l.tiers.length > 1);
  if (!multi.length) return { kind: "none", prompt: "" };

  const keys = new Set(multi.map((l) => breakpointKey(l.tiers)));
  if (keys.size === 1) {
    const example = multi[0]!;
    const options = sorted(example.tiers).map((t) => ({ minQty: t.minQty, unitPrice: t.unitPrice }));
    const exceptions = active
      .filter((l) => l.tiers.length === 1)
      .map((l) => ({ sku: l.sku, minQty: l.tiers[0]!.minQty, unitPrice: l.tiers[0]!.unitPrice }));
    const optionText = options.map((o) => `${units(o.minQty)} units at ${money(o.unitPrice)}`).join(" or ");
    const name = example.description ? `${example.description} (${example.sku})` : example.sku;
    const rest = multi.length - 1;
    const shared =
      rest === 0
        ? `${name} is quoted at ${optionText}.`
        : `${name} is quoted at ${optionText}. The other ${rest} SKU${rest === 1 ? "" : "s"} repeat the same breakpoints.`;
    const stuck = exceptions.length
      ? ` ${exceptions.length} SKU${exceptions.length === 1 ? "" : "s"} only have one breakpoint and stay there (${exceptions
          .slice(0, 3)
          .map((e) => `${e.sku} at ${units(e.minQty)}`)
          .join(", ")}${exceptions.length > 3 ? ", …" : ""}).`
      : "";
    return {
      kind: "order-tier",
      prompt: `${shared}${stuck} Which volume should we negotiate?`,
      options,
      exampleSku: example.sku,
      ...(example.description ? { exampleDescription: example.description } : {}),
      sharedLineCount: multi.length,
      exceptions,
    };
  }

  const sample = multi.slice(0, 3).map((l) => {
    const tiers = sorted(l.tiers);
    return {
      sku: l.sku,
      ...(l.description ? { description: l.description } : {}),
      lower: tiers[0]!,
      upper: tiers[tiers.length - 1]!,
    };
  });
  const first = sample[0]!;
  const firstName = first.description ? `${first.description} (${first.sku})` : first.sku;
  return {
    kind: "per-line",
    prompt:
      `These lines do not share one pair of breakpoints. ` +
      `Negotiate every SKU at its lower breakpoint, or every SKU at its upper breakpoint. ` +
      `${firstName}: ${units(first.lower.minQty)} at ${money(first.lower.unitPrice)}, or ${units(first.upper.minQty)} at ${money(first.upper.unitPrice)}.`,
    sample,
  };
}

function numbersIn(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/\d{1,3}(?:[.,]\d{3})+|\d+/g)) {
    const n = Number(m[0].replace(/[.,]/g, ""));
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

function readingFor(ask: QuantityAsk, proposal: { kind: "order-tier"; minQty: number } | { kind: "per-line"; bound: "lower" | "upper" }): string {
  if (ask.kind === "none") return "";
  if (proposal.kind === "order-tier" && ask.kind === "order-tier") {
    const opt = ask.options.find((o) => o.minQty === proposal.minQty);
    const price = opt ? ` At ${money(opt.unitPrice)} per unit on ${ask.exampleSku}.` : "";
    const stuck = ask.exceptions.length
      ? ` ${ask.exceptions.length} SKU${ask.exceptions.length === 1 ? "" : "s"} stay on their only breakpoint.`
      : "";
    return `Negotiate the whole order at ${units(proposal.minQty)} units.${price}${stuck}`;
  }
  if (proposal.kind === "per-line" && ask.kind === "per-line") {
    const word = proposal.bound === "lower" ? "lower" : "upper";
    const bits = ask.sample
      .map((s) => `${s.sku} at ${units(proposal.bound === "lower" ? s.lower.minQty : s.upper.minQty)}`)
      .join(", ");
    return `Negotiate each SKU at its ${word} breakpoint. For example ${bits}.`;
  }
  return "";
}

/** Map a free-text reply onto one structured proposal. The caller saves it only after confirm. */
export function interpretQuantity(ask: QuantityAsk, text: string, lines: QtyLine[] = []): { proposal: QuantityProposal } | { error: string } {
  const raw = text.trim();
  if (!raw) return { error: "Write a quantity, or pick one of the options." };
  if (ask.kind === "none") return { error: "This quotation already has one quantity per line." };
  const lowerText = raw.toLowerCase();

  if (ask.kind === "order-tier") {
    const mentioned = [...new Set(numbersIn(raw).filter((n) => ask.options.some((o) => o.minQty === n)))];
    if (mentioned.length > 1) return { error: "That reply names more than one volume. Pick one." };
    let minQty = mentioned[0];
    if (minQty === undefined && /barato|cheap|cheaper|lowest price|menor pre[cç]o/.test(lowerText)) {
      const cheaper = cheaperSharedTier(ask, lines);
      if ("error" in cheaper) return cheaper;
      minQty = cheaper.minQty;
    }
    if (minQty === undefined && /menor volume|smaller|fewer|lowest qty|menos unidade/.test(lowerText)) {
      minQty = Math.min(...ask.options.map((o) => o.minQty));
    }
    if (minQty === undefined && /maior volume|larger order|more units|highest qty|mais unidade/.test(lowerText)) {
      minQty = Math.max(...ask.options.map((o) => o.minQty));
    }
    if (minQty === undefined) return { error: `Name one of these volumes: ${ask.options.map((o) => units(o.minQty)).join(" or ")}.` };
    const proposal = { kind: "order-tier" as const, minQty, reading: "" };
    return { proposal: { ...proposal, reading: readingFor(ask, proposal) } };
  }

  let bound: "lower" | "upper" | undefined;
  if (/\blower\b|\bmenor faixa\b|\bsmallest\b|\bmais baixa\b|\bbaixo\b/.test(lowerText)) bound = "lower";
  else if (/\bupper\b|\bmaior faixa\b|\blargest\b|\bmais alta\b|\balto\b/.test(lowerText)) bound = "upper";
  else if (/barato|cheap|cheaper|lowest price|menor pre[cç]o/.test(lowerText)) {
    const cheaper = cheaperPerLine(lines.length ? lines : sampleAsLines(ask));
    if ("error" in cheaper) return cheaper;
    bound = cheaper.bound;
  }
  if (!bound) return { error: "Say lower breakpoint or upper breakpoint." };
  const proposal = { kind: "per-line" as const, bound, reading: "" };
  return { proposal: { ...proposal, reading: readingFor(ask, proposal) } };
}

/** The sentence stored with a decision. The client's wording is never kept. */
export function readingForProposal(ask: QuantityAsk, proposal: { kind: "order-tier"; minQty: number } | { kind: "per-line"; bound: "lower" | "upper" }): string {
  return readingFor(ask, proposal);
}

function sampleAsLines(ask: Extract<QuantityAsk, { kind: "per-line" }>): QtyLine[] {
  return ask.sample.map((s) => ({ sku: s.sku, tiers: [s.lower, s.upper] }));
}

function cheapest(options: { minQty: number; net: number }[]): { minQty: number } | { error: string } | { tie: true } {
  if (!options.length) return { error: "There is no line to price." };
  const ranked = [...options].sort((a, b) => a.net - b.net);
  if (ranked.length > 1 && ranked[0]!.net === ranked[1]!.net) return { tie: true };
  return { minQty: ranked[0]!.minQty };
}

/** One volume only when every shared line agrees which breakpoint has the lower net price. */
function cheaperSharedTier(ask: Extract<QuantityAsk, { kind: "order-tier" }>, lines: QtyLine[]): { minQty: number } | { error: string } {
  const multi = lines.filter((l) => l.tiers.length > 1);
  const pool = multi.length ? multi : [{ sku: ask.exampleSku, tiers: ask.options }];
  const votes = new Set<number>();
  for (const line of pool) {
    const priced = ask.options.map((o) => {
      const tier = line.tiers.find((t) => t.minQty === o.minQty);
      return { minQty: o.minQty, net: tier ? net(tier) : Number.POSITIVE_INFINITY };
    });
    const pick = cheapest(priced);
    if ("error" in pick) return pick;
    if ("tie" in pick) continue;
    votes.add(pick.minQty);
  }
  if (votes.size === 1) return { minQty: [...votes][0]! };
  if (votes.size === 0) return { minQty: [...ask.options].sort((a, b) => a.unitPrice - b.unitPrice)[0]!.minQty };
  return { error: "The cheaper volume is not the same on every line. Pick one of the breakpoints." };
}

function cheaperPerLine(lines: QtyLine[]): { bound: "lower" | "upper" } | { error: string } {
  const multi = lines.filter((l) => l.tiers.length > 1);
  if (!multi.length) return { error: "There is no line to price." };
  const votes = new Set<"lower" | "upper">();
  for (const line of multi) {
    const ordered = sorted(line.tiers);
    const lower = ordered[0]!;
    const upper = ordered[ordered.length - 1]!;
    if (net(lower) === net(upper)) continue;
    votes.add(net(lower) < net(upper) ? "lower" : "upper");
  }
  if (votes.size === 1) return { bound: [...votes][0]! };
  if (votes.size === 0) return { error: "Those breakpoints have the same unit price. Pick lower or upper." };
  return { error: "The cheaper breakpoint is not the same on every line. Pick lower or upper." };
}

export function decisionFromProposal(proposal: QuantityProposal, source: "option" | "text", confirmedAt: string): QuantityDecision {
  return { ...proposal, source, confirmedAt };
}

/** The tier a confirmed decision buys. Lines with a single breakpoint keep it. */
export function tierForDecision(tiers: QtyTier[], ask: QuantityAsk, decision: QuantityDecision | null): QtyTier {
  const ordered = sorted(tiers);
  const only = ordered[0];
  if (!only) throw new Error("line has no tier");
  if (ask.kind === "none" || ordered.length === 1) return only;
  if (!decision) throw new Error("quantity is not confirmed");
  if (ask.kind === "order-tier" && decision.kind === "order-tier") {
    const hit = tierAt(ordered, decision.minQty);
    if (!hit) throw new Error("confirmed quantity is not a breakpoint on this line");
    return hit;
  }
  if (ask.kind === "per-line" && decision.kind === "per-line") {
    return decision.bound === "lower" ? ordered[0]! : ordered[ordered.length - 1]!;
  }
  throw new Error("quantity decision does not match this quotation");
}

/** Breakpoints the rewrite must still contain, as whole numbers, not as substrings of a larger one. */
export function quantitiesInAsk(ask: QuantityAsk): number[] {
  if (ask.kind === "order-tier") return [...ask.options.map((o) => o.minQty), ...ask.exceptions.slice(0, 3).map((e) => e.minQty)];
  if (ask.kind === "per-line" && ask.sample[0]) return [ask.sample[0].lower.minQty, ask.sample[0].upper.minQty];
  return [];
}

/** True when every quantity appears as its own number in the text. "5000" does not count as 500. */
export function textKeepsQuantities(text: string, quantities: number[]): boolean {
  const found = new Set(numbersIn(text));
  return quantities.every((n) => found.has(n));
}
