import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { ago, api, num, usd, useAction, useApi } from "../lib";
import { AgentChip, Badge, Button, Page, Stat, Tabs, Td, Table } from "../ui";

type Offer = {
  supplierId: string;
  leadTimeDays: number;
  paymentTerms: string;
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

type NegotiationDetail = {
  id: string;
  status: "pending" | "running" | "completed" | "failed" | "converted";
  guidanceNote: string;
  createdAt: string;
  updatedAt: string;
  bestOffer: { supplierId: string; total: number; offer: Offer } | null;
  transcriptBySupplier: Record<string, TranscriptEntry[]>;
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

/** Live per-supplier transcript and the current best offer for one negotiation. */
export function NegotiationPage() {
  const { id } = useParams({ from: "/negotiations/$id" });
  const navigate = useNavigate();
  const { data, isLoading, isError } = useApi<NegotiationDetail>(id ? `/negotiations/${id}` : null, {
    refetchInterval: 1_500,
  });

  const suppliers = Object.keys(data?.transcriptBySupplier ?? {}).sort();
  const [tab, setTab] = useState("sup_1");
  const active = suppliers.includes(tab) ? tab : (suppliers[0] ?? "sup_1");
  const entries = data?.transcriptBySupplier[active] ?? [];

  /** Stable across double-clicks so the Idempotency-Key actually dedupes. */
  const convertKey = useRef<string | null>(null);
  const convert = useAction(
    () => {
      convertKey.current ??= crypto.randomUUID();
      return api.post<{ purchaseOrders: { id: string }[] }>(
        `/negotiations/${id}/purchase-orders`,
        {},
        { headers: { "Idempotency-Key": convertKey.current } },
      );
    },
    (r) => {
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

  const best = data.bestOffer;
  const canConvert = data.status === "completed";
  const converted = data.status === "converted";

  return (
    <Page
      title={
        <span className="flex items-center gap-2">
          Negotiation
          <Badge tone={STATUS_TONE[data.status]}>{data.status}</Badge>
        </span>
      }
      kicker={data.id}
      actions={
        <div className="flex items-center gap-3">
          {canConvert ? (
            <Button disabled={convert.isPending} onClick={() => convert.mutate()}>
              {convert.isPending ? "Converting…" : "Convert to PO"}
            </Button>
          ) : null}
          {converted ? (
            <Link to="/purchase-orders" className="text-[13px] text-brand hover:underline">
              View purchase orders
            </Link>
          ) : null}
          <Link to="/negotiations" className="text-[13px] text-muted hover:text-ink">
            All negotiations
          </Link>
        </div>
      }
    >
      {data.guidanceNote ? <p className="mb-4 max-w-[720px] text-[13px] text-muted">Guidance: {data.guidanceNote}</p> : null}

      <div className="mb-6 grid gap-3 sm:grid-cols-3">
        <Stat
          label="Best offer"
          value={best ? usd(best.total, 2) : "—"}
          sub={best ? `${SUPPLIER_LABEL[best.supplierId] ?? best.supplierId} · ${best.offer.leadTimeDays}d · ${best.offer.paymentTerms}` : "Waiting for supplier offers"}
          tone={best ? "green" : undefined}
        />
        <Stat label="Updated" value={ago(data.updatedAt)} sub={data.status === "running" || data.status === "pending" ? "Live — polling transcript" : undefined} />
        <Stat label="Suppliers" value={String(suppliers.length || 3)} sub="Transcript tabs below" />
      </div>

      {best?.offer ? (
        <div className="mb-6 overflow-x-auto">
          <div className="mb-2 text-[13px] font-medium">Best offer lines</div>
          <Table head={["SKU", "Qty", "Unit price", "Line total"]}>
            {best.offer.lines.map((l) => (
              <tr key={l.sku}>
                <Td className="font-medium">{l.sku}</Td>
                <Td className="num">{num(l.quantity)}</Td>
                <Td className="num">{usd(l.unitPrice, 2)}</Td>
                <Td className="num">{usd(l.unitPrice * l.quantity, 2)}</Td>
              </tr>
            ))}
          </Table>
        </div>
      ) : null}

      <div className="mb-2 text-[13px] font-medium">Live transcript</div>
      {suppliers.length === 0 ? (
        <p className="text-[13px] text-muted">No supplier turns yet{data.status === "running" ? " — waiting for the first agent step…" : "."}</p>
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
                    <AgentChip name="Brand" />
                  ) : e.speaker === "supplier" ? (
                    <AgentChip name={SUPPLIER_LABEL[e.supplierId ?? ""] ?? "Supplier"} />
                  ) : (
                    <span className="text-[12px] font-medium text-muted">System</span>
                  )}
                  <span className="text-[11px] text-muted">{ago(e.createdAt)}</span>
                </div>
                <p className="text-[13px] text-ink">{e.body}</p>
                {e.offer ? (
                  <div className="mt-2 text-[12px] text-muted">
                    {e.offer.leadTimeDays} days · {e.offer.paymentTerms} · total{" "}
                    {usd(
                      e.offer.lines.reduce((s, l) => s + l.unitPrice * l.quantity, 0),
                      2,
                    )}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </Tabs>
      )}
    </Page>
  );
}
