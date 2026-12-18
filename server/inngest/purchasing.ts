import * as purchasing from "../modules/purchasing";
import { traceInngest } from "../platform/log";
import { inngest } from "./client";

/**
 * Post-commit effects for a new purchase order (ADR-006).
 * Idempotent by `eventKey`: retries or duplicate deliveries never duplicate
 * supplier notifications or downstream commercial effects.
 */
export const onPoCreated = inngest.createFunction(
  {
    id: "po-created-notify-supplier",
    triggers: [{ event: "po/created" }],
  },
  async ({ event, step }) =>
    traceInngest("po-created-notify-supplier", event.name, async () => {
      const data = event.data as { purchaseOrderId?: string; supplierId?: string };
      const purchaseOrderId = String(data.purchaseOrderId ?? "");
      const supplierId = String(data.supplierId ?? "");
      if (!purchaseOrderId) throw new Error("po/created requires data.purchaseOrderId");

      const notified = await step.run("notify-supplier", async () => {
        const record = await purchasing.recordPoEventProcessed({
          eventKey: `notify:${purchaseOrderId}`,
          purchaseOrderId,
          supplierId,
        });
        if (record.alreadyProcessed) {
          return {
            supplierId,
            purchaseOrderId,
            channel: "stub" as const,
            deduplicated: true,
          };
        }
        // Stub: in production this would email/EDI the supplier and schedule payment milestones.
        return {
          supplierId,
          purchaseOrderId,
          channel: "stub" as const,
          deduplicated: false,
        };
      });

      return { ok: true, purchaseOrderId, notified: true, detail: notified };
    }),
);
