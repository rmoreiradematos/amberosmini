import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { api, money, num, useAction, useApi } from "../lib";
import { Badge, Button, Page, Table, Td, type Tone } from "../ui";

type Tier = { minQty: number; unitPrice: number; discountPct?: number; discountIncluded?: boolean; missingQty?: boolean };
type Issue = {
  kind: string;
  message: string;
  sheet?: string;
  cell?: string;
  field?: string;
  severity?: "blocking" | "warning";
  acknowledged?: boolean;
  acknowledgeable?: boolean;
};
type Match = { status: "exact" | "corrected" | "ambiguous" | "unmatched"; sku?: string; candidates: string[]; reason: string };
type Line = {
  id: string;
  rawSku: string;
  description?: string;
  match: Match;
  tiers: Tier[];
  excluded: boolean;
  duplicateCanonicalSku?: boolean;
};
type Terms = { payment?: string; leadTimeDays?: number };
type ScoreWeights = {
  landedCost: number;
  leadTime: number;
  quality: number;
  paymentCash: number;
  fulfilment: number;
};
type Guidance = {
  weights: ScoreWeights;
  constraints: { maxLeadTimeDays?: number; maxUpfrontPct?: number; forbidFullUpfront?: boolean };
  softPreferences?: string[];
  warnings?: string[];
};
type QuantityAsk =
  | { kind: "none"; prompt: "" }
  | {
      kind: "order-tier";
      prompt: string;
      options: { minQty: number; unitPrice: number }[];
      exceptions: { sku: string; minQty: number; unitPrice: number }[];
    }
  | {
      kind: "per-line";
      prompt: string;
      sample: { sku: string; description?: string; lower: Tier; upper: Tier }[];
    };
type QuantityDecision =
  | { kind: "order-tier"; minQty: number; reading: string; source: string; confirmedAt: string }
  | { kind: "per-line"; bound: "lower" | "upper"; reading: string; source: string; confirmedAt: string };
type QuantityReading = {
  needsConfirm: true;
  reading: string;
  proposal: { kind: "order-tier"; minQty: number; reading: string } | { kind: "per-line"; bound: "lower" | "upper"; reading: string };
};
type Quotation = {
  id: string;
  fileName: string;
  supplier?: string;
  currency: string;
  terms: Terms;
  guidanceNote: string;
  guidance?: Guidance;
  lines: Line[];
  issues: Issue[];
  blockingIssues?: Issue[];
  readyToNegotiate: boolean;
  quantityAsk: QuantityAsk;
  quantityDecision: QuantityDecision | null;
  createdAt: string;
};

const WEIGHT_LABELS: { key: keyof ScoreWeights; label: string }[] = [
  { key: "landedCost", label: "Landed cost" },
  { key: "leadTime", label: "Lead time" },
  { key: "quality", label: "Quality" },
  { key: "paymentCash", label: "Payment cash" },
  { key: "fulfilment", label: "Fulfilment" },
];

function formatWeightPct(n: number) {
  return `${Math.round(n * 1000) / 10}%`;
}

const MATCH_TONE: Record<Match["status"], Tone> = {
  exact: "green",
  corrected: "blue",
  ambiguous: "amber",
  unmatched: "red",
};

function formatTiers(tiers: Tier[], currency: string) {
  if (!tiers.length) return "—";
  return tiers
    .map((t) => {
      const price = money(t.unitPrice, currency, 2);
      if (t.discountPct != null && t.discountPct > 0 && !t.discountIncluded) {
        const net = money(t.unitPrice * (1 - t.discountPct / 100), currency, 2);
        return `≥${num(t.minQty)} → ${price} (−${t.discountPct}% → ${net} net)`;
      }
      const disc = t.discountPct != null && t.discountPct > 0 ? ` (${t.discountPct}% incl.)` : "";
      return `≥${num(t.minQty)} → ${price}${disc}`;
    })
    .join(" · ");
}

