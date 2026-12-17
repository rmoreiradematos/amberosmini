/** Right-hand Chief of Staff dock: which pages get it, how it is labelled, and open/closed memory. */

export const CHIEF_DOCK_STORAGE_KEY = "chief-dock";

type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

/** Pages that keep the table on screen and dock the Chief of Staff on the right. Not /ask. */
export function isChiefDockRoute(pathname: string): boolean {
  if (pathname === "/ask" || pathname.startsWith("/ask?")) return false;
  if (pathname === "/" || pathname.startsWith("/quotations")) return true;
  if (pathname.startsWith("/negotiations")) return true;
  if (pathname.startsWith("/purchase-orders")) return true;
  if (pathname.startsWith("/products")) return true;
  if (pathname.startsWith("/suppliers")) return true;
  return false;
}

/**
 * Visible line above the dock composer: Quotes, the open file, Negotiations,
 * Orders, Products or Partners. Not a hidden instruction and not a tool.
 */
export function chiefDockPageLabel(pathname: string, opts?: { fileName?: string | null }): string | null {
  if (!isChiefDockRoute(pathname)) return null;
  if (pathname === "/" || pathname === "/quotations") return "Quotes";
  if (/^\/quotations\/[^/]+$/.test(pathname)) {
    const name = opts?.fileName?.trim();
    return name || "the open file";
  }
  if (pathname.startsWith("/negotiations")) return "Negotiations";
  if (pathname.startsWith("/purchase-orders")) return "Orders";
  if (pathname.startsWith("/products")) return "Products";
  if (pathname.startsWith("/suppliers")) return "Partners";
  return null;
}

export function readChiefDockOpen(storage?: StorageLike): boolean {
  try {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    return s?.getItem(CHIEF_DOCK_STORAGE_KEY) === "open";
  } catch {
    return false;
  }
}

export function writeChiefDockOpen(open: boolean, storage?: StorageLike): void {
  try {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    s?.setItem(CHIEF_DOCK_STORAGE_KEY, open ? "open" : "closed");
  } catch {
    /* private mode / no storage */
  }
}

/**
 * Closed dock: a slim in-flow rail beside the page.
 * Must not be absolute — an overlay at top-right covers Page's 47px actions
 * (Start negotiation, Convert to PO, All purchase orders).
 */
export function chiefDockClosedRailClassName(): string {
  return "flex shrink-0 flex-col items-center border-l border-edge bg-white px-2 pt-2.5";
}

/** Open control inside the closed rail — no absolute / top / right / z overlay. */
export function chiefDockOpenButtonClassName(): string {
  return "inline-flex h-8 items-center gap-1.5 rounded-lg border border-edge bg-white px-2.5 text-[12.5px] font-medium text-ink shadow-[0_1px_2px_rgba(16,24,40,0.06)] hover:bg-hover";
}
