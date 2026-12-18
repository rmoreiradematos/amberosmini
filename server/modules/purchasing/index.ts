/**
 * Purchasing module (stage 6).
 * Idempotent convert of a negotiation recommendation into one PO per awarded
 * supplier, with post-commit po/created effects (ADR-006).
 */
export {
  convert,
  flushOutbox,
  recordPoEventProcessed,
  list,
  get,
  listForNegotiation,
  totalFromLines,
  type PurchaseOrder,
  type ConvertOptions,
  type ConvertResult,
} from "./store";
export {
  purchasingSchema,
  purchaseOrders,
  convertIdempotencyKeys,
  poOutbox,
  poProcessedEvents,
  type PurchaseOrderStatus,
  type PurchaseOrderLine,
  type SnapshottedInstalment,
} from "./schema";
