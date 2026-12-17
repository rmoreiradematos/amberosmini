/**
 * Right-hand dock chrome: open control, page context label, persisted open state.
 * The chat itself is ChiefOfStaff (same threads as /ask).
 */
import { MessageSquare } from "lucide-react";
import { useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import { useApi } from "../lib";
import {
  chiefDockClosedRailClassName,
  chiefDockOpenButtonClassName,
  chiefDockPageLabel,
  isChiefDockRoute,
  readChiefDockOpen,
  writeChiefDockOpen,
} from "../lib/chief-dock";
import { ChiefOfStaff } from "./chief-of-staff";

function useDockOpen() {
  const [open, setOpen] = useState(readChiefDockOpen);
  const set = (v: boolean) => {
    setOpen(v);
    writeChiefDockOpen(v);
  };
  return [open, set] as const;
}

function quotationIdFromPath(pathname: string): string | null {
  const m = pathname.match(/^\/quotations\/([^/]+)$/);
  return m?.[1] ?? null;
}

/** Toggle + dock panel for eligible routes. Renders nothing on /ask. */
export function ChiefDock() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const eligible = isChiefDockRoute(pathname);
  const [open, setOpen] = useDockOpen();
  const quotationId = quotationIdFromPath(pathname);
  const { data: quotation } = useApi<{ fileName: string }>(quotationId ? `/quotations/${quotationId}` : null);
  const pageLabel = chiefDockPageLabel(pathname, { fileName: quotation?.fileName });

  if (!eligible) return null;

  return (
    <>
      {!open && (
        <div className={chiefDockClosedRailClassName()} data-testid="chief-dock-closed-rail">
          <button
            type="button"
            onClick={() => setOpen(true)}
            aria-label="Open Chief of Staff"
            title="Open Chief of Staff"
            data-testid="chief-dock-open"
            className={chiefDockOpenButtonClassName()}
          >
            <MessageSquare className="size-3.5" strokeWidth={1.6} />
            Ask
          </button>
        </div>
      )}
      {open && (
        <aside className="flex w-[min(400px,42vw)] shrink-0 flex-col border-l border-edge bg-white" aria-label="Chief of Staff dock">
          <ChiefOfStaff variant="dock" pageLabel={pageLabel} onClose={() => setOpen(false)} />
        </aside>
      )}
    </>
  );
}
