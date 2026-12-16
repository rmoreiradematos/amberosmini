import { ChevronDown } from "lucide-react";
import { useState, type ReactNode } from "react";
import { cn } from "./utils";

/** White card, hairline rule, no gray fill. */
export function Card({ children, className, title, right }: { children: ReactNode; className?: string; title?: ReactNode; right?: ReactNode }) {
  return (
    <section className={cn("rounded-lg border border-line bg-white", className)}>
      {title && (
        <header className="flex items-center justify-between border-b border-line px-4 py-3">
          <h3 className="text-[14px] font-semibold">{title}</h3>
          {right}
        </header>
      )}
      {children}
    </section>
  );
}

/** Collapsible record section: “⌄ Needs action [0]”. `bleed` = full-width rules, as on AmberOS record pages. */
export function Section({ title, count, pills, children, defaultOpen = true, right, bleed }: { title: string; count?: number; pills?: ReactNode; children: ReactNode; defaultOpen?: boolean; right?: ReactNode; bleed?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const empty = children == null || children === false;
  return (
    <section className={cn("border-b", bleed ? "border-edge px-6" : "border-line py-4")}>
      <div className={cn("flex items-center gap-[9px]", bleed && "h-[47px]")}>
        <button onClick={() => setOpen(!open)} aria-expanded={open} className="flex items-center gap-[10px] text-[15px] font-semibold text-[#18191c]">
          <ChevronDown aria-hidden className={cn("size-3.5 text-[#55565c] transition-transform", !open && "-rotate-90")} strokeWidth={2} />
          <span className="font-display">{title}</span>
        </button>
        {count !== undefined && <span className="num grid h-5 min-w-5 place-items-center rounded-md bg-chip px-1.5 text-[12px] font-medium text-st-neutral">{count}</span>}
        {pills}
        {right && <div className="ml-auto">{right}</div>}
      </div>
      {open && !empty && <div className={bleed ? "pb-[18px]" : "mt-3"}>{children}</div>}
    </section>
  );
}

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: "red" | "green" | "ai" }) {
  return (
    <div className="rounded-lg border border-line bg-white px-4 py-3.5">
      <div className="text-[12.5px] text-muted">{label}</div>
      <div className={cn("num mt-1 font-display text-[22px] font-semibold tracking-tight", tone === "red" && "text-st-risk", tone === "green" && "text-st-done", tone === "ai" && "text-ai")}>{value}</div>
      {sub && <div className="mt-0.5 text-[12px] text-muted">{sub}</div>}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="px-4 py-10 text-center text-[13px] text-muted">{children}</div>;
}
