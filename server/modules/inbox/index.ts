/**
 * Inbox module: decisions raised against a record (order created, negotiation
 * finished). The only resolve action is mark done.
 */
export { raise, listGrouped, markDone, type InboxItem, type RaiseInput } from "./store";
export {
  inboxSchema,
  inboxItems,
  INBOX_MODULES,
  INBOX_STATUSES,
  type InboxModule,
  type InboxStatus,
} from "./schema";
