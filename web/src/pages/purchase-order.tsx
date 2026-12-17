import { Link, useParams } from "@tanstack/react-router";
import { ago, num, usd, useApi } from "../lib";
import { Badge, Page, Stat, Table, Td } from "../ui";

type PurchaseOrder = {
  id: string;
  negotiationId: string;
  supplierId: string;
  supplierName: string | null;
  status: "draft" | "issued";
  leadTimeDays: number;
  paymentTerms: string;
  instalments: { pct: number; when: string }[];
  lines: { sku: string; quantity: number; unitPrice: number }[];
  total: number;
  sharePct: number;
  createdAt: string;
};

const STATUS_TONE: Record<PurchaseOrder["status"], "gray" | "green"> = {
  draft: "gray",
  issued: "green",
};

const SUPPLIER_LABEL: Record<string, string> = {
  sup_1: "Supplier 1",
  sup_2: "Supplier 2",
  sup_3: "Supplier 3",
};

/** Detail for one purchase order: lines, totals, terms and status. */
export function PurchaseOrderPage() {
  const { id } = useParams({ from: "/purchase-orders/$id" });
  const { data, isLoading, isError } = useApi<PurchaseOrder>(id ? `/purchase-orders/${id}` : null);

  if (isLoading && !data) {
    return (
      <Page title="Purchase order">
        <p className="text-[13px] text-muted">Loading…</p>
      </Page>
    );
  }
  if (isError || !data) {
    return (
      <Page title="Purchase order">
        <p className="text-[13px] text-muted">Purchase order not found.</p>
        <Link to="/purchase-orders" className="mt-3 inline-block text-[13px] text-brand hover:underline">
          Back to purchase orders
        </Link>
      </Page>
    );
  }

  const supplier = data.supplierName ?? SUPPLIER_LABEL[data.supplierId] ?? data.supplierId;

  return (
    <Page
      title={
        <span className="flex items-center gap-2">
          Purchase order
          <Badge tone={STATUS_TONE[data.status]}>{data.status}</Badge>
        </span>
      }
      kicker={data.id}
      actions={
        <Link to="/purchase-orders" className="text-[13px] text-muted hover:text-ink">
          All purchase orders
        </Link>
      }
    >
      <div className="mb-6 grid gap-3 sm:grid-cols-4">
        <Stat label="Supplier" value={supplier} sub={data.sharePct < 100 ? `${data.sharePct}% of award` : undefined} />
        <Stat label="Total" value={usd(data.total, 2)} tone="green" />
        <Stat label="Lead time" value={`${data.leadTimeDays} days`} sub={data.paymentTerms} />
        <Stat
          label="Negotiation"
          value={data.negotiationId.slice(0, 8) + "…"}
          sub={
            <Link to="/negotiations/$id" params={{ id: data.negotiationId }} className="text-brand hover:underline">
              Open
            </Link>
          }
        />
      </div>

      <div className="mb-2 text-[13px] font-medium">Lines</div>
      <Table head={["SKU", "Qty", "Unit price", "Line total"]}>
        {data.lines.map((l) => (
          <tr key={l.sku}>
            <Td className="font-medium">{l.sku}</Td>
            <Td className="num">{num(l.quantity)}</Td>
            <Td className="num">{usd(l.unitPrice, 2)}</Td>
            <Td className="num">{usd(l.quantity * l.unitPrice, 2)}</Td>
          </tr>
        ))}
      </Table>

      <div className="mt-6 mb-2 text-[13px] font-medium">Payment instalments</div>
      <Table head={["When", "Share"]}>
        {data.instalments.map((i, idx) => (
          <tr key={`${i.when}-${idx}`}>
            <Td>{i.when}</Td>
            <Td className="num">{i.pct}%</Td>
          </tr>
        ))}
      </Table>

      <p className="mt-4 text-[12px] text-muted">Created {ago(data.createdAt)}</p>
    </Page>
  );
}
