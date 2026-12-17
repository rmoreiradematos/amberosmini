import {
  appendMessage,
  appendOffer,
  load,
  runBrandTurn,
  runSupplierTurn,
  setStatus,
  type SupplierId,
} from "../modules/negotiation";
import { inngest } from "./client";

const SUPPLIERS: SupplierId[] = ["sup_1", "sup_2", "sup_3"];

/**
 * Durable negotiation (ADR-003): one Inngest function per negotiation id;
 * every agent turn is its own `step.run` so retries resume from the last turn.
 * Non-agent bookkeeping is also stepped so memoised replays do not double-write.
 */
export const runNegotiation = inngest.createFunction(
  {
    id: "negotiation-run",
    triggers: [{ event: "negotiation/started" }],
    concurrency: { key: "event.data.negotiationId", limit: 1 },
  },
  async ({ event, step }) => {
    const negotiationId = String((event.data as { negotiationId?: string }).negotiationId ?? "");
    if (!negotiationId) throw new Error("negotiation/started requires data.negotiationId");

    const loaded = await step.run("load-negotiation", async () => {
      const row = await load(negotiationId);
      if (!row) throw new Error(`negotiation ${negotiationId} not found`);
      await setStatus(negotiationId, "running");
      await appendMessage({
        negotiationId,
        speaker: "system",
        body: "Negotiation started. Opening offers from each supplier.",
      });
      return { baseline: row.baseline, guidanceNote: row.guidanceNote };
    });

    const openings: Awaited<ReturnType<typeof runSupplierTurn>>[] = [];
    for (const supplierId of SUPPLIERS) {
      const offer = await step.run(`round-1-supplier-${supplierId}`, async () => {
        const o = await runSupplierTurn({
          supplierId,
          baseline: loaded.baseline,
          prompt: "Submit your opening offer for these lines.",
        });
        await appendOffer({
          negotiationId,
          supplierId,
          speaker: "supplier",
          round: 1,
          offer: o,
          message: o.message ?? `${supplierId} opening offer`,
        });
        return o;
      });
      openings.push(offer);
    }

    const preferFast = [...openings].sort((a, b) => a.leadTimeDays - b.leadTimeDays)[0];
    if (!preferFast) {
      await step.run("mark-failed", async () => {
        await setStatus(negotiationId, "failed");
        await appendMessage({ negotiationId, speaker: "system", body: "No opening offers received." });
      });
      return { ok: false, negotiationId, status: "failed" as const };
    }

    const brandCounter = await step.run("round-1-brand-counter", async () => {
      const counter = await runBrandTurn({
        baseline: loaded.baseline,
        guidanceNote: loaded.guidanceNote,
        supplierOffer: preferFast,
        prompt: "Counter the supplier that best fits the guidance. Honour the guidance note.",
      });
      await appendOffer({
        negotiationId,
        supplierId: counter.supplierId,
        speaker: "brand",
        round: 1,
        offer: counter,
        message: counter.message ?? `Brand counter to ${counter.supplierId}`,
      });
      return counter;
    });

    await step.run(`round-2-supplier-${brandCounter.supplierId}`, async () => {
      const concession = await runSupplierTurn({
        supplierId: brandCounter.supplierId as SupplierId,
        baseline: loaded.baseline,
        prompt: `The brand countered:\n${JSON.stringify(brandCounter)}\nSubmit your revised offer.`,
      });
      await appendOffer({
        negotiationId,
        supplierId: concession.supplierId,
        speaker: "supplier",
        round: 2,
        offer: concession,
        message: concession.message ?? `${concession.supplierId} revised offer`,
      });
      return concession;
    });

    await step.run("mark-completed", async () => {
      await setStatus(negotiationId, "completed");
      await appendMessage({
        negotiationId,
        speaker: "system",
        body: "Negotiation rounds complete. Review the transcript and best offer.",
      });
    });

    return { ok: true, negotiationId, status: "completed" as const };
  },
);
