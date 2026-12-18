import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { ago, api, money, num, useAction, useApi } from "../lib";
import { AgentChip, Badge, Button, Dialog, Page, Stat, Tabs, Td, Table } from "../ui";

type Offer = {
  supplierId: string;
  leadTimeDays: number;
  paymentTerms: string;
  instalments?: { pct: number; when: string }[];
  fulfilmentPct?: number;
  lines: { sku: string; quantity: number; unitPrice: number }[];
  message?: string;
};

type TranscriptEntry = {
  id: string;
  speaker: "brand" | "supplier" | "system";
  supplierId: string | null;
  body: string;
  seq: number;
  createdAt: string;
  offer?: Offer;
};

type OfferScore = {
  supplierId: string;
  metrics: {
    landedCostPerUnit: number;
    leadTimeDays: number;
    quality: number;
    paymentCashImpact: number;
    fulfilmentPct: number;
  };
  total: number;
  eligible: boolean;
  ineligibilityReasons?: string[];
};

type RecommendedAward = {
  supplierId: string;
  supplierName: string;
  sharePct: number;
  leadTimeDays: number;
  paymentTerms: string;
  instalments: { pct: number; when: string }[];
  lines: { sku: string; quantity: number; unitPrice: number; lineTotal: number }[];
  total: number;
};

type FinalRecommendation = {
  recommendationId: string;
  version: number;
  status: "feasible" | "no_feasible_award";
  kind: "single" | "split" | "none";
  currency: string;
  guidanceNote: string;
  interpretedConstraints: { maxLeadTimeDays?: number; maxUpfrontPct?: number; forbidFullUpfront?: boolean };
  softPreferences: string[];
  weights: {
    landedCost: number;
    leadTime: number;
    quality: number;
    paymentCash: number;
    fulfilment: number;
  };
  supplierCapacities: Record<string, number>;
  scores: OfferScore[];
  awards: RecommendedAward[];
  totalCost: number;
  baselineTotalCost: number;
  savingsAmount: number;
  savingsPct: number;
  expectedLeadTimeDays: number | null;
  totalScore: number;
  violations: string[];
  tradeOffs: string[];
  reasoning: string;
  createdAt: string;
};

type NegotiationDetail = {
  id: string;
  status: "pending" | "running" | "completed" | "failed" | "converted";
  guidanceNote: string;
  currency: string;
  createdAt: string;
  updatedAt: string;
  bestOffer: { supplierId: string; total: number; offer: Offer } | null;
  finalRecommendation: FinalRecommendation | null;
  recommendationVersion: number;
  supplierCapacities: Record<string, number>;
  messages: TranscriptEntry[];
  transcriptBySupplier: Record<string, TranscriptEntry[]>;
  /** True only after round 1 while the workflow waits for capacity-changed. */
  awaitingCapacityChange: boolean;
};

const SUPPLIER_LABEL: Record<string, string> = {
  sup_1: "Supplier 1",
  sup_2: "Supplier 2",
  sup_3: "Supplier 3",
};

const STATUS_TONE: Record<NegotiationDetail["status"], "gray" | "blue" | "green" | "red"> = {
  pending: "gray",
  running: "blue",
  completed: "green",
  failed: "red",
  converted: "green",
};

