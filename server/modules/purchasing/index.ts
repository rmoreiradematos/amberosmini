/**
 * Purchasing module (stage 6).
 * Idempotent convert of a negotiation recommendation into one PO per awarded
 * supplier, with post-commit po/created effects (ADR-006).
 */
export {
  convert,
  list,
  get,
  listForNegotiation,
  listIssuedSince,
  createIssued,
  startOfUtcWeek,
  totalFromLines,
  type PurchaseOrder,
  type ConvertResult,
  type CreateIssuedInput,
} from "./store";
export {
  purchasingSchema,
  purchaseOrders,
  convertIdempotencyKeys,
  poOutbox,
  type PurchaseOrderStatus,
  type PurchaseOrderLine,
  type SnapshottedInstalment,
} from "./schema";
