import { Link, useParams } from "@tanstack/react-router";
import { ago, money, num, useApi } from "../lib";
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
  currency: string;
  recommendationId: string | null;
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

/** Detail for one purchase order: lines, totals, terms, currency, recommendation provenance and link back to negotiation. */
export function PurchaseOrderPage() {
  const { id } = useParams({ from: "/purchase-orders/$id" });
  const { data, isLoading, isError } = useApi<PurchaseOrder>(id ? `/purchase-orders/${id}` : null);

  if (isLoading && !data) {
    return (
      <Page title="Order">
        <p className="text-[13px] text-muted">Loading…</p>
      </Page>
    );
  }
  if (isError || !data) {
    return (
      <Page title="Order">
        <p className="text-[13px] text-muted">Order not found.</p>
        <Link to="/purchase-orders" className="mt-3 inline-block text-[13px] text-brand hover:underline">
          Back to orders
        </Link>
      </Page>
    );
  }

  const supplier = data.supplierName ?? SUPPLIER_LABEL[data.supplierId] ?? data.supplierId;
  const currency = data.currency ?? "USD";
  const totalUnits = data.lines.reduce((s, l) => s + l.quantity, 0);

  return (
    <Page
      title={
        <span className="flex items-center gap-2">
          Purchase Order
          <Badge tone={STATUS_TONE[data.status]}>{data.status}</Badge>
          {data.sharePct < 100 ? <Badge tone="amber">{data.sharePct}% split award</Badge> : null}
        </span>
      }
      kicker={data.id}
      actions={
        <div className="flex items-center gap-3">
          <Link
            to="/negotiations/$id"
            params={{ id: data.negotiationId }}
            className="text-[13px] font-medium text-brand hover:underline"
          >
            Back to source negotiation
          </Link>
          <Link to="/purchase-orders" className="text-[13px] text-muted hover:text-ink">
            All orders
          </Link>
        </div>
      }
    >
      <div className="mb-6 grid gap-3 sm:grid-cols-4">
        <Stat
          label="Partner"
          value={supplier}
          sub={data.sharePct < 100 ? `${data.sharePct}% of award · ${num(totalUnits)} units` : `${num(totalUnits)} units`}
        />
        <Stat label={`Total (${currency})`} value={money(data.total, currency, 2)} tone="green" />
        <Stat label="Lead time" value={`${data.leadTimeDays} days`} sub={data.paymentTerms} />
        <Stat
          label="Source negotiation"
          value={data.negotiationId.slice(0, 8) + "…"}
          sub={
            <Link to="/negotiations/$id" params={{ id: data.negotiationId }} className="text-brand hover:underline">
              Open source negotiation →
            </Link>
          }
        />
      </div>

      <div className="mb-2 text-[13px] font-medium">Lines</div>
      <Table head={["SKU", "Qty", `Unit price (${currency})`, `Line total (${currency})`]}>
        {data.lines.map((l) => (
          <tr key={l.sku}>
            <Td className="font-mono text-[12.5px] font-medium">{l.sku}</Td>
            <Td className="num">{num(l.quantity)}</Td>
            <Td className="num">{money(l.unitPrice, currency, 2)}</Td>
            <Td className="num">{money(l.quantity * l.unitPrice, currency, 2)}</Td>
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

      <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-muted">
        <span>Created {ago(data.createdAt)}</span>
        {data.recommendationId ? <span>· Approved recommendation {data.recommendationId.slice(0, 8)}…</span> : null}
      </div>
    </Page>
  );
}
