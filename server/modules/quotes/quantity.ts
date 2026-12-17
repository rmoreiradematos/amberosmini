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
export function interpretQuantity(ask: QuantityAsk, text: string): { proposal: QuantityProposal } | { error: string } {
  const raw = text.trim();
  if (!raw) return { error: "Write a quantity, or pick one of the options." };
  if (ask.kind === "none") return { error: "This quotation already has one quantity per line." };
  const lowerText = raw.toLowerCase();

  if (ask.kind === "order-tier") {
    const mentioned = [...new Set(numbersIn(raw).filter((n) => ask.options.some((o) => o.minQty === n)))];
    if (mentioned.length > 1) return { error: "That reply names more than one volume. Pick one." };
    let minQty = mentioned[0];
    if (minQty === undefined && /barato|cheap|cheaper|lowest price|menor pre[cç]o/.test(lowerText)) {
      minQty = [...ask.options].sort((a, b) => a.unitPrice - b.unitPrice)[0]?.minQty;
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
  if (/lower|menor faixa|smallest|mais baixa|baixo/.test(lowerText)) bound = "lower";
  else if (/upper|maior faixa|largest|mais alta|alto/.test(lowerText)) bound = "upper";
  else if (/barato|cheap|cheaper|lowest price|menor pre[cç]o/.test(lowerText)) {
    const sample = ask.sample[0];
    if (!sample) return { error: "There is no line to price." };
    if (net(sample.lower) === net(sample.upper)) return { error: "Those breakpoints have the same unit price. Pick lower or upper." };
    bound = net(sample.lower) < net(sample.upper) ? "lower" : "upper";
  }
  if (!bound) return { error: "Say lower breakpoint or upper breakpoint." };
  const proposal = { kind: "per-line" as const, bound, reading: "" };
  return { proposal: { ...proposal, reading: readingFor(ask, proposal) } };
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
  if (decision.kind === "order-tier") {
    return tierAt(ordered, decision.minQty) ?? only;
  }
  return decision.bound === "lower" ? ordered[0]! : ordered[ordered.length - 1]!;
}

/** Every breakpoint the wording must still contain after a model rewrites the question. */
export function quantitiesInAsk(ask: QuantityAsk): number[] {
  if (ask.kind === "order-tier") return ask.options.map((o) => o.minQty);
  if (ask.kind === "per-line") return ask.sample.flatMap((s) => [s.lower.minQty, s.upper.minQty]);
  return [];
}
