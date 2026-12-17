import { traceInngest } from "../platform/log";
import { inngest } from "./client";

/**
 * Post-commit effects for a new purchase order (ADR-006). The supplier
 * notification is a stub for this challenge; payment milestones can hang here later.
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
      // Stub: in production this would email/EDI the supplier.
      return { supplierId, purchaseOrderId, channel: "stub" as const };
    });

    return { ok: true, purchaseOrderId, notified: true, detail: notified };
    }),
);
