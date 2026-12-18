import { z } from "zod";
import type { Instalment } from "../suppliers/schema";
import { applyConcession, collectFloorViolations, floorUnitPrice, type Persona } from "./personas";

/** One negotiated line: SKU, integer quantity and finite positive unit price. */
export const OfferLineSchema = z.object({
  sku: z.string().min(1),
  quantity: z.number().int().positive(),
  unitPrice: z.number().finite().positive(),
});

export const InstalmentSchema = z.object({
  pct: z.number().finite().positive().max(100),
  when: z.enum(["order", "production", "shipment", "delivery"]),
});

/**
 * Structured offer (ADR-004). Agents submit this through tools; code reads the
 * numbers, never the prose around them.
 */
export const OfferSchema = z.object({
  supplierId: z.string().min(1),
  leadTimeDays: z.number().int().positive(),
  paymentTerms: z.string().min(1),
  instalments: z.array(InstalmentSchema).min(1),
  lines: z.array(OfferLineSchema).min(1),
  /** Explicit capacity coverage (0–100); defaults to 100 when omitted. */
  fulfilmentPct: z.number().finite().min(0).max(100).optional(),
  message: z.string().optional(),
});

export type OfferLine = z.infer<typeof OfferLineSchema>;
export type Offer = z.infer<typeof OfferSchema>;
export type { Instalment };

/**
 * Quoted baseline the brand is negotiating from.
 * `unitPrice` is always the effective net unit price (after spreadsheet discount).
 * `listUnitPrice` and `discountPct` preserve the original quoted breakdown when present.
 */
export type BaselineLine = {
  sku: string;
  quantity: number;
  unitPrice: number;
  listUnitPrice?: number;
  discountPct?: number;
};

/** Caps so one HTTP create cannot persist a huge baseline into multi-step LLM turns. */
export const BASELINE_MAX_LINES = 200;
export const BASELINE_SKU_MAX_LEN = 64;
export const BASELINE_QTY_MAX = 1_000_000;
export const BASELINE_UNIT_PRICE_MAX = 1_000_000;

export const BaselineLineInputSchema = z.object({
  sku: z.string().min(1).max(BASELINE_SKU_MAX_LEN),
  quantity: z.number().int().positive().max(BASELINE_QTY_MAX),
  unitPrice: z.number().finite().positive().max(BASELINE_UNIT_PRICE_MAX),
  listUnitPrice: z.number().finite().positive().max(BASELINE_UNIT_PRICE_MAX).optional(),
  discountPct: z.number().finite().min(0).max(100).optional(),
});