function formatTerms(terms: Terms) {
  const parts: string[] = [];
  if (terms.payment) parts.push(terms.payment);
  if (terms.leadTimeDays != null) parts.push(`${terms.leadTimeDays} days lead time`);
  return parts.length ? parts.join(" · ") : "No terms in the file";
}

/** Review parsed lines, resolve ambiguous SKUs, exclude unmatched ones, add guidance, start negotiation. */
export function QuotationPage() {
  const { id } = useParams({ from: "/quotations/$id" });
  const nav = useNavigate();
  const { data: q, isLoading, isError } = useApi<Quotation>(id ? `/quotations/${id}` : null);
  const [note, setNote] = useState("");
  const [reply, setReply] = useState("");
  const [pending, setPending] = useState<QuantityReading | null>(null);
  const [prompt, setPrompt] = useState("");
  const [lineQtyDrafts, setLineQtyDrafts] = useState<Record<string, string>>({});

  useEffect(() => {
    if (q) setNote(q.guidanceNote);
  }, [q?.id, q?.guidanceNote]);

  useEffect(() => {
    if (!id || !q || q.quantityAsk.kind === "none") return;
    setPrompt(q.quantityAsk.prompt);
    let cancel = false;
    void api
      .post<{ prompt: string }>(`/quotations/${id}/quantity-voice`)
      .then((r) => {
        if (!cancel && r.prompt) setPrompt(r.prompt);
      })
      .catch(() => {});
    return () => {
      cancel = true;
    };
  }, [id, q?.id, q?.quantityAsk.kind, q?.quantityAsk.prompt]);

  const saveGuidance = useAction((guidanceNote: string) => api.patch<Quotation>(`/quotations/${id}`, { guidanceNote }));
  const resolve = useAction(({ lineId, sku }: { lineId: string; sku: string }) =>
    api.post<Quotation>(`/quotations/${id}/lines/${lineId}/resolve`, { sku }),
  );
  const exclude = useAction((lineId: string) => api.post<Quotation>(`/quotations/${id}/lines/${lineId}/exclude`));
  const acknowledgeIssue = useAction((kind: string) =>
    api.post<Quotation>(`/quotations/${id}/issues/acknowledge`, { kind }),
  );
  const setLineQty = useAction(({ lineId, quantity }: { lineId: string; quantity: number }) =>
    api.patch<Quotation>(`/quotations/${id}/lines/${lineId}/quantity`, { quantity }),
  );
  const confirmQty = useAction(
    (body: Record<string, unknown>) => api.post<Quotation | QuantityReading>(`/quotations/${id}/quantity`, body),
    (r) => {
      if ("needsConfirm" in r) setPending(r);
      else setPending(null);
    },
  );
  const quantityOpen = q?.quantityAsk.kind !== "none" && !q?.quantityDecision;

  /**
   * Always persist the current guidance note before/with start-negotiation so
   * clicking "Start negotiation" straight from the textarea never races onBlur.
   */
  const start = useAction(
    async () => {
      if (q && note !== q.guidanceNote) {
        await api.patch<Quotation>(`/quotations/${id}`, { guidanceNote: note });
      }
      return api.post<{ ok: boolean; negotiationId: string }>(`/quotations/${id}/start-negotiation`, {
        guidanceNote: note,
      });
    },
    (r) => void nav({ to: "/negotiations/$id", params: { id: r.negotiationId } }),
  );

  if (isLoading) {
    return (
      <Page title="Quotation">
        <p className="text-[13px] text-muted">Loading…</p>
      </Page>
    );
  }
  if (isError || !q) {
    return (
      <Page title="Quotation">
        <p className="text-[13px] text-muted">
          Quotation not found.{" "}
          <Link to="/" className="underline">
            Back to list
          </Link>
        </p>
      </Page>
    );
  }

  const blocking = q.lines.filter(
    (l) =>
      !l.excluded &&
      (l.match.status === "ambiguous" ||
        l.match.status === "unmatched" ||
        l.duplicateCanonicalSku ||
        l.tiers.some((t) => t.missingQty)),
  );
  const unresolvedBlockingIssues = q.blockingIssues ?? q.issues.filter((i) => i.severity === "blocking" && !i.acknowledged);
  const warningIssues = q.issues.filter((i) => i.severity !== "blocking" || i.acknowledged);

  return (
    <Page
      title={q.fileName}
      kicker={q.supplier ?? "Unknown supplier"}
      actions={
        <Button
          variant="primary"
          disabled={!q.readyToNegotiate || quantityOpen || start.isPending}
          title={
            !q.readyToNegotiate
              ? "Resolve blocking lines and parser issues first"
              : quantityOpen
                ? "Confirm the purchase quantity first"
                : "Start negotiation"
          }
          onClick={() => start.mutate()}
        >
          {start.isPending ? "Starting…" : "Start negotiation"}
        </Button>
      }
    >
      <div className="mb-5 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[13px] text-muted">
        <Link to="/" className="hover:text-ink hover:underline">
          ← Quotations
        </Link>
        <span>{q.supplier ?? "Unknown supplier"}</span>
        <Badge tone="gray">{q.currency}</Badge>
        <span>{formatTerms(q.terms)}</span>
        {!q.readyToNegotiate && (
          <Badge tone="amber" dot>
            {blocking.length + unresolvedBlockingIssues.length} item
            {blocking.length + unresolvedBlockingIssues.length === 1 ? "" : "s"} need review
          </Badge>
        )}
      </div>

      {unresolvedBlockingIssues.length > 0 && (
        <div className="mb-4 rounded-lg border border-red-300 bg-red-50/60 px-4 py-3" data-testid="blocking-issues">
          <div className="mb-1.5 text-[12.5px] font-semibold text-red-800">
            Blocking commercial issues (resolve or acknowledge before negotiating)
          </div>
          <ul className="space-y-2 text-[13px] text-ink">
            {unresolvedBlockingIssues.map((issue, i) => (
              <li key={`${issue.kind}-${i}`} className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  <Badge tone="red">{issue.kind}</Badge> {issue.message}
                </span>
                {issue.acknowledgeable && (
                  <Button
                    size="sm"
                    disabled={acknowledgeIssue.isPending}
                    onClick={() => acknowledgeIssue.mutate(issue.kind)}
                  >
                    Acknowledge {issue.kind}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {warningIssues.length > 0 && (
        <div className="mb-5 rounded-lg border border-st-progress/30 bg-st-progress-bg/40 px-4 py-3">
          <div className="mb-1.5 text-[12.5px] font-medium text-st-progress">Parser notices & warnings</div>
          <ul className="space-y-1 text-[13px] text-ink">
            {warningIssues.map((issue, i) => (
              <li key={`${issue.kind}-${i}`}>
                <span className="font-mono text-[12px] text-muted">{issue.kind}</span>
                {issue.acknowledged ? <span className="ml-1 text-[11px] text-emerald-700">(acknowledged)</span> : null} —{" "}
                {issue.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {q.quantityAsk.kind !== "none" && (
        <div className="mb-6 rounded-lg border border-edge px-4 py-3" data-testid="quantity-ask">
          <div className="mb-1.5 text-[12.5px] font-medium text-ink">Quantity to negotiate</div>
          <p className="max-w-[720px] text-[13px] text-ink">{prompt || q.quantityAsk.prompt}</p>
          {q.quantityDecision ? (
            <p className="mt-2 text-[13px] text-muted" data-testid="quantity-confirmed">
              {q.quantityDecision.reading} Recorded {q.quantityDecision.confirmedAt.slice(0, 16).replace("T", " ")} UTC
              {q.quantityDecision.source === "text" ? " from a written reply." : "."}
            </p>
          ) : (
            <div className="mt-3 flex flex-wrap gap-2">
              {q.quantityAsk.kind === "order-tier" &&
                q.quantityAsk.options.map((o) => (
                  <Button
                    key={o.minQty}
                    size="sm"
                    variant="primary"
                    disabled={confirmQty.isPending}
                    onClick={() => confirmQty.mutate({ kind: "order-tier", minQty: o.minQty, source: "option" })}
                  >
                    Negotiate at {num(o.minQty)}
                  </Button>
                ))}
              {q.quantityAsk.kind === "per-line" && (
                <>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={confirmQty.isPending}
                    onClick={() => confirmQty.mutate({ kind: "per-line", bound: "lower", source: "option" })}
                  >
                    Each SKU at its lower breakpoint
                  </Button>
                  <Button
                    size="sm"
                    disabled={confirmQty.isPending}
                    onClick={() => confirmQty.mutate({ kind: "per-line", bound: "upper", source: "option" })}
                  >
                    Each SKU at its upper breakpoint
                  </Button>
                </>
              )}
            </div>
          )}
          {q.quantityAsk.kind === "order-tier" && q.quantityAsk.exceptions.length > 0 && (
            <p className="mt-2 text-[12px] text-muted">
              Stays on its only breakpoint: {q.quantityAsk.exceptions.map((e) => `${e.sku} (${num(e.minQty)})`).join(", ")}
            </p>
          )}
          {!q.quantityDecision && (
            <>
              <div className="mt-3 flex flex-wrap items-end gap-2">
                <label className="block min-w-[240px] flex-1">
                  <div className="mb-1 text-[12px] text-muted">Or describe the volume</div>
                  <input
                    value={reply}
                    onChange={(e) => setReply(e.target.value)}
                    placeholder="e.g. go with the cheaper one"
                    className="h-8 w-full rounded-md border border-edge bg-white px-2 text-[13px] outline-none focus:border-ink/40"
                  />
                </label>
                <Button size="sm" disabled={!reply.trim() || confirmQty.isPending} onClick={() => confirmQty.mutate({ kind: "text", text: reply })}>
                  Read this reply
                </Button>
              </div>
              {pending && (
                <div className="mt-3 rounded-md border border-st-progress/30 bg-st-progress-bg/40 px-3 py-2" data-testid="quantity-reading">
                  <p className="text-[13px] text-ink">{pending.reading}</p>
                  <Button
                    size="sm"
                    variant="primary"
                    className="mt-2"
                    disabled={confirmQty.isPending}
                    onClick={() => confirmQty.mutate({ ...pending.proposal, source: "text", confirm: true })}
                  >
                    Confirm this reading
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      <label className="mb-6 block">
        <div className="mb-1.5 text-[12.5px] font-medium text-muted">Guidance for negotiation</div>
        <textarea
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onBlur={() => {
            if (note !== q.guidanceNote) saveGuidance.mutate(note);
          }}
          rows={3}
          placeholder='e.g. "Prioritize quality and lead time over cost, with a maximum delivery deadline of 30 days."'
          className="w-full resize-y rounded-lg border border-edge bg-white px-3 py-2 text-[13px] outline-none focus:border-ink/40"
        />
        <div className="mt-1 flex items-center justify-between gap-2 text-[12px] text-muted">
          <span>
            {saveGuidance.isPending
              ? "Saving…"
              : note !== q.guidanceNote
                ? "Unsaved edits will be saved automatically on blur or when starting negotiation."
                : "Saved."}
          </span>
          {note !== q.guidanceNote && (
            <Button size="sm" onClick={() => saveGuidance.mutate(note)} disabled={saveGuidance.isPending}>
              Save guidance
            </Button>
          )}
        </div>
        {q.guidance && (
          <div className="mt-3 rounded-lg border border-edge bg-black/[0.02] px-3 py-2.5" data-testid="guidance-weights">
            <div className="mb-1.5 text-[12px] font-medium text-muted">Score weights from this note</div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12.5px] text-ink">
              {WEIGHT_LABELS.map(({ key, label }) => (
                <span key={key}>
                  {label} <span className="font-mono text-muted">{formatWeightPct(q.guidance!.weights[key])}</span>
                </span>
              ))}
            </div>
            {q.guidance.constraints.maxLeadTimeDays != null && (
              <div className="mt-1.5 text-[12px] font-medium text-amber-800">
                Hard constraint: max lead time {q.guidance.constraints.maxLeadTimeDays} days (never silently relaxed)
              </div>
            )}
            {q.guidance.constraints.maxUpfrontPct != null ? (
              <div className="mt-1 text-[12px] font-medium text-amber-800">
                Hard constraint: max {q.guidance.constraints.maxUpfrontPct}% upfront payment (never silently relaxed)
              </div>
            ) : q.guidance.constraints.forbidFullUpfront ? (
              <div className="mt-1 text-[12px] font-medium text-amber-800">
                Hard constraint: 100% upfront payment excluded
              </div>
            ) : null}
            {q.guidance.warnings && q.guidance.warnings.length > 0 && (
              <div className="mt-1.5 space-y-0.5 text-[12px] text-red-700" data-testid="guidance-warnings">
                {q.guidance.warnings.map((w, idx) => (
                  <div key={idx}>Review guidance: {w}</div>
                ))}
              </div>
            )}
          </div>
        )}
      </label>

      <Table head={["Raw SKU", "Matched", "Status", "Tiers (net after discount)", "Action"]}>
        {q.lines.map((line) => (
          <tr key={line.id} className={line.excluded ? "opacity-50" : undefined}>
            <Td className="font-mono text-[12.5px]">
              <div>{line.rawSku}</div>
              {line.description && <div className="mt-0.5 max-w-[220px] truncate text-[12px] font-sans text-muted">{line.description}</div>}
            </Td>
            <Td className="font-mono text-[12.5px]">{line.excluded ? "—" : (line.match.sku ?? "—")}</Td>
            <Td>
              <Badge tone={line.excluded ? "gray" : MATCH_TONE[line.match.status]} dot>
                {line.excluded ? "excluded" : line.match.status}
              </Badge>
              <div className="mt-1 max-w-[280px] text-[11.5px] text-muted">{line.match.reason}</div>
            </Td>
            <Td className="max-w-[340px] text-[12px] text-muted">{formatTiers(line.tiers, q.currency)}</Td>
            <Td>
              {line.match.status === "ambiguous" && !line.excluded && (
                <select
                  aria-label={`Resolve ${line.rawSku}`}
                  defaultValue=""
                  disabled={resolve.isPending}
                  className="h-8 max-w-[200px] rounded-md border border-edge bg-white px-2 text-[12.5px]"
                  onChange={(e) => {
                    const sku = e.target.value;
                    if (sku) resolve.mutate({ lineId: line.id, sku });
                  }}
                >
                  <option value="" disabled>
                    Pick SKU…
                  </option>
                  {line.match.candidates.map((sku) => (
                    <option key={sku} value={sku}>
                      {sku}
                    </option>
                  ))}
                </select>
              )}
              {(line.match.status === "unmatched" || line.duplicateCanonicalSku) && !line.excluded && (
                <Button size="sm" disabled={exclude.isPending} onClick={() => exclude.mutate(line.id)}>
                  {line.duplicateCanonicalSku ? "Exclude duplicate" : "Exclude"}
                </Button>
              )}
              {!line.excluded && line.tiers.some((t) => t.missingQty) && (
                <div className="mt-1.5 flex items-center gap-1.5">
                  <input
                    type="number"
                    min={1}
                    step={1}
                    aria-label={`Confirm quantity for ${line.rawSku}`}
                    placeholder="Qty"
                    value={lineQtyDrafts[line.id] ?? ""}
                    onChange={(e) => setLineQtyDrafts((prev) => ({ ...prev, [line.id]: e.target.value }))}
                    className="h-7 w-20 rounded border border-edge bg-white px-2 text-[12px]"
                  />
                  <Button
                    size="sm"
                    disabled={setLineQty.isPending || !(Number(lineQtyDrafts[line.id]) > 0)}
                    onClick={() => {
                      const val = Math.round(Number(lineQtyDrafts[line.id]));
                      if (val > 0) setLineQty.mutate({ lineId: line.id, quantity: val });
                    }}
                  >
                    Set qty
                  </Button>
                </div>
              )}
            </Td>
          </tr>
        ))}
      </Table>
    </Page>
  );
}
