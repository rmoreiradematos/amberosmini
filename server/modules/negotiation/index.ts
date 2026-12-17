/**
 * Negotiation module (stage 4, personas + brand agent card).
 * Agents propose structured offers; floor and concessions are enforced in code.
 * Persistence and the Inngest workflow land in the next card.
 */
export { OfferSchema, OfferLineSchema, InstalmentSchema, parseOffer, type Offer, type OfferLine, type BaselineLine } from "./offer";
export {
  PERSONAS,
  getPersona,
  floorUnitPrice,
  assertAboveFloor,
  applyConcession,
  type Persona,
  type SupplierId,
  type ConcessionRules,
} from "./personas";
export {
  supplierAgent,
  brandAgent,
  supplierInstructions,
  brandInstructions,
  runSupplierTurn,
  runBrandTurn,
  negotiate,
  type NegotiateResult,
  type OfferToolResult,
} from "./agents";
