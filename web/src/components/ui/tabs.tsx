import * as TabsPrimitive from "@radix-ui/react-tabs";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "./utils";

type Item = { value: string; label: ReactNode; count?: number; icon?: LucideIcon };

/**
 * Radix Tabs (roving focus, arrow keys, aria-selected).
 * variant "underline": record tabs (Overview · Timeline · Payments).
 * variant "pills": inbox filters (Action required · Updates · Monitoring · Done).
 */
export function Tabs({
  value,
  onValueChange,
  items,
  className,
  variant = "underline",
  children,
}: {
  value: string;
  onValueChange: (v: string) => void;
  items: Item[];
  className?: string;
  variant?: "underline" | "pills";
  /** Rendered in the active tab panel. */
  children?: ReactNode;
}) {
  return (
    <TabsPrimitive.Root value={value} onValueChange={onValueChange}>
      <TabsPrimitive.List aria-label="Filter" className={cn("flex", variant === "underline" ? "gap-6 border-b border-edge" : "flex-wrap gap-[6px]", className)}>
        {items.map((t) => (
          <TabsPrimitive.Trigger
            key={t.value}
            value={t.value}
            className={cn(
              variant === "underline"
                ? "-mb-px border-b-2 border-transparent py-2.5 text-[14px] text-muted hover:text-ink data-[state=active]:border-ink data-[state=active]:font-medium data-[state=active]:text-ink"
                : "inline-flex h-[27px] items-center gap-[6px] rounded-full border border-edge bg-white px-[10px] text-[13px] text-ink hover:bg-hover data-[state=active]:border-brand data-[state=active]:bg-brand data-[state=active]:text-white",
            )}
          >
            {t.icon && <t.icon aria-hidden className="size-3.5" strokeWidth={2} />}
            {t.label}
            {t.count !== undefined && <span className={cn("num", variant === "underline" ? "ml-1 text-muted" : "ml-[2px] opacity-60")}>{t.count}</span>}
          </TabsPrimitive.Trigger>
        ))}
      </TabsPrimitive.List>
      {/* Every trigger's aria-controls must resolve: mount all panels, show the active one. */}
      {items.map((t) => (
        <TabsPrimitive.Content key={t.value} value={t.value} forceMount hidden={t.value !== value} className="outline-none">
          {t.value === value ? children : null}
        </TabsPrimitive.Content>
      ))}
    </TabsPrimitive.Root>
  );
}
