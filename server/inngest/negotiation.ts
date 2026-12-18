import {
  appendMessage,
  appendOffer,
  buildFinalRecommendation,
  explainRecommendation,
  get,
  getPersona,
  latestSupplierOffers,
  load,
  runBrandTurn,
  runSupplierTurn,
  saveFinalRecommendation,
  setStatus,
  updateSupplierCapacity,
  type Offer,
  type SupplierId,
} from "../modules/negotiation";
import { traceInngest } from "../platform/log";
import { inngest } from "./client";

const SUPPLIERS: SupplierId[] = ["sup_1", "sup_2", "sup_3"];

function asSupplierId(id: string): SupplierId {
  if (id === "sup_1" || id === "sup_2" || id === "sup_3") return id;
  throw new Error(`unknown supplierId: ${id}`);
}

type CapacityChangeData = {
  negotiationId?: string;
  action?: "capacity-change" | "continue";
  supplierId?: string;
  fulfilmentPct?: number;
};

/**
 * Durable bilateral negotiation (ADR-003):
 * - Round 1: all 3 suppliers submit opening offers → Brand Agent counters each
 *   supplier bilaterally using all offers, quality ratings, and buyer guidance.
 * - Curveball window: `step.waitForEvent("wait-capacity-change")` preserves all
 *   completed Round 1 steps without restarting.
 * - Round 2: if a capacity curveball occurred, Brand Agent re-evaluates strategy
 *   and adapts bilateral asks; all 3 suppliers submit revised offers respecting
 *   concession limits and updated capacities.
 * - Finalization: deterministic scoring + conservative SKU allocation + grounded
 *   Brand Agent explanation (with deterministic fallback) are persisted as the
 *   single source of truth (`FinalRecommendation`).
 */
async function markNegotiationFailed(negotiationId: string, reason: string): Promise<void> {
  if (!negotiationId) return;
  await setStatus(negotiationId, "failed");
  await appendMessage({
    negotiationId,
    speaker: "system",
    body: `Negotiation failed: ${reason}`,
  });
}

async function runOrMarkFailed<T>(negotiationId: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await markNegotiationFailed(negotiationId, message);
    throw err;
  }
}

