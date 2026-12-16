import type { ReactNode } from "react";
import { cn } from "./components/ui/utils";

/** Shared UI. Primitives live in components/ui (shadcn-style, owned in-repo). */
export { cn, cn as cx } from "./components/ui/utils";
export { Button, buttonVariants } from "./components/ui/button";
export { Avatar, Badge, statusTone, type Tone } from "./components/ui/badge";
export { Card, Empty, Section, Stat } from "./components/ui/card";
export { Dialog, ConfirmProvider, useConfirm } from "./components/ui/dialog";
export { Tabs } from "./components/ui/tabs";
export { DataTable, type ColumnDef } from "./components/ui/data-table";

/** Record page header: breadcrumb, title, actions. */
export function Page({ title, kicker, actions, children }: { title: ReactNode; kicker?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  // AmberOS list pages: a 47px bar whose active tab names the view; content below on white.
  return (
    <div className="pb-10">
      <div className="flex h-[47px] items-end justify-between gap-4 border-b border-edge px-6">
        <h1 title={typeof kicker === "string" ? kicker : undefined} className="-mb-px flex h-full items-center border-b-2 border-ink text-[14px] font-medium tracking-normal">
          {title}
        </h1>
        {actions && <div className="flex h-full items-center">{actions}</div>}
      </div>
      <div className="px-6 pt-5">{children}</div>
    </div>
  );
}

export function Table({ head, children, className }: { head: ReactNode[]; children: ReactNode; className?: string }) {
  return (
    <div className={cn("overflow-x-auto", className)}>
      <table className="w-full text-left text-[13px]">
        <thead>
          <tr className="border-b border-line text-[12px] text-muted">
            {head.map((h, i) => (
              <th key={i} className="px-4 py-2.5 font-medium whitespace-nowrap">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">{children}</tbody>
      </table>
    </div>
  );
}

export const Td = ({ children, className }: { children?: ReactNode; className?: string }) => <td className={cn("px-4 py-2.5 align-middle", className)}>{children}</td>;

export function AgentChip({ name }: { name: string }) {
  return (
    <span className="inline-flex items-center gap-1 text-[12px] font-medium text-ai">
      <Spark /> {name}
    </span>
  );
}

export function Spark({ className = "size-3" }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" className={className} fill="currentColor" aria-hidden>
      <path d="M8 0c.4 3.9 2.1 5.6 6 6-3.9.4-5.6 2.1-6 6-.4-3.9-2.1-5.6-6-6 3.9-.4 5.6-2.1 6-6Z" />
      <path d="M13 10c.2 1.9 1 2.8 3 3-2 .2-2.8 1-3 3-.2-2-1-2.8-3-3 2-.2 2.8-1.1 3-3Z" opacity=".6" />
    </svg>
  );
}

export const pretty = (s: string) => s.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
