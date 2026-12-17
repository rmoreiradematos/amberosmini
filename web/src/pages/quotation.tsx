import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { api, num, usd, useAction, useApi } from "../lib";
import { Badge, Button, Page, Table, Td, type Tone } from "../ui";

type Tier = { minQty: number; unitPrice: number; discountPct?: number };
type Issue = { kind: string; message: string; sheet?: string; cell?: string; field?: string };
type Match = { status: "exact" | "corrected" | "ambiguous" | "unmatched"; sku?: string; candidates: string[]; reason: string };
type Line = {
  id: string;
  rawSku: string;
  description?: string;
  match: Match;
  tiers: Tier[];
  excluded: boolean;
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
  constraints: { maxLeadTimeDays?: number };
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
  readyToNegotiate: boolean;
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

function formatTiers(tiers: Tier[]) {
  if (!tiers.length) return "—";
  return tiers
    .map((t) => {
      const price = usd(t.unitPrice, 2);
      const disc = t.discountPct != null ? ` (−${t.discountPct}%)` : "";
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
  useEffect(() => {
    if (q) setNote(q.guidanceNote);
  }, [q?.id, q?.guidanceNote]);

  const saveGuidance = useAction((guidanceNote: string) => api.patch<Quotation>(`/quotations/${id}`, { guidanceNote }));
  const resolve = useAction(({ lineId, sku }: { lineId: string; sku: string }) => api.post<Quotation>(`/quotations/${id}/lines/${lineId}/resolve`, { sku }));
  const exclude = useAction((lineId: string) => api.post<Quotation>(`/quotations/${id}/lines/${lineId}/exclude`));
  const start = useAction(
    () => api.post<{ ok: boolean; negotiationId: string }>(`/quotations/${id}/start-negotiation`),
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
        <p className="text-[13px] text-muted">Quotation not found. <Link to="/" className="underline">Back to list</Link></p>
      </Page>
    );
  }

  const blocking = q.lines.filter((l) => !l.excluded && (l.match.status === "ambiguous" || l.match.status === "unmatched"));

  return (
    <Page
      title={q.fileName}
      kicker={q.supplier ?? "Unknown supplier"}
      actions={
        <Button
          variant="primary"
          disabled={!q.readyToNegotiate || start.isPending}
          title={q.readyToNegotiate ? "Start negotiation" : "Resolve ambiguous lines and exclude unmatched ones first"}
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
        <span>{q.currency}</span>
        <span>{formatTerms(q.terms)}</span>
        {!q.readyToNegotiate && (
          <Badge tone="amber" dot>
            {blocking.length} line{blocking.length === 1 ? "" : "s"} need review
          </Badge>
        )}
      </div>

      {q.issues.length > 0 && (
        <div className="mb-5 rounded-lg border border-st-progress/30 bg-st-progress-bg/40 px-4 py-3">
          <div className="mb-1.5 text-[12.5px] font-medium text-st-progress">Issues</div>
          <ul className="space-y-1 text-[13px] text-ink">
            {q.issues.map((issue, i) => (
              <li key={`${issue.kind}-${i}`}>
                <span className="font-mono text-[12px] text-muted">{issue.kind}</span> — {issue.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      <p className="mb-4 max-w-[720px] text-[13px] text-muted">
        The negotiation workflow needs Inngest. Upload, catalog match, and this review work without it.
      </p>

      <label className="mb-6 block">
        <div className="mb-1.5 text-[12.5px] font-medium text-muted">Guidance for negotiation</div>
        <textarea
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onBlur={() => {
            if (note !== q.guidanceNote) saveGuidance.mutate(note);
          }}
          rows={3}
          placeholder='e.g. "speed matters more than price"'
          className="w-full resize-y rounded-lg border border-edge bg-white px-3 py-2 text-[13px] outline-none focus:border-ink/40"
        />
        <div className="mt-1 text-[12px] text-muted">{saveGuidance.isPending ? "Saving…" : "Saved when you leave the field."}</div>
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
              <div className="mt-1.5 text-[12px] text-muted">Hard constraint: max lead time {q.guidance.constraints.maxLeadTimeDays} days</div>
            )}
          </div>
        )}
      </label>

      <Table head={["Raw SKU", "Matched", "Status", "Tiers", "Action"]}>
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
            <Td className="max-w-[320px] text-[12px] text-muted">{formatTiers(line.tiers)}</Td>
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
              {line.match.status === "unmatched" && !line.excluded && (
                <Button size="sm" disabled={exclude.isPending} onClick={() => exclude.mutate(line.id)}>
                  Exclude
                </Button>
              )}
            </Td>
          </tr>
        ))}
      </Table>
    </Page>
  );
}
