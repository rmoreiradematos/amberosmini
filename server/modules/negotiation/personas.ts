import type { Instalment, PriceTier } from "../suppliers/schema";
import type { BaselineLine, Offer } from "./offer";

export type SupplierId = "sup_1" | "sup_2" | "sup_3";

/** Hidden levers: never put these numbers in the agent prompt (ADR-004 / card). */
export type ConcessionRules = {
  /** Max fraction of current unit price cut in one round toward the brand ask. */
  maxPriceCutPerRound: number;
  /** Fastest lead time this supplier will ever agree to. */
  minLeadTimeDays: number;
  /** Extra price cut when every line qty is at least this (volume lever). */
  volumeDiscountAboveQty: number;
  volumeExtraCut: number;
};

export type Persona = {
  supplierId: SupplierId;
  name: string;
  quality: number;
  priceTier: PriceTier;
  leadTimeDays: number;
  paymentTerms: string;
  instalments: Instalment[];
  /** Opening unit price = baseline × this. */
  openPriceMultiplier: number;
  /** Floor unit price = baseline × this. Offers below are rejected in code. */
  floorPriceMultiplier: number;
  concessions: ConcessionRules;
};

function thirds(): Instalment[] {
  return [
    { pct: 33.34, when: "order" },
    { pct: 33.33, when: "production" },
    { pct: 33.33, when: "shipment" },
  ];
}

/**
 * The three suppliers of the brief. Public fields match `suppliers.DEFAULT_SUPPLIERS`;
 * floor and concession rules stay in this module, not in prompts.
 */
export const PERSONAS: Record<SupplierId, Persona> = {
  sup_1: {
    supplierId: "sup_1",
    name: "Supplier 1",
    quality: 4.0,
    priceTier: "cheapest",
    leadTimeDays: 50,
    paymentTerms: "33/33/33",
    instalments: thirds(),
    openPriceMultiplier: 1.0,
    floorPriceMultiplier: 0.9,
    concessions: { maxPriceCutPerRound: 0.04, minLeadTimeDays: 40, volumeDiscountAboveQty: 5000, volumeExtraCut: 0.02 },
  },
  sup_2: {
    supplierId: "sup_2",
    name: "Supplier 2",
    quality: 4.7,
    priceTier: "premium",
    leadTimeDays: 25,
    paymentTerms: "40/60",
    instalments: [
      { pct: 40, when: "order" },
      { pct: 60, when: "shipment" },
    ],
    openPriceMultiplier: 1.25,
    floorPriceMultiplier: 1.08,
    concessions: { maxPriceCutPerRound: 0.03, minLeadTimeDays: 20, volumeDiscountAboveQty: 5000, volumeExtraCut: 0.015 },
  },
  sup_3: {
    supplierId: "sup_3",
    name: "Supplier 3",
    quality: 4.0,
    priceTier: "mid",
    leadTimeDays: 15,
    paymentTerms: "100% upfront",
    instalments: [{ pct: 100, when: "order" }],
    openPriceMultiplier: 1.1,
    floorPriceMultiplier: 0.97,
    concessions: { maxPriceCutPerRound: 0.035, minLeadTimeDays: 12, volumeDiscountAboveQty: 5000, volumeExtraCut: 0.02 },
  },
};

export function getPersona(id: string): Persona {
  const p = PERSONAS[id as SupplierId];
  if (!p) throw new Error(`Unknown supplier persona: ${id}`);
  return p;
}

export function floorUnitPrice(persona: Persona, baselineUnitPrice: number): number {
  return Number((baselineUnitPrice * persona.floorPriceMultiplier).toFixed(4));
}

/** Collect every line that undercuts the persona floor so an agent can fix all SKUs in one retry. */
export function collectFloorViolations(offer: Offer, persona: Persona, baseline: BaselineLine[]): string[] {
  const violations: string[] = [];
  for (const line of offer.lines) {
    const base = baseline.find((b) => b.sku === line.sku);
    if (!base) {
      violations.push(`Offer line ${line.sku} is not in the baseline`);
      continue;
    }
    const floor = floorUnitPrice(persona, base.unitPrice);
    if (line.unitPrice < floor) {
      const safeTwoDp = (Math.ceil(floor * 100 - 1e-9) / 100).toFixed(2);
      violations.push(`Offer for ${line.sku} at ${line.unitPrice} is below floor ${floor} (must be >= ${safeTwoDp})`);
    }
  }
  return violations;
}

/** Reject in code when any line undercuts the persona floor for its baseline SKU. */
export function assertAboveFloor(offer: Offer, persona: Persona, baseline: BaselineLine[]): void {
  const [first] = collectFloorViolations(offer, persona, baseline);
  if (first) throw new Error(first);
}

/**
 * Move one step toward the brand ask without crossing floor price or min lead time.
 * Pure TypeScript — the model never computes this.
 */
export function applyConcession(persona: Persona, current: Offer, brandAsk: Offer, baseline: BaselineLine[]): Offer {
  const volume =
    current.lines.length > 0 && current.lines.every((l) => l.quantity >= persona.concessions.volumeDiscountAboveQty);
  const maxCut = persona.concessions.maxPriceCutPerRound + (volume ? persona.concessions.volumeExtraCut : 0);

  const lines = current.lines.map((line) => {
    const base = baseline.find((b) => b.sku === line.sku);
    if (!base) return line;
    const floor = floorUnitPrice(persona, base.unitPrice);
    const ask = brandAsk.lines.find((l) => l.sku === line.sku)?.unitPrice ?? floor;
    const target = Math.max(ask, floor);
    if (line.unitPrice <= target) return { ...line, unitPrice: Math.max(line.unitPrice, floor) };
    const cut = Math.min(line.unitPrice - target, line.unitPrice * maxCut);
    return { ...line, unitPrice: Number(Math.max(line.unitPrice - cut, floor).toFixed(4)) };
  });

  let leadTimeDays = current.leadTimeDays;
  if (brandAsk.leadTimeDays < leadTimeDays) {
    const step = Math.max(1, Math.ceil((current.leadTimeDays - brandAsk.leadTimeDays) / 3));
    leadTimeDays = Math.max(persona.concessions.minLeadTimeDays, current.leadTimeDays - step);
  }

  // Accept brand payment terms only when we also move on price or lead time; otherwise keep ours.
  const moved = lines.some((l, i) => l.unitPrice < (current.lines[i]?.unitPrice ?? l.unitPrice)) || leadTimeDays < current.leadTimeDays;
  const paymentTerms = moved ? brandAsk.paymentTerms : current.paymentTerms;
  const instalments = moved ? brandAsk.instalments : current.instalments;

  return {
    supplierId: persona.supplierId,
    leadTimeDays,
    paymentTerms,
    instalments,
    lines,
    message: current.message,
  };
}
