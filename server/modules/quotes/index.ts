/**
 * Quotes: uploaded supplier quotations, from XLSX bytes to a raw grid (readWorkbook)
 * and from the grid to lines, price tiers, terms and issues (parseQuotation).
 */
export { readWorkbook, type Cell, type Sheet } from "./workbook";
export {
  parseQuotation,
  parseQuotationWithMeta,
  ISSUE_KINDS,
  type Issue,
  type IssueKind,
  type ParsedQuote,
  type QuoteLine,
  type Terms,
  type Tier,
} from "./parse";
export type { ColumnField } from "./dictionary";
export {
  assertXlsx,
  confirmQuantity,
  createFromXlsx,
  excludeLine,
  get,
  list,
  voiceQuantityQuestion,
  parsedShape,
  readyToNegotiate,
  resolveLine,
  startNegotiation,
  updateGuidance,
  type Quotation,
  type QuotationLine,
  type QuantityReading,
  type QuotationSummary,
} from "./store";
export {
  classifyQuantity,
  interpretQuantity,
  type QuantityAsk,
  type QuantityDecision,
  type QuantityProposal,
} from "./quantity";