export const runNegotiation = inngest.createFunction(
  {
    id: "negotiation-run",
    triggers: [{ event: "negotiation/started" }],
    concurrency: { key: "event.data.negotiationId", limit: 1 },
    onFailure: async ({ event, error }) => {
      const originalData = (event.data as { event?: { data?: { negotiationId?: string } } }).event?.data;
      const negotiationId = String(originalData?.negotiationId ?? "");
      if (negotiationId) {
        await markNegotiationFailed(negotiationId, error.message);
      }
    },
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
            body: "Negotiation started. Requesting opening offers from all three suppliers.",
          });
          return {
            baseline: row.baseline,
            guidanceNote: row.guidanceNote,
            currency: row.currency ?? "USD",
            supplierCapacities: row.supplierCapacities ?? { sup_1: 100, sup_2: 100, sup_3: 100 },
          };
        });

        // ── Round 1: Opening offers from all three suppliers ──────────────
        const openings: Record<SupplierId, Offer> = {} as Record<SupplierId, Offer>;
        for (const supplierId of SUPPLIERS) {
          const offer = await step.run(`round-1-supplier-${supplierId}-agent`, async () =>
            runOrMarkFailed(negotiationId, () =>
              runSupplierTurn({
                supplierId,
                baseline: loaded.baseline,
                currency: loaded.currency,
                round: 1,
                capacityPct: loaded.supplierCapacities[supplierId] ?? 100,
                prompt: "Submit your opening offer for these baseline lines, reflecting your commercial strengths.",
              }),
            ),
          );
          await step.run(`round-1-supplier-${supplierId}-persist`, async () => {
            await appendOffer({
              negotiationId,
              supplierId,
              speaker: "supplier",
              round: 1,
              offer,
              message: offer.message ?? `${getPersona(supplierId).name} opening offer`,
            });
          });
          openings[supplierId] = offer;
        }

        const openingList = SUPPLIERS.map((id) => openings[id]);

        // ── Round 1: Bilateral Brand Agent counter-offer to EACH supplier ──
        const brandCounters: Record<SupplierId, Offer> = {} as Record<SupplierId, Offer>;
        for (const supplierId of SUPPLIERS) {
          const persona = getPersona(supplierId);
          const counter = await step.run(`round-1-brand-counter-${supplierId}-agent`, async () =>
            runOrMarkFailed(negotiationId, () =>
              runBrandTurn({
                baseline: loaded.baseline,
                guidanceNote: loaded.guidanceNote,
                supplierOffer: openings[supplierId],
                allSupplierOffers: openingList,
                supplierCapacities: loaded.supplierCapacities,
                currency: loaded.currency,
                round: 1,
                prompt:
                  `Submit a bilateral counter-offer to ${persona.name} (${supplierId}). ` +
                  "Use your knowledge of all three suppliers' quality ratings and offers without exposing confidential terms from competitors. Honour the buyer's guidance note and hard constraints.",
              }),
            ),
          );
          await step.run(`round-1-brand-counter-${supplierId}-persist`, async () => {
            await appendOffer({
              negotiationId,
              supplierId,
              speaker: "brand",
              round: 1,
              offer: counter,
              message: counter.message ?? `Brand counter-offer to ${persona.name}`,
            });
          });
          brandCounters[supplierId] = counter;
        }

        // ── Curveball window: durable wait without restarting Round 1 ─────
        const capacityEvent = await step.waitForEvent("wait-capacity-change", {
          event: "negotiation/capacity-changed",
          timeout: "10m",
          if: "event.data.negotiationId == async.data.negotiationId",
        });

        let capacities: Record<string, number> = { ...loaded.supplierCapacities };
        let curveballInfo: { supplierId: SupplierId; fulfilmentPct: number } | null = null;
        const round2BrandCounters: Partial<Record<SupplierId, Offer>> = {};

        if (capacityEvent) {
          const data = (capacityEvent.data ?? {}) as CapacityChangeData;
          if (data.action === "continue") {
            await step.run("record-continue-without-capacity-change", async () => {
              await appendMessage({
                negotiationId,
                speaker: "system",
                body: "Continuing directly to Round 2 without supplier capacity changes.",
              });
            });
          } else {
            const constrainedId = asSupplierId(String(data.supplierId ?? ""));
            const fulfilmentPct = Math.min(100, Math.max(0, Number(data.fulfilmentPct ?? 0)));
            const persona = getPersona(constrainedId);
            curveballInfo = { supplierId: constrainedId, fulfilmentPct };

            capacities = await step.run("record-capacity-curveball", async () => {
              const updated = await updateSupplierCapacity(negotiationId, constrainedId, fulfilmentPct);
              await appendMessage({
                negotiationId,
                speaker: "system",
                supplierId: constrainedId,
                body:
                  `Curveball: ${persona.name} can only fulfil ${fulfilmentPct}% of the order. ` +
                  "Preserving Round 1 and re-evaluating strategy without restarting.",
              });
              return updated;
            });

            const remainingPct = Math.max(0, 100 - fulfilmentPct);
            await step.run("reevaluate-after-capacity", async () => {
              const detail = await get(negotiationId);
              if (!detail) throw new Error(`negotiation ${negotiationId} not found during re-evaluation`);

              const latest = latestSupplierOffers(detail.offers);
              const interim = buildFinalRecommendation({
                negotiationId,
                version: (detail.recommendationVersion ?? 0) + 1,
                baseline: loaded.baseline,
                guidanceNote: loaded.guidanceNote,
                currency: loaded.currency,
                latestOffers: latest,
                supplierCapacities: capacities,
              });

              const strategySummary =
                interim.status === "feasible"
                  ? interim.awards.map((a) => `${a.sharePct}% ${a.supplierName}`).join(" + ")
                  : `No feasible award yet (${interim.violations.join(" ")})`;

              await appendMessage({
                negotiationId,
                speaker: "system",
                body:
                  `Strategy re-evaluation after capacity change: ${persona.name} capped at ${fulfilmentPct}% ` +
                  `(${remainingPct}% remaining volume). Interim best package: ${strategySummary}. ` +
                  "Brand Agent is adapting bilateral negotiation strategy for Round 2.",
              });
            });

            // ── Round 2 Adaptive Brand Agent counters after capacity change ──
            for (const supplierId of SUPPLIERS) {
              const targetPersona = getPersona(supplierId);
              const isConstrained = supplierId === constrainedId;
              const adaptivePrompt = isConstrained
                ? `Capacity update: ${targetPersona.name} (${supplierId}) can now fulfil at most ${fulfilmentPct}% of the order. Adapt your counter-offer specifically for a ${fulfilmentPct}% allocation (set fulfilmentPct to ${fulfilmentPct}), pushing for sharper pricing and lead-time reliability while preserving Round 1 context.`
                : `Capacity update: another supplier can now cover at most ${fulfilmentPct}%, opening ${remainingPct}% of remaining order volume (or a full 100% sole award if terms are competitive). Adapt your bilateral counter-offer to ${targetPersona.name} (${supplierId}) to negotiate this remaining volume without leaking competitor confidential details.`;

              const adaptedCounter = await step.run(`round-2-brand-counter-${supplierId}-agent`, async () =>
                runOrMarkFailed(negotiationId, () =>
                  runBrandTurn({
                    baseline: loaded.baseline,
                    guidanceNote: loaded.guidanceNote,
                    supplierOffer: openings[supplierId],
                    allSupplierOffers: openingList,
                    supplierCapacities: capacities,
                    remainingDemandPct: remainingPct,
                    currency: loaded.currency,
                    round: 2,
                    prompt: adaptivePrompt,
                  }),
                ),
              );

              await step.run(`round-2-brand-counter-${supplierId}-persist`, async () => {
                await appendOffer({
                  negotiationId,
                  supplierId,
                  speaker: "brand",
                  round: 2,
                  offer: adaptedCounter,
                  message: adaptedCounter.message ?? `Brand adaptive Round 2 counter-offer to ${targetPersona.name}`,
                });
              });
              round2BrandCounters[supplierId] = adaptedCounter;
            }
          }
        }

        // ── Round 2: Adaptive bilateral revised offers from all 3 suppliers ─
        for (const supplierId of SUPPLIERS) {
          const persona = getPersona(supplierId);
          const capPct = capacities[supplierId] ?? 100;
          const isConstrained = curveballInfo?.supplierId === supplierId;
          const remainingPct = curveballInfo ? Math.max(0, 100 - curveballInfo.fulfilmentPct) : 0;
          const activeBrandCounter = round2BrandCounters[supplierId] ?? brandCounters[supplierId];

          const round2Prompt = isConstrained
            ? `Your available capacity is now ${capPct}% of the order. Submit your revised offer for up to ${capPct}% fulfilment (set fulfilmentPct to ${capPct}) responding to the brand's updated counter-offer with commercial concessions to secure this allocation.`
            : curveballInfo
              ? `Another supplier's capacity is constrained, opening up ${remainingPct}% of remaining order volume (or full 100% award if your terms are compelling). Review the brand's updated counter-offer and submit your revised offer to win this volume.`
              : "Review the brand's counter-offer and submit your revised offer with realistic commercial concessions to win the deal.";

          const revised = await step.run(`round-2-supplier-${supplierId}-agent`, async () =>
            runOrMarkFailed(negotiationId, () =>
              runSupplierTurn({
                supplierId,
                baseline: loaded.baseline,
                currency: loaded.currency,
                round: 2,
                capacityPct: capPct,
                previousOffer: openings[supplierId],
                brandCounter: activeBrandCounter,
                prompt: round2Prompt,
              }),
            ),
          );

          await step.run(`round-2-supplier-${supplierId}-persist`, async () => {
            await appendOffer({
              negotiationId,
              supplierId,
              speaker: "supplier",
              round: 2,
              offer: revised,
              message: revised.message ?? `${persona.name} revised offer`,
            });
          });
        }

        // ── Final deterministic recommendation + grounded explanation ─────
        const finalized = await step.run("finalize-recommendation", async () => {
          const detail = await get(negotiationId);
          if (!detail) throw new Error(`negotiation ${negotiationId} not found during finalization`);

          const latest = latestSupplierOffers(detail.offers);
          const persistedCapacities = detail.supplierCapacities ?? capacities;
          const draft = buildFinalRecommendation({
            negotiationId,
            version: (detail.recommendationVersion ?? 0) + 1,
            baseline: loaded.baseline,
            guidanceNote: loaded.guidanceNote,
            currency: loaded.currency,
            latestOffers: latest,
            supplierCapacities: persistedCapacities,
          });

          const explanation = await explainRecommendation({
            guidanceNote: loaded.guidanceNote,
            recommendation: draft,
          });

          const saved = await saveFinalRecommendation(negotiationId, {
            ...draft,
            reasoning: explanation,
          });

          const awardSummary =
            saved.status === "feasible"
              ? saved.awards.map((a) => `${a.sharePct}% ${a.supplierName}`).join(" + ")
              : `No feasible award (${saved.violations.join(" ")})`;

          await appendMessage({
            negotiationId,
            speaker: "brand",
            body: saved.reasoning,
          });

          await setStatus(negotiationId, "completed");
          await appendMessage({
            negotiationId,
            speaker: "system",
            body:
              saved.status === "feasible"
                ? `Negotiation complete. Final recommendation: ${saved.kind} award (${awardSummary}).`
                : `Negotiation complete with no feasible award. ${saved.violations.join(" ")}`,
          });

          return {
            recommendationId: saved.recommendationId,
            version: saved.version,
            status: saved.status,
            kind: saved.kind,
            awards: saved.awards.map((a) => ({ supplierId: a.supplierId, sharePct: a.sharePct })),
          };
        });

        return { ok: true, negotiationId, status: "completed" as const, recommendation: finalized };
    }),
);
