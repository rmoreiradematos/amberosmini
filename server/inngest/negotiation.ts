import {
  appendMessage,
  appendOffer,
  explainRecommendation,
  get,
  getPersona,
  load,
  recommend,
  runBrandTurn,
  runSupplierTurn,
  setStatus,
  type Offer,
  type ScoreCandidate,
  type SupplierId,
} from "../modules/negotiation";
import { traceInngest } from "../platform/log";
import { inngest } from "./client";

const SUPPLIERS: SupplierId[] = ["sup_1", "sup_2", "sup_3"];

function asSupplierId(id: string): SupplierId {
  if (id === "sup_1" || id === "sup_2" || id === "sup_3") return id;
  throw new Error(`unknown supplierId from brand turn: ${id}`);
}

type CapacityChangeData = {
  negotiationId?: string;
  supplierId?: string;
  fulfilmentPct?: number;
};

/**
 * Durable negotiation (ADR-003): one Inngest function per negotiation id;
 * every agent turn is its own `step.run` so retries resume from the last turn.
 * Persist steps are separate from agent steps so a crash after the DB write
 * cannot re-run the agent and duplicate offers on retry.
 * After round 1 the workflow waits for a capacity-change curveball; completed
 * steps stay memoised so re-evaluation continues from the current state.
 */
export const runNegotiation = inngest.createFunction(
  {
    id: "negotiation-run",
    triggers: [{ event: "negotiation/started" }],
    concurrency: { key: "event.data.negotiationId", limit: 1 },
  },
  async ({ event, step }) =>
    traceInngest("negotiation-run", event.name, async () => {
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

    const openings: Offer[] = [];
    for (const supplierId of SUPPLIERS) {
      const offer = await step.run(`round-1-supplier-${supplierId}-agent`, async () =>
        runSupplierTurn({
          supplierId,
          baseline: loaded.baseline,
          prompt: "Submit your opening offer for these lines.",
        }),
      );
      await step.run(`round-1-supplier-${supplierId}-persist`, async () => {
        await appendOffer({
          negotiationId,
          supplierId,
          speaker: "supplier",
          round: 1,
          offer,
          message: offer.message ?? `${supplierId} opening offer`,
        });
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

    const brandCounter = await step.run("round-1-brand-counter-agent", async () =>
      runBrandTurn({
        baseline: loaded.baseline,
        guidanceNote: loaded.guidanceNote,
        supplierOffer: preferFast,
        prompt: "Counter the supplier that best fits the guidance. Honour the guidance note.",
      }),
    );
    const counterSupplierId = asSupplierId(brandCounter.supplierId);
    await step.run("round-1-brand-counter-persist", async () => {
      await appendOffer({
        negotiationId,
        supplierId: counterSupplierId,
        speaker: "brand",
        round: 1,
        offer: brandCounter,
        message: brandCounter.message ?? `Brand counter to ${counterSupplierId}`,
      });
    });

    // Curveball window: UI/API can emit capacity-changed; timeout continues without it.
    // Filter on the *incoming* event vs this run's async data — embedding
    // negotiationId as a string literal only compares the run to itself and
    // lets every capacity-changed wake every waiter (cross-talk).
    const capacityEvent = await step.waitForEvent("wait-capacity-change", {
      event: "negotiation/capacity-changed",
      timeout: "10m",
      if: "event.data.negotiationId == async.data.negotiationId",
    });

    if (capacityEvent) {
      const data = (capacityEvent.data ?? {}) as CapacityChangeData;
      const constrainedId = asSupplierId(String(data.supplierId ?? ""));
      const fulfilmentPct = Math.min(100, Math.max(0, Number(data.fulfilmentPct ?? 0)));
      const persona = getPersona(constrainedId);

      await step.run("record-capacity-curveball", async () => {
        await appendMessage({
          negotiationId,
          speaker: "system",
          supplierId: constrainedId,
          body:
            `Curveball: ${persona.name} can only fulfil ${fulfilmentPct}% of the order. ` +
            "Re-evaluating from the current rounds without restarting.",
        });
      });

      await step.run("reevaluate-after-capacity", async () => {
        const detail = await get(negotiationId);
        if (!detail) throw new Error(`negotiation ${negotiationId} not found during re-evaluation`);

        const latestSupplier = new Map<string, Offer>();
        for (const row of [...detail.offers].sort((a, b) => a.seq - b.seq)) {
          if (row.speaker === "supplier") latestSupplier.set(row.supplierId, row.offer);
        }

        const candidates: ScoreCandidate[] = [];
        for (const id of SUPPLIERS) {
          const offer = latestSupplier.get(id);
          if (!offer) continue;
          candidates.push({
            offer,
            quality: getPersona(id).quality,
            fulfilmentPct: id === constrainedId ? fulfilmentPct : 100,
          });
        }

        const recommendation = recommend({
          guidanceNote: loaded.guidanceNote,
          candidates,
        });
        const explanation = await explainRecommendation({
          guidanceNote: loaded.guidanceNote,
          recommendation,
        });

        const awardSummary = recommendation.awards.map((a) => `${a.sharePct}% ${getPersona(asSupplierId(a.supplierId)).name}`).join(" + ");
        await appendMessage({
          negotiationId,
          speaker: "system",
          supplierId: constrainedId,
          body:
            `What changed: ${recommendation.kind} award` +
            (awardSummary ? ` (${awardSummary})` : "") +
            `. Fulfilment for ${persona.name} set to ${fulfilmentPct}%.`,
        });
        await appendMessage({
          negotiationId,
          speaker: "brand",
          supplierId: constrainedId,
          body: explanation,
        });

        return {
          kind: recommendation.kind,
          awards: recommendation.awards.map((a) => ({ supplierId: a.supplierId, sharePct: a.sharePct })),
        };
      });
    }

    const concession = await step.run(`round-2-supplier-${counterSupplierId}-agent`, async () =>
      runSupplierTurn({
        supplierId: counterSupplierId,
        baseline: loaded.baseline,
        prompt: `The brand countered:\n${JSON.stringify(brandCounter)}\nSubmit your revised offer.`,
      }),
    );
    await step.run(`round-2-supplier-${counterSupplierId}-persist`, async () => {
      await appendOffer({
        negotiationId,
        supplierId: concession.supplierId,
        speaker: "supplier",
        round: 2,
        offer: concession,
        message: concession.message ?? `${concession.supplierId} revised offer`,
      });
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
    }),
);
