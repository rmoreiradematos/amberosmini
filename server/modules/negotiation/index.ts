/**
 * Negotiation module (stage 4–5).
 * Agents propose structured offers; floor and concessions are enforced in code.
 * Scoring and the recommendation explanation are deterministic + brand prose
 * (ADR-005). Persistence and the Inngest workflow power the live transcript UI.
 */
export {
  OfferSchema,
  OfferLineSchema,
  InstalmentSchema,
  BaselineLineInputSchema,
  CreateNegotiationBodySchema,
  CapacityChangeBodySchema,
  BASELINE_MAX_LINES,
  BASELINE_SKU_MAX_LEN,
  BASELINE_QTY_MAX,
  BASELINE_UNIT_PRICE_MAX,
  parseOffer,
  type Offer,
  type OfferLine,
  type BaselineLine,
} from "./offer";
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
  runSupplierTurnWithMeta,
  runBrandTurn,
  runBrandTurnWithMeta,
  negotiate,
  explainRecommendation,
  explainRecommendationWithMeta,
  explainInstructions,
  recommendationExplainPrompt,
  type NegotiateResult,
  type OfferToolResult,
  type AgentTurnMeta,
} from "./agents";
export {
  parseGuidance,
  DEFAULT_WEIGHTS,
  type ScoreCriterion,
  type ScoreWeights,
  type GuidanceConstraints,
  type ParsedGuidance,
} from "./guidance";
export {
  recommend,
  landedCostPerUnit,
  paymentCashImpact,
  type ScoreCandidate,
  type OfferMetrics,
  type OfferScore,
  type AwardShare,
  type Recommendation,
  type NormalizedScores,
} from "./score";
export {
  create,
  get,
  list,
  load,
  setStatus,
  appendMessage,
  appendOffer,
  reportCapacityChange,
  computeBestOffer,
  computeAwaitingCapacityChange,
  offerTotal,
  lockRow,
  markConverted,
  latestSupplierOffers,
  listOfferRows,
  type NegotiationSummary,
  type NegotiationDetail,
  type BestOffer,
  type TranscriptEntry,
} from "./store";
export { explainWinner, listOpen, type WinnerExplanation } from "./winner";
export {
  negotiations,
  negotiationMessages,
  negotiationOffers,
  negotiationSchema,
  type NegotiationStatus,
  type Speaker,
} from "./schema";