/** Live per-supplier transcript, authoritative final recommendation, and confirmed PO conversion. */
export function NegotiationPage() {
  const { id } = useParams({ from: "/negotiations/$id" });
  const navigate = useNavigate();
  const { data, isLoading, isError } = useApi<NegotiationDetail>(id ? `/negotiations/${id}` : null, {
    refetchInterval: 1_500,
  });

  const capacity = useAction(
    (vars: { supplierId: "sup_1" | "sup_2" | "sup_3"; fulfilmentPct: number }) =>
      api.post(`/negotiations/${id}/capacity`, vars),
  );
  const continueFlow = useAction(() => api.post(`/negotiations/${id}/continue`, {}));

  const suppliers = Object.keys(data?.transcriptBySupplier ?? {}).sort();
  const [tab, setTab] = useState("sup_1");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const active = suppliers.includes(tab) ? tab : (suppliers[0] ?? "sup_1");
  const entries = data?.transcriptBySupplier[active] ?? [];
  const systemMessages = (data?.messages ?? []).filter((m) => m.speaker === "system");

  /** Stable across double-clicks so the Idempotency-Key actually dedupes. */
  const convertKey = useRef<string | null>(null);
  const convert = useAction(
    () => {
      convertKey.current ??= crypto.randomUUID();
      return api.post<{ purchaseOrders: { id: string }[] }>(
        `/negotiations/${id}/purchase-orders`,
        {
          recommendationId: data?.finalRecommendation?.recommendationId,
          recommendationVersion: data?.recommendationVersion,
        },
        { headers: { "Idempotency-Key": convertKey.current } },
      );
    },
    (r) => {
      setConfirmOpen(false);
      const first = r.purchaseOrders[0];
      if (first) void navigate({ to: "/purchase-orders/$id", params: { id: first.id } });
      else void navigate({ to: "/purchase-orders" });
    },
  );

  if (isLoading && !data) {
    return (
      <Page title="Negotiation">
        <p className="text-[13px] text-muted">Loading transcript…</p>
      </Page>
    );
  }
  if (isError || !data) {
    return (
      <Page title="Negotiation">
        <p className="text-[13px] text-muted">Negotiation not found.</p>
        <Link to="/negotiations" className="mt-3 inline-block text-[13px] text-brand hover:underline">
          Back to negotiations
        </Link>
      </Page>
    );
  }

  const currency = data.finalRecommendation?.currency ?? data.currency ?? "USD";
  const lowest = data.bestOffer;
  const rec = data.finalRecommendation;
  const feasible = rec?.status === "feasible" && rec.awards.length > 0;
  const canConvert = data.status === "completed" && feasible;
  const converted = data.status === "converted";
  const canCurveball = data.awaitingCapacityChange === true;
  const constrainedCaps = Object.entries(data.supplierCapacities ?? {}).filter(([, cap]) => cap < 100);

  return (
    <Page
      title={
        <span className="flex items-center gap-2">
          Negotiation
          <Badge tone={STATUS_TONE[data.status]}>{data.status}</Badge>
          {rec?.status === "no_feasible_award" ? <Badge tone="red">No feasible award</Badge> : null}
        </span>
      }
      kicker={data.id}
      actions={
        <div className="flex items-center gap-3">
          {data.status === "completed" ? (
            <Button
              variant="primary"
              disabled={!canConvert || convert.isPending}
              title={
                !feasible
                  ? "No feasible recommendation: resolve hard constraints before issuing a PO"
                  : "Review terms and convert to Purchase Order"
              }
              onClick={() => setConfirmOpen(true)}
            >
              {convert.isPending ? "Converting…" : "Convert to PO"}
            </Button>
          ) : null}
          {converted ? (
            <Link to="/purchase-orders" className="text-[13px] font-medium text-brand hover:underline">
              View issued purchase orders →
            </Link>
          ) : null}
          <Link to="/negotiations" className="text-[13px] text-muted hover:text-ink">
            All negotiations
          </Link>
        </div>
      }
    >
      {data.guidanceNote ? (
        <div className="mb-4 rounded-lg border border-edge bg-black/[0.02] px-4 py-2.5 text-[13px] text-ink">
          <span className="font-medium text-muted">Buyer guidance: </span>
          {data.guidanceNote}
        </div>
      ) : null}

      <div className="mb-6 grid gap-3 sm:grid-cols-3">
        {rec && rec.status === "feasible" ? (
          <Stat
            label={converted ? "Approved Purchase Order(s)" : "Final Recommendation"}
            value={money(rec.totalCost, currency, 2)}
            sub={rec.awards.map((a) => `${a.supplierName} (${a.sharePct}%)`).join(" + ") + (rec.expectedLeadTimeDays ? ` · ${rec.expectedLeadTimeDays}d` : "")}
            tone="green"
          />
        ) : rec && rec.status === "no_feasible_award" ? (
          <Stat
            label="Final Recommendation"
            value="No feasible award"
            sub="Hard constraints cannot be satisfied — PO blocked"
            tone="red"
          />
        ) : (
          <Stat
            label="Lowest current offer"
            value={lowest ? money(lowest.total, currency, 2) : "—"}
            sub={
              lowest
                ? `${SUPPLIER_LABEL[lowest.supplierId] ?? lowest.supplierId} · ${lowest.offer.leadTimeDays}d · ${lowest.offer.paymentTerms} (price-only while running)`
                : "Waiting for supplier offers"
            }
          />
        )}
        <Stat
          label="Updated"
          value={ago(data.updatedAt)}
          sub={
            data.status === "running" || data.status === "pending"
              ? "Live — polling transcript"
              : rec
                ? `Recommendation v${rec.version} · ${currency}`
                : currency
          }
        />
        <Stat
          label="Suppliers & capacity"
          value={
            constrainedCaps.length > 0
              ? constrainedCaps.map(([id, cap]) => `${SUPPLIER_LABEL[id] ?? id}: ${cap}%`).join(", ")
              : `${suppliers.length || 3} partners (100%)`
          }
          sub={constrainedCaps.length > 0 ? "Capacity curveball active" : "Bilateral negotiation tabs below"}
        />
      </div>

      {canCurveball ? (
        <div
          className="mb-6 flex flex-wrap items-center gap-3 rounded-lg border border-amber-300 bg-amber-50/70 px-4 py-3"
          data-testid="curveball-panel"
        >
          <button
            type="button"
            disabled={capacity.isPending || continueFlow.isPending}
            onClick={() => capacity.mutate({ supplierId: "sup_2", fulfilmentPct: 60 })}
            className="rounded-md border border-amber-400 bg-white px-3 py-1.5 text-[13px] font-medium text-ink shadow-xs hover:bg-amber-50 disabled:opacity-50"
          >
            {capacity.isPending ? "Re-evaluating…" : "Supplier 2 can only fulfill 60%. Re-evaluate"}
          </button>
          <button
            type="button"
            disabled={capacity.isPending || continueFlow.isPending}
            onClick={() => continueFlow.mutate()}
            className="rounded-md border border-edge bg-white px-3 py-1.5 text-[13px] font-medium text-ink shadow-xs hover:bg-black/[0.03] disabled:opacity-50"
          >
            {continueFlow.isPending ? "Continuing…" : "Continue without capacity changes"}
          </button>
          <span className="text-[12.5px] text-amber-900">
            Round 1 bilateral offers are complete. Apply the capacity curveball or continue directly to Round 2 without waiting.
          </span>
        </div>
      ) : null}

      {rec ? (
        <section
          className={`mb-6 rounded-xl border p-5 ${
            rec.status === "no_feasible_award"
              ? "border-red-300 bg-red-50/50"
              : "border-emerald-200 bg-emerald-50/30"
          }`}
          data-testid="final-recommendation"
        >
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h2 className="text-[15px] font-semibold text-ink">Final Recommendation</h2>
              {rec.status === "feasible" ? (
                <Badge tone="green">{rec.kind === "split" ? "Split award" : "Sole award"}</Badge>
              ) : (
                <Badge tone="red">No feasible award</Badge>
              )}
              {constrainedCaps.length > 0 ? <Badge tone="amber">Capacity constrained</Badge> : null}
            </div>
            <span className="font-mono text-[11.5px] text-muted">
              v{rec.version} · {rec.recommendationId.slice(0, 8)}
            </span>
          </div>

          {rec.status === "no_feasible_award" ? (
            <div className="mb-4 rounded-lg border border-red-200 bg-white p-3.5">
              <div className="mb-1 text-[13px] font-medium text-red-700">
                Purchase Order conversion is blocked
              </div>
              <ul className="list-disc space-y-1 pl-5 text-[13px] text-red-800">
                {rec.violations.map((v, idx) => (
                  <li key={idx}>{v}</li>
                ))}
              </ul>
            </div>
          ) : (
            <div className="mb-4 grid gap-3 sm:grid-cols-3">
              {rec.awards.map((award) => (
                <div
                  key={award.supplierId}
                  className="rounded-lg border border-edge bg-white p-3.5"
                  data-testid={`award-card-${award.supplierId}`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-[13.5px] font-semibold text-ink">{award.supplierName}</span>
                    <Badge tone="green">{award.sharePct}% share</Badge>
                  </div>
                  <div className="mt-1.5 text-[18px] font-semibold text-ink">
                    {money(award.total, currency, 2)}
                  </div>
                  <div className="mt-1 text-[12px] text-muted">
                    {award.leadTimeDays} days lead time · {award.paymentTerms}
                  </div>
                  <div className="mt-0.5 text-[12px] text-muted">
                    {award.lines.length} SKU{award.lines.length === 1 ? "" : "s"} ·{" "}
                    {num(award.lines.reduce((s, l) => s + l.quantity, 0))} total units
                  </div>
                </div>
              ))}
              <div className="rounded-lg border border-edge bg-white p-3.5">
                <div className="text-[12px] font-medium text-muted">Vs. Net Baseline Quotation</div>
                <div className="mt-1 text-[16px] font-semibold text-ink">
                  {money(rec.baselineTotalCost, currency, 2)} → {money(rec.totalCost, currency, 2)}
                </div>
                <div className="mt-1 text-[12px] text-muted">
                  {rec.savingsAmount >= 0
                    ? `Savings: ${money(rec.savingsAmount, currency, 2)} (${rec.savingsPct.toFixed(1)}%)`
                    : `Premium: +${money(Math.abs(rec.savingsAmount), currency, 2)} (+${Math.abs(rec.savingsPct).toFixed(1)}%)`}
                </div>
                <div className="mt-0.5 text-[12px] text-muted">
                  Package score: {rec.totalScore.toFixed(3)} · Full-order lead: {rec.expectedLeadTimeDays ?? "—"}d
                </div>
              </div>
            </div>
          )}

          <div className="mb-4 rounded-lg border border-edge bg-white p-4" data-testid="recommendation-reasoning">
            <div className="mb-1.5 text-[12.5px] font-semibold text-ink">Decision Explanation & Trade-offs</div>
            <p className="text-[13px] leading-relaxed text-ink">{rec.reasoning}</p>
            {rec.tradeOffs.length > 0 ? (
              <ul className="mt-2.5 list-disc space-y-1 pl-5 text-[12.5px] text-muted">
                {rec.tradeOffs.map((t, i) => (
                  <li key={i}>{t}</li>
                ))}
              </ul>
            ) : null}
            <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 border-t border-line pt-2.5 text-[11.5px] text-muted">
              <span>Weights:</span>
              <span>Cost {(rec.weights.landedCost * 100).toFixed(0)}%</span>
              <span>Lead time {(rec.weights.leadTime * 100).toFixed(0)}%</span>
              <span>Quality {(rec.weights.quality * 100).toFixed(0)}%</span>
              <span>Payment {(rec.weights.paymentCash * 100).toFixed(0)}%</span>
              <span>Fulfilment {(rec.weights.fulfilment * 100).toFixed(0)}%</span>
              {rec.interpretedConstraints.maxLeadTimeDays != null ? (
                <span className="font-medium text-amber-800">
                  Max deadline: {rec.interpretedConstraints.maxLeadTimeDays}d
                </span>
              ) : null}
              {rec.interpretedConstraints.maxUpfrontPct != null ? (
                <span className="font-medium text-amber-800">
                  Max upfront: {rec.interpretedConstraints.maxUpfrontPct}%
                </span>
              ) : rec.interpretedConstraints.forbidFullUpfront ? (
                <span className="font-medium text-amber-800">No 100% upfront</span>
              ) : null}
            </div>
          </div>

          {rec.scores.length > 0 ? (
            <div className="mb-4 overflow-x-auto rounded-lg border border-edge bg-white">
              <div className="border-b border-line px-4 py-2 text-[12.5px] font-medium text-ink">
                Supplier Comparison (Deterministic Multi-Criteria Scoring)
              </div>
              <Table head={["Supplier", "Score", "Landed / unit", "Lead time", "Quality", "Capacity", "Eligibility", "Awarded"]}>
                {rec.scores.map((s) => {
                  const awarded = rec.awards.find((a) => a.supplierId === s.supplierId);
                  return (
                    <tr key={s.supplierId}>
                      <Td className="font-medium">{SUPPLIER_LABEL[s.supplierId] ?? s.supplierId}</Td>
                      <Td className="num font-mono">{s.total.toFixed(3)}</Td>
                      <Td className="num">{money(s.metrics.landedCostPerUnit, currency, 2)}</Td>
                      <Td className="num">{s.metrics.leadTimeDays} days</Td>
                      <Td className="num">{s.metrics.quality.toFixed(1)}</Td>
                      <Td className="num">{s.metrics.fulfilmentPct}%</Td>
                      <Td>
                        <Badge tone={s.eligible ? "green" : "red"}>{s.eligible ? "eligible" : "ineligible"}</Badge>
                        {!s.eligible && s.ineligibilityReasons?.length ? (
                          <div className="mt-0.5 max-w-[240px] text-[11px] text-red-700">
                            {s.ineligibilityReasons.join(" ")}
                          </div>
                        ) : null}
                      </Td>
                      <Td className="num">
                        {awarded ? <Badge tone="green">{awarded.sharePct}%</Badge> : <span className="text-muted">—</span>}
                      </Td>
                    </tr>
                  );
                })}
              </Table>
            </div>
          ) : null}

          {rec.awards.length > 0 ? (
            <div className="overflow-x-auto rounded-lg border border-edge bg-white">
              <div className="border-b border-line px-4 py-2 text-[12.5px] font-medium text-ink">
                Recommended Allocation by SKU (exact quantities that will be issued as POs)
              </div>
              <Table head={["Supplier", "SKU", "Allocated Qty", "Agreed Unit Price", "Line Total"]}>
                {rec.awards.flatMap((award) =>
                  award.lines.map((line) => (
                    <tr key={`${award.supplierId}-${line.sku}`}>
                      <Td className="font-medium">
                        {award.supplierName} ({award.sharePct}%)
                      </Td>
                      <Td className="font-mono text-[12.5px]">{line.sku}</Td>
                      <Td className="num">{num(line.quantity)}</Td>
                      <Td className="num">{money(line.unitPrice, currency, 2)}</Td>
                      <Td className="num">{money(line.lineTotal, currency, 2)}</Td>
                    </tr>
                  )),
                )}
              </Table>
            </div>
          ) : null}
        </section>
      ) : lowest?.offer ? (
        <div className="mb-6 overflow-x-auto">
          <div className="mb-2 text-[13px] font-medium">
            Lowest current offer lines{" "}
            <span className="text-[12px] font-normal text-muted">
              ({SUPPLIER_LABEL[lowest.supplierId] ?? lowest.supplierId} — price-only preview until scoring finishes)
            </span>
          </div>
          <Table head={["SKU", "Qty", "Unit price", "Line total"]}>
            {lowest.offer.lines.map((l) => (
              <tr key={l.sku}>
                <Td className="font-medium">{l.sku}</Td>
                <Td className="num">{num(l.quantity)}</Td>
                <Td className="num">{money(l.unitPrice, currency, 2)}</Td>
                <Td className="num">{money(l.unitPrice * l.quantity, currency, 2)}</Td>
              </tr>
            ))}
          </Table>
        </div>
      ) : null}

      {systemMessages.length > 0 ? (
        <div className="mb-6">
          <div className="mb-2 text-[13px] font-medium">Negotiation timeline & curveball events</div>
          <ul className="space-y-2">
            {systemMessages.map((e) => (
              <li key={e.id} className="rounded-lg border border-line px-4 py-3">
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="text-[12px] font-medium text-muted">System</span>
                  <span className="text-[11px] text-muted">{ago(e.createdAt)}</span>
                </div>
                <p className="text-[13px] text-ink">{e.body}</p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="mb-2 text-[13px] font-medium">Bilateral supplier transcripts</div>
      {suppliers.length === 0 ? (
        <p className="text-[13px] text-muted">
          No supplier turns yet{data.status === "running" ? " — waiting for the first agent step…" : "."}
        </p>
      ) : (
        <Tabs
          value={active}
          onValueChange={setTab}
          items={suppliers.map((s) => ({
            value: s,
            label: SUPPLIER_LABEL[s] ?? s,
            count: data.transcriptBySupplier[s]?.length,
          }))}
        >
          <ul className="mt-4 space-y-3">
            {entries.map((e) => (
              <li key={e.id} className="rounded-lg border border-line px-4 py-3">
                <div className="mb-1 flex items-center justify-between gap-2">
                  {e.speaker === "brand" ? (
                    <AgentChip name="Brand Agent" />
                  ) : e.speaker === "supplier" ? (
                    <AgentChip name={SUPPLIER_LABEL[e.supplierId ?? ""] ?? "Supplier"} />
                  ) : (
                    <span className="text-[12px] font-medium text-muted">System</span>
                  )}
                  <span className="text-[11px] text-muted">{ago(e.createdAt)}</span>
                </div>
                <p className="text-[13px] text-ink">{e.body}</p>
                {e.offer ? (
                  <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[12px] text-muted">
                    <span>{e.offer.leadTimeDays} days</span>
                    <span>· {e.offer.paymentTerms}</span>
                    {e.offer.fulfilmentPct != null && e.offer.fulfilmentPct < 100 ? (
                      <span className="font-medium text-amber-800">· {e.offer.fulfilmentPct}% capacity</span>
                    ) : null}
                    <span>
                      · full-order value{" "}
                      {money(
                        e.offer.lines.reduce((s, l) => s + l.unitPrice * l.quantity, 0),
                        currency,
                        2,
                      )}
                    </span>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </Tabs>
      )}

      <Dialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!convert.isPending) setConfirmOpen(open);
        }}
        title="Confirm Purchase Order Issuance"
        description="Review the exact commercial commitment below. Confirming will issue binding Purchase Order(s) with these snapshotted terms."
      >
        {rec && rec.status === "feasible" ? (
          <div className="mt-4 space-y-3" data-testid="po-confirm-dialog">
            <div className="space-y-2">
              {rec.awards.map((award) => (
                <div key={award.supplierId} className="rounded-lg border border-line bg-black/[0.02] p-3 text-[12.5px]">
                  <div className="flex items-center justify-between font-medium text-ink">
                    <span>
                      {award.supplierName} ({award.sharePct}% share)
                    </span>
                    <span>{money(award.total, currency, 2)}</span>
                  </div>
                  <div className="mt-1 text-muted">
                    {award.lines.length} SKUs · {num(award.lines.reduce((s, l) => s + l.quantity, 0))} units ·{" "}
                    {award.leadTimeDays} days lead time · {award.paymentTerms}
                  </div>
                </div>
              ))}
            </div>
            <div className="flex items-center justify-between border-t border-line pt-2.5 text-[13px] font-semibold text-ink">
              <span>Total commitment ({currency})</span>
              <span>{money(rec.totalCost, currency, 2)}</span>
            </div>
            <p className="text-[12px] text-muted">
              Expected full-order lead time: {rec.expectedLeadTimeDays ?? "—"} days. This action is idempotent and transactional.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <Button disabled={convert.isPending} onClick={() => setConfirmOpen(false)}>
                Cancel
              </Button>
              <Button variant="primary" disabled={convert.isPending} onClick={() => convert.mutate()}>
                {convert.isPending ? "Issuing PO…" : "Confirm & Issue PO"}
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </Page>
  );
}
