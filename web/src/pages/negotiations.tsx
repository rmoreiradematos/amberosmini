import { Link } from "@tanstack/react-router";
import { ago, money, useApi } from "../lib";
import { Badge, Empty, Page, Table, Td } from "../ui";

type BestOffer = { supplierId: string; total: number };
type FinalRecommendation = {
  status: "feasible" | "no_feasible_award";
  kind: "single" | "split" | "none";
  currency: string;
  totalCost: number;
  awards: Array<{ supplierId: string; supplierName: string; sharePct: number }>;
};
type NegotiationSummary = {
  id: string;
  status: "pending" | "running" | "completed" | "failed" | "converted";
  guidanceNote: string;
  currency: string;
  createdAt: string;
  updatedAt: string;
  bestOffer: BestOffer | null;
  finalRecommendation: FinalRecommendation | null;
};

const STATUS_TONE: Record<NegotiationSummary["status"], "gray" | "blue" | "green" | "red"> = {
  pending: "gray",
  running: "blue",
  completed: "green",
  failed: "red",
  converted: "green",
};

/** List of negotiation runs; open one for the live per-supplier transcript and final recommendation. */
export function NegotiationsPage() {
  const { data = [], isLoading } = useApi<NegotiationSummary[]>("/negotiations", { refetchInterval: 2_000 });
  return (
    <Page title="Negotiations">
      <p className="mb-4 max-w-[720px] text-[13px] text-muted">
        Each run negotiates bilaterally with all three suppliers, evaluates multi-criteria trade-offs, and persists a single authoritative final recommendation before PO conversion.
      </p>
      {isLoading && data.length === 0 ? (
        <p className="text-[13px] text-muted">Loading…</p>
      ) : data.length === 0 ? (
        <Empty>No negotiations yet. Start one from a reviewed quotation.</Empty>
      ) : (
        <Table head={["Negotiation", "Status", "Recommendation / Lowest offer", "Updated"]}>
          {data.map((n) => {
            const rec = n.finalRecommendation;
            const currency = rec?.currency ?? n.currency ?? "USD";
            return (
              <tr key={n.id}>
                <Td>
                  <Link to="/negotiations/$id" params={{ id: n.id }} className="font-medium text-ink hover:underline">
                    {n.id.slice(0, 8)}…
                  </Link>
                  {n.guidanceNote ? <div className="mt-0.5 max-w-[420px] truncate text-[12px] text-muted">{n.guidanceNote}</div> : null}
                </Td>
                <Td>
                  <Badge tone={STATUS_TONE[n.status]}>{n.status}</Badge>
                </Td>
                <Td className="num">
                  {rec ? (
                    rec.status === "feasible" ? (
                      <div>
                        <span className="font-medium text-ink">
                          {rec.awards.map((a) => `${a.supplierId.replace("sup_", "S")} (${a.sharePct}%)`).join(" + ")}
                        </span>{" "}
                        · {money(rec.totalCost, currency, 2)}
                        <div className="text-[11.5px] text-muted">Final recommendation ({rec.kind})</div>
                      </div>
                    ) : (
                      <Badge tone="red">No feasible award</Badge>
                    )
                  ) : n.bestOffer ? (
                    <div>
                      {n.bestOffer.supplierId.replace("sup_", "S")} · {money(n.bestOffer.total, currency, 2)}
                      <div className="text-[11.5px] text-muted">Lowest current offer</div>
                    </div>
                  ) : (
                    "—"
                  )}
                </Td>
                <Td className="text-muted">{ago(n.updatedAt)}</Td>
              </tr>
            );
          })}
        </Table>
      )}
    </Page>
  );
}
