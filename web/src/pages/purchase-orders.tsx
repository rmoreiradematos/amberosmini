import { Link } from "@tanstack/react-router";
import { ago, money, num, useApi } from "../lib";
import { Badge, Empty, Page, Table, Td } from "../ui";

type PurchaseOrderSummary = {
  id: string;
  negotiationId: string;
  supplierId: string;
  supplierName: string | null;
  status: "draft" | "issued";
  leadTimeDays: number;
  paymentTerms: string;
  total: number;
  sharePct: number;
  currency: string;
  recommendationId: string | null;
  lines: { sku: string; quantity: number; unitPrice: number }[];
  createdAt: string;
};

const STATUS_TONE: Record<PurchaseOrderSummary["status"], "gray" | "green"> = {
  draft: "gray",
  issued: "green",
};

const SUPPLIER_LABEL: Record<string, string> = {
  sup_1: "Supplier 1",
  sup_2: "Supplier 2",
  sup_3: "Supplier 3",
};

/** Every issued purchase order: supplier, share, lines, totals, terms, status and negotiation provenance. */
export function PurchaseOrdersPage() {
  const { data = [], isLoading } = useApi<PurchaseOrderSummary[]>("/purchase-orders", { refetchInterval: 3_000 });
  return (
    <Page title="Purchase Orders">
      <p className="mb-4 max-w-[720px] text-[13px] text-muted">
        Issued purchase orders snapshotted directly from approved negotiation recommendations — one order per awarded supplier with exact allocated quantities and commercial terms.
      </p>
      {isLoading && data.length === 0 ? (
        <p className="text-[13px] text-muted">Loading…</p>
      ) : data.length === 0 ? (
        <Empty>No purchase orders yet. Convert a completed negotiation to create them.</Empty>
      ) : (
        <Table head={["Order", "Partner", "Share", "Lines", "Total", "Terms", "Status", "Created"]}>
          {data.map((po) => (
            <tr key={po.id}>
              <Td>
                <Link to="/purchase-orders/$id" params={{ id: po.id }} className="font-medium text-ink hover:underline">
                  {po.id.slice(0, 8)}…
                </Link>
                <div className="mt-0.5 text-[12px] text-muted">
                  Negotiation{" "}
                  <Link to="/negotiations/$id" params={{ id: po.negotiationId }} className="text-brand hover:underline">
                    {po.negotiationId.slice(0, 8)}…
                  </Link>
                </div>
              </Td>
              <Td>{po.supplierName ?? SUPPLIER_LABEL[po.supplierId] ?? po.supplierId}</Td>
              <Td className="num">
                <Badge tone={po.sharePct < 100 ? "amber" : "gray"}>{po.sharePct}%</Badge>
              </Td>
              <Td className="num">
                <div>{num(po.lines.length)} SKUs</div>
                <div className="text-[11.5px] text-muted">
                  {num(po.lines.reduce((s, l) => s + l.quantity, 0))} units
                </div>
              </Td>
              <Td className="num font-medium">{money(po.total, po.currency ?? "USD", 2)}</Td>
              <Td>
                <div>{po.paymentTerms}</div>
                <div className="text-[12px] text-muted">{po.leadTimeDays} days</div>
              </Td>
              <Td>
                <Badge tone={STATUS_TONE[po.status]}>{po.status}</Badge>
              </Td>
              <Td className="text-muted">{ago(po.createdAt)}</Td>
            </tr>
          ))}
        </Table>
      )}
    </Page>
  );
}
