import { cva, type VariantProps } from "class-variance-authority";
import type { ReactNode } from "react";
import { cn } from "./utils";

/** Status pill: tinted background, dot in the text color (AmberOS style). */
export const badgeVariants = cva("inline-flex h-[21px] items-center gap-[5px] rounded-full px-2 font-sans text-[12px] leading-none font-medium tracking-normal whitespace-nowrap", {
  variants: {
    tone: {
      gray: "bg-st-neutral-bg text-st-neutral",
      green: "bg-st-done-bg text-st-done",
      amber: "bg-st-progress-bg text-st-progress",
      red: "bg-st-risk-bg text-st-risk",
      blue: "bg-st-new-bg text-st-new",
      ai: "bg-ai-soft text-ai",
      brand: "bg-st-plan-bg text-st-plan",
    },
  },
  defaultVariants: { tone: "gray" },
});
export type Tone = NonNullable<VariantProps<typeof badgeVariants>["tone"]>;

export function Badge({ children, tone, dot, className }: { children: ReactNode; tone?: Tone; dot?: boolean; className?: string }) {
  return (
    <span className={cn(badgeVariants({ tone }), className)}>
      {dot && <span aria-hidden className="size-[5px] rounded-full bg-current" />}
      {children}
    </span>
  );
}

export function statusTone(status: string): Tone {
  if (["paid", "passed", "delivered", "closed", "received", "approved", "done", "auto_applied", "funded", "verified", "pass", "invoiced", "shipped", "update"].includes(status)) return "green";
  if (["held", "failed", "blocked", "on_hold", "rejected", "review", "flag", "backordered"].includes(status)) return "red";
  if (["in_production", "in_transit", "suggested", "pending_approval", "partially_shipped", "processing"].includes(status)) return "amber";
  if (["action_required", "new", "confirmed", "released", "acknowledged", "booked", "placed"].includes(status)) return "blue";
  if (["routed_to_po"].includes(status)) return "brand";
  return "gray";
}

/** Initials avatar, like the assignee chips on AmberOS inbox rows. */
export function Avatar({ name, tone = "blue", size = "sm" }: { name: string; tone?: "blue" | "violet" | "gray"; size?: "xs" | "sm" | "md" }) {
  const initials = name
    .replace(/\(.*\)/, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
  return (
    <span
      title={name}
      className={cn(
        "inline-grid shrink-0 place-items-center rounded-full font-semibold",
        size === "xs" ? "size-[22px] text-[9px] tracking-[0.02em]" : size === "sm" ? "size-7 text-[10.5px]" : "size-9 text-[12px]",
        tone === "blue" && "bg-[#dce8fa] text-[#30487c]",
        tone === "violet" && "bg-[#e9dff9] text-[#613fa6]",
        tone === "gray" && "bg-[#efeef1] text-ink",
      )}
    >
      {initials}
    </span>
  );
}
