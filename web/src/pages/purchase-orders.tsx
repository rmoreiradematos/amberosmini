import { Link } from "@tanstack/react-router";
import { ago, num, usd, useApi } from "../lib";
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

/** Every issued purchase order: supplier, lines, totals, terms and status. */
export function PurchaseOrdersPage() {
  const { data = [], isLoading } = useApi<PurchaseOrderSummary[]>("/purchase-orders", { refetchInterval: 3_000 });
  return (
    <Page title="Orders">
      <p className="mb-4 max-w-[720px] text-[13px] text-muted">
        Amber calls purchase orders Orders. Each one is converted from a negotiation — one order per awarded supplier, with the agreed lines and terms snapshotted.
      </p>
      {isLoading && data.length === 0 ? (
        <p className="text-[13px] text-muted">Loading…</p>
      ) : data.length === 0 ? (
        <Empty>No purchase orders yet. Convert a completed negotiation to create them.</Empty>
      ) : (
        <Table head={["Order", "Partner", "Lines", "Total", "Terms", "Status", "Created"]}>
          {data.map((po) => (
            <tr key={po.id}>
              <Td>
                <Link to="/purchase-orders/$id" params={{ id: po.id }} className="font-medium text-ink hover:underline">
                  {po.id.slice(0, 8)}…
                </Link>
                <div className="mt-0.5 text-[12px] text-muted">
                  Negotiation{" "}
                  <Link to="/negotiations/$id" params={{ id: po.negotiationId }} className="hover:underline">
                    {po.negotiationId.slice(0, 8)}…
                  </Link>
                </div>
              </Td>
              <Td>{po.supplierName ?? SUPPLIER_LABEL[po.supplierId] ?? po.supplierId}</Td>
              <Td className="num">{num(po.lines.length)}</Td>
              <Td className="num">{usd(po.total, 2)}</Td>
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
