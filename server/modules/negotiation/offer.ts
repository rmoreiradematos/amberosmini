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

export function parseOffer(raw: unknown): Offer {
  return OfferSchema.parse(raw);
}
