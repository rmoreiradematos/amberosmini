import { Link } from "@tanstack/react-router";
import { ago, usd, useApi } from "../lib";
import { Badge, Empty, Page, Table, Td } from "../ui";

type BestOffer = { supplierId: string; total: number };
type NegotiationSummary = {
  id: string;
  status: "pending" | "running" | "completed" | "failed" | "converted";
  guidanceNote: string;
  createdAt: string;
  updatedAt: string;
  bestOffer: BestOffer | null;
};

const STATUS_TONE: Record<NegotiationSummary["status"], "gray" | "blue" | "green" | "red"> = {
  pending: "gray",
  running: "blue",
  completed: "green",
  failed: "red",
  converted: "green",
};

/** List of negotiation runs; open one for the live per-supplier transcript. */
export function NegotiationsPage() {
  const { data = [], isLoading } = useApi<NegotiationSummary[]>("/negotiations", { refetchInterval: 2_000 });
  return (
    <Page title="Negotiations">
      <p className="mb-4 max-w-[720px] text-[13px] text-muted">
        Each run negotiates with all three suppliers. The negotiation workflow needs Inngest; without it, a reviewed quotation stays saved and supplier agents do not run.
      </p>
      {isLoading && data.length === 0 ? (
        <p className="text-[13px] text-muted">Loading…</p>
      ) : data.length === 0 ? (
        <Empty>No negotiations yet. Start one from a reviewed quotation.</Empty>
      ) : (
        <Table head={["Negotiation", "Status", "Best offer", "Updated"]}>
          {data.map((n) => (
            <tr key={n.id}>
              <Td>
                <Link to="/negotiations/$id" params={{ id: n.id }} className="font-medium text-ink hover:underline">
                  {n.id.slice(0, 8)}…
                </Link>
                {n.guidanceNote ? <div className="mt-0.5 truncate text-[12px] text-muted">{n.guidanceNote}</div> : null}
              </Td>
              <Td>
                <Badge tone={STATUS_TONE[n.status]}>{n.status}</Badge>
              </Td>
              <Td className="num">
                {n.bestOffer ? (
                  <>
                    {n.bestOffer.supplierId.replace("sup_", "S")} · {usd(n.bestOffer.total, 2)}
                  </>
                ) : (
                  "—"
                )}
              </Td>
              <Td className="text-muted">{ago(n.updatedAt)}</Td>
            </tr>
          ))}
        </Table>
      )}
    </Page>
  );
}