/** Body for POST /api/negotiations — validated before create/emit. */
export const CreateNegotiationBodySchema = z.object({
  baseline: z.array(BaselineLineInputSchema).min(1).max(BASELINE_MAX_LINES),
  guidanceNote: z.string().max(4000).optional(),
  quotationId: z.string().nullish(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
});

/** Body for POST /api/negotiations/:id/capacity — mid-run curveball. */
export const CapacityChangeBodySchema = z.object({
  supplierId: z.enum(["sup_1", "sup_2", "sup_3"]),
  fulfilmentPct: z.number().finite().min(0).max(100),
});

export function parseOffer(raw: unknown): Offer {
  return OfferSchema.parse(raw);
}

/** Monetary total rounded accurately to integer cents. */
export function offerTotalCents(offer: Offer): number {
  return offer.lines.reduce((sum, l) => sum + Math.round(l.quantity * l.unitPrice * 100), 0);
}

export function offerTotalMoney(offer: Offer): number {
  return offerTotalCents(offer) / 100;
}

export const INSTALMENT_SUM_TOLERANCE = 0.1;

export type OfferValidationOptions = {
  offer: Offer;
  baseline: BaselineLine[];
  role: "supplier" | "brand";
  expectedSupplierId?: string;
  persona?: Persona;
  /** Current supplier capacity ceiling (0–100). Default 100. */
  capacityPct?: number;
  /** Prior accepted offer from this supplier, used to enforce per-round concession limits. */
  previousOffer?: Offer;
  /** Latest brand counter-offer to this supplier, used with applyConcession(). */
  brandCounter?: Offer;
};

export type OfferValidationResult =
  | { ok: true; offer: Offer }
  | { ok: false; violations: string[]; reason: string };

/** Check consistency between textual paymentTerms (e.g. "40/60", "100% upfront") and instalments array. */
function checkPaymentTermsConsistency(paymentTerms: string, instalments: Instalment[]): string | null {
  const normalized = paymentTerms.trim().toLowerCase();
  if (/100\s*%?\s*(?:upfront|advance|on\s+order|prepaid)/.test(normalized)) {
    if (instalments.length !== 1 || Math.abs(instalments[0]!.pct - 100) > INSTALMENT_SUM_TOLERANCE || instalments[0]!.when !== "order") {
      return `Payment terms "${paymentTerms}" must match a single 100% instalment at order.`;
    }
    return null;
  }
  const slashMatch = normalized.match(/\b(\d{1,3}(?:\.\d+)?(?:\s*\/\s*\d{1,3}(?:\.\d+)?)+)\b/);
  if (slashMatch) {
    const parts = slashMatch[1]!.split("/").map((p) => Number(p.trim()));
    if (parts.length >= 2 && parts.every((n) => Number.isFinite(n) && n > 0)) {
      const partSum = parts.reduce((s, n) => s + n, 0);
      // Only treat as percentage splits when parts roughly sum to 100 (e.g., 33/33/33 = 99, 40/60 = 100).
      if (partSum >= 98 && partSum <= 101) {
        if (parts.length !== instalments.length) {
          return `Payment terms "${paymentTerms}" specifies ${parts.length} instalments, but ${instalments.length} were provided.`;
        }
        for (let i = 0; i < parts.length; i++) {
          if (Math.abs(parts[i]! - instalments[i]!.pct) > 1.0) {
            return `Payment terms "${paymentTerms}" does not match instalment #${i + 1} (${instalments[i]!.pct}%).`;
          }
        }
      }
    }
  }
  return null;
}

/**
 * Deterministic commercial validation for both supplier and brand offers.
 * Structural Zod validation alone does not guarantee commercial validity.
 */
export function validateOfferBusinessRules(opts: OfferValidationOptions): OfferValidationResult {
  const violations: string[] = [];
  const { offer, baseline, role, expectedSupplierId, persona, previousOffer, brandCounter } = opts;
  const capacityPct = opts.capacityPct ?? 100;

  if (expectedSupplierId && offer.supplierId !== expectedSupplierId) {
    violations.push(`Supplier identity mismatch: expected ${expectedSupplierId}, got ${offer.supplierId}.`);
  }

  // Instalments must sum to 100% within explicit rounding tolerance.
  const pctSum = offer.instalments.reduce((s, i) => s + i.pct, 0);
  if (!Number.isFinite(pctSum) || Math.abs(pctSum - 100) > INSTALMENT_SUM_TOLERANCE) {
    violations.push(`Payment instalments must total 100% (±${INSTALMENT_SUM_TOLERANCE}%), got ${pctSum.toFixed(2)}%.`);
  }
  const termErr = checkPaymentTermsConsistency(offer.paymentTerms, offer.instalments);
  if (termErr) violations.push(termErr);

  // Fulfilment / partial offer validation.
  const declaredFulfilment = offer.fulfilmentPct ?? (capacityPct < 100 ? capacityPct : 100);
  if (declaredFulfilment <= 0 && capacityPct > 0) {
    violations.push("Fulfilment percentage must be greater than 0%.");
  }
  if (declaredFulfilment > capacityPct + 0.001) {
    violations.push(
      `Offered fulfilment (${declaredFulfilment}%) exceeds available supplier capacity (${capacityPct}%).`,
    );
  }
  if (capacityPct < 100 && offer.fulfilmentPct == null) {
    // Allow callers to omit fulfilmentPct only if we explicitly tag the normalized offer below,
    // unless line quantities exceed capacity without declaring partial coverage.
  }

  // SKU completeness, uniqueness, and quantity / price validation.
  const baseMap = new Map(baseline.map((b) => [b.sku, b]));
  const seenSkus = new Set<string>();

  for (const line of offer.lines) {
    if (seenSkus.has(line.sku)) {
      violations.push(`Duplicate SKU in offer: ${line.sku}.`);
      continue;
    }
    seenSkus.add(line.sku);

    const base = baseMap.get(line.sku);
    if (!base) {
      violations.push(`Unknown SKU "${line.sku}" is not in the negotiated baseline.`);
      continue;
    }
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
      violations.push(`Quantity for ${line.sku} must be a positive integer, got ${line.quantity}.`);
    } else if (capacityPct >= 100) {
      if (line.quantity !== base.quantity) {
        violations.push(`Quantity for ${line.sku} must match baseline demand (${base.quantity}), got ${line.quantity}.`);
      }
    } else {
      // For a capacity-constrained supplier, accept either baseline quantities (with explicit fulfilmentPct <= capacityPct)
      // or quantities scaled to the available capacity (within 1 unit of rounding).
      const maxCapQty = Math.floor((base.quantity * capacityPct) / 100);
      const scaledToDeclared = Math.round((base.quantity * declaredFulfilment) / 100);
      const isBaselineQty = line.quantity === base.quantity;
      const isScaledQty = Math.abs(line.quantity - scaledToDeclared) <= 1 && line.quantity <= Math.max(1, maxCapQty);
      if (!isBaselineQty && !isScaledQty) {
        violations.push(
          `Quantity for ${line.sku} (${line.quantity}) does not match baseline (${base.quantity}) or ${declaredFulfilment}% capacity (${scaledToDeclared}).`,
        );
      }
    }
    if (!Number.isFinite(line.unitPrice) || line.unitPrice <= 0) {
      violations.push(`Unit price for ${line.sku} must be a finite positive number.`);
    }
  }

  for (const base of baseline) {
    if (!seenSkus.has(base.sku)) {
      violations.push(`Missing required baseline SKU "${base.sku}" — incomplete offers are rejected.`);
    }
  }

  // Supplier-specific commercial constraints: floor prices, min lead time, and concession bounds.
  if (role === "supplier" && persona) {
    if (offer.leadTimeDays < persona.concessions.minLeadTimeDays) {
      violations.push(
        `Lead time ${offer.leadTimeDays} days is below ${persona.name}'s minimum feasible lead time (${persona.concessions.minLeadTimeDays} days).`,
      );
    }
    // Collect ALL floor violations in one pass so an LLM agent fixes every SKU in a single retry.
    const floorErrors = collectFloorViolations(offer, persona, baseline);
    for (const err of floorErrors) violations.push(err);

    // Enforce per-round concession limits using applyConcession() when revising a previous offer.
    if (previousOffer) {
      const volume =
        previousOffer.lines.length > 0 &&
        previousOffer.lines.every((l) => l.quantity >= persona.concessions.volumeDiscountAboveQty);
      const maxCut = persona.concessions.maxPriceCutPerRound + (volume ? persona.concessions.volumeExtraCut : 0);
      const referenceAsk: Offer = brandCounter ?? {
        ...previousOffer,
        leadTimeDays: persona.concessions.minLeadTimeDays,
        lines: previousOffer.lines.map((l) => {
          const base = baseMap.get(l.sku);
          return { ...l, unitPrice: base ? floorUnitPrice(persona, base.unitPrice) : l.unitPrice };
        }),
      };
      const bounded = applyConcession(persona, previousOffer, referenceAsk, baseline);

      for (const line of offer.lines) {
        const prev = previousOffer.lines.find((l) => l.sku === line.sku);
        const boundLine = bounded.lines.find((l) => l.sku === line.sku);
        if (!prev || !boundLine) continue;
        // Supplier cannot cut more than the per-round concession bound from their previous offer.
        const minAllowedThisRound = Number(
          Math.max(
            boundLine.unitPrice,
            prev.unitPrice * (1 - maxCut),
          ).toFixed(4),
        );
        if (line.unitPrice < minAllowedThisRound - 0.0005) {
          const safeTwoDp = (Math.ceil(minAllowedThisRound * 100 - 1e-9) / 100).toFixed(2);
          violations.push(
            `Concession for ${line.sku} (${line.unitPrice}) exceeds per-round concession limit (minimum allowed this round: ${minAllowedThisRound}, use >= ${safeTwoDp}).`,
          );
        }
      }
    }
  }

  if (violations.length > 0) {
    return { ok: false, violations, reason: violations.join(" ") };
  }

  // Normalize monetary precision & explicit fulfilmentPct on partial offers.
  const normalized: Offer = {
    ...offer,
    ...(capacityPct < 100 || offer.fulfilmentPct != null ? { fulfilmentPct: declaredFulfilment } : {}),
    lines: offer.lines.map((l) => ({
      sku: l.sku,
      quantity: Math.round(l.quantity),
      unitPrice: Number(l.unitPrice.toFixed(4)),
    })),
  };

  return { ok: true, offer: normalized };
}
