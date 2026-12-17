import { z } from "zod";
import type { Instalment } from "../suppliers/schema";

/** One negotiated line: SKU, quantity and unit price the parties are arguing over. */
export const OfferLineSchema = z.object({
  sku: z.string().min(1),
  quantity: z.number().positive(),
  unitPrice: z.number().positive(),
});

export const InstalmentSchema = z.object({
  pct: z.number().positive(),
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
  message: z.string().optional(),
});

export type OfferLine = z.infer<typeof OfferLineSchema>;
export type Offer = z.infer<typeof OfferSchema>;
export type { Instalment };

/** Quoted baseline the brand is negotiating from (largest tier by default). */
export type BaselineLine = { sku: string; quantity: number; unitPrice: number };

/** Caps so one HTTP create cannot persist a huge baseline into multi-step LLM turns. */
export const BASELINE_MAX_LINES = 200;
export const BASELINE_SKU_MAX_LEN = 64;
export const BASELINE_QTY_MAX = 1_000_000;
export const BASELINE_UNIT_PRICE_MAX = 1_000_000;

export const BaselineLineInputSchema = z.object({
  sku: z.string().min(1).max(BASELINE_SKU_MAX_LEN),
  quantity: z.number().finite().positive().max(BASELINE_QTY_MAX),
  unitPrice: z.number().finite().positive().max(BASELINE_UNIT_PRICE_MAX),
});

/** Body for POST /api/negotiations — validated before create/emit. */
export const CreateNegotiationBodySchema = z.object({
  baseline: z.array(BaselineLineInputSchema).min(1).max(BASELINE_MAX_LINES),
  guidanceNote: z.string().max(4000).optional(),
  quotationId: z.string().nullish(),
});

/** Body for POST /api/negotiations/:id/capacity — mid-run curveball. */
export const CapacityChangeBodySchema = z.object({
  supplierId: z.enum(["sup_1", "sup_2", "sup_3"]),
  fulfilmentPct: z.number().finite().min(0).max(100),
});

export function parseOffer(raw: unknown): Offer {
  return OfferSchema.parse(raw);
}
