import { Link } from "@tanstack/react-router";
import { Inbox as InboxIcon } from "lucide-react";
import { useState } from "react";
import { api, useAction, useApi } from "../lib";
import { Badge, Button, Empty, Page, Tabs, Td, Table } from "../ui";

type InboxItem = {
  id: string;
  title: string;
  module: "orders" | "quotes" | "negotiations";
  recordId: string;
  status: "new" | "in_progress" | "done";
  owner: string | null;
  createdAt: string;
};

type Grouped = {
  new: InboxItem[];
  in_progress: InboxItem[];
  done: InboxItem[];
};

const STATUS_LABEL: Record<InboxItem["status"], string> = {
  new: "New",
  in_progress: "In progress",
  done: "Done",
};

const MODULE_LABEL: Record<InboxItem["module"], string> = {
  orders: "Order",
  quotes: "Quote",
  negotiations: "Negotiation",
};

/** Decisions raised against a record, grouped by status. */
export function InboxPage() {
  const { data, isLoading } = useApi<Grouped>("/inbox", { refetchInterval: 3_000 });
  const [tab, setTab] = useState<InboxItem["status"]>("new");
  const markDone = useAction((id: string) => api.post(`/inbox/${id}/done`));

  const grouped = data ?? { new: [], in_progress: [], done: [] };
  const items = grouped[tab];

  return (
    <Page title="Inbox">
      <p className="mb-4 max-w-[720px] text-[13px] text-muted">
        Decisions raised when an order is created or a negotiation finishes. Mark done when you have resolved them.
      </p>
      <Tabs
        variant="pills"
        value={tab}
        onValueChange={(v) => setTab(v as InboxItem["status"])}
        items={[
          { value: "new", label: STATUS_LABEL.new, count: grouped.new.length },
          { value: "in_progress", label: STATUS_LABEL.in_progress, count: grouped.in_progress.length },
          { value: "done", label: STATUS_LABEL.done, count: grouped.done.length },
        ]}
        className="mb-4"
      >
        {isLoading && items.length === 0 ? (
          <p className="text-[13px] text-muted">Loading…</p>
        ) : items.length === 0 ? (
          <Empty>
            <span className="inline-flex items-center gap-2">
              <InboxIcon className="size-4" strokeWidth={1.6} />
              No {STATUS_LABEL[tab].toLowerCase()} items.
            </span>
          </Empty>
        ) : (
          <Table head={["Decision", "Record", "Owner", "Status", ""]}>
            {items.map((item) => (
              <tr key={item.id}>
                <Td>
                  <div className="font-medium text-ink">{item.title}</div>
                  <div className="mt-0.5 text-[12px] text-muted">{MODULE_LABEL[item.module]}</div>
                </Td>
                <Td>
                  {item.module === "orders" ? (
                    <Link to="/purchase-orders/$id" params={{ id: item.recordId }} className="font-medium text-ink hover:underline">
                      {item.recordId.slice(0, 8)}…
                    </Link>
                  ) : item.module === "negotiations" ? (
                    <Link to="/negotiations/$id" params={{ id: item.recordId }} className="font-medium text-ink hover:underline">
                      {item.recordId.slice(0, 8)}…
                    </Link>
                  ) : (
                    <Link to="/quotations/$id" params={{ id: item.recordId }} className="font-medium text-ink hover:underline">
                      {item.recordId.slice(0, 8)}…
                    </Link>
                  )}
                </Td>
                <Td className="text-muted">{item.owner ?? "—"}</Td>
                <Td>
                  <Badge tone={item.status === "done" ? "green" : item.status === "in_progress" ? "blue" : "gray"}>
                    {STATUS_LABEL[item.status]}
                  </Badge>
                </Td>
                <Td>
                  {item.status !== "done" && (
                    <Button size="sm" variant="secondary" disabled={markDone.isPending} onClick={() => markDone.mutate(item.id)}>
                      Mark done
                    </Button>
                  )}
                </Td>
              </tr>
            ))}
          </Table>
        )}
      </Tabs>
    </Page>
  );
}
