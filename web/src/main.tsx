import { QueryClientProvider } from "@tanstack/react-query";
import { Link, Outlet, RouterProvider, createRootRoute, createRoute, createRouter, useRouterState } from "@tanstack/react-router";
import { Box, Factory, FilePlus2, FileText, Handshake, MessageSquare, PanelLeftClose, PanelLeftOpen, Search, type LucideIcon } from "lucide-react";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ChiefDock } from "./components/chief-dock";
import { CommandPalette } from "./components/command-palette";
import { queryClient, useApi } from "./lib";
import { AskPage } from "./pages/ask";
import { NegotiationPage } from "./pages/negotiation";
import { NegotiationsPage } from "./pages/negotiations";
import { ProductsPage } from "./pages/products";
import { PurchaseOrderPage } from "./pages/purchase-order";
import { PurchaseOrdersPage } from "./pages/purchase-orders";
import { QuotationPage } from "./pages/quotation";
import { QuotationsPage } from "./pages/quotations";
import { SuppliersPage } from "./pages/suppliers";
import "./styles.css";
import { ConfirmProvider, cx } from "./ui";

const NAV: { to: string; label: string; icon: LucideIcon }[] = [
  { to: "/", label: "Quotations", icon: FilePlus2 },

  { to: "/negotiations", label: "Negotiations", icon: Handshake },
  { to: "/purchase-orders", label: "Purchase orders", icon: FileText },
  { to: "/products", label: "Products", icon: Box },
  { to: "/suppliers", label: "Suppliers", icon: Factory },
  { to: "/ask", label: "Chief of Staff", icon: MessageSquare },
];

/** Collapsed rail or labeled sidebar. Remembered per browser; "[" toggles. */
function useSidebar() {
  const read = () => {
    try {
      return localStorage.getItem("sidebar") === "wide";
    } catch {
      return true;
    }
  };
  const [wide, setWide] = useState(read);
  const set = (v: boolean) => {
    setWide(v);
    try {
      localStorage.setItem("sidebar", v ? "wide" : "narrow");
    } catch {}
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key === "[" && !e.metaKey && !e.ctrlKey && !/INPUT|TEXTAREA|SELECT/.test(t.tagName) && !t.isContentEditable) set(!read());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return [wide, set] as const;
}

function Health({ wide }: { wide: boolean }) {
  const { data, isError } = useApi<{ ok: boolean }>("/health", { refetchInterval: 10_000 });
  const ok = data?.ok && !isError;
  const label = ok ? "API and database up" : "API unreachable";
  return (
    <span title={label} className={cx("flex items-center gap-2 text-[12px] text-muted", wide ? "px-2.5" : "justify-center")}>
      <span className={cx("size-2 shrink-0 rounded-full", ok ? "bg-emerald-500" : "bg-rose-500")} />
      {wide && label}
    </span>
  );
}

function Shell() {
  const [wide, setWide] = useSidebar();
  const path = useRouterState({ select: (s) => s.location.pathname });
  return (
    <div className="flex h-full p-2">
      <div className="flex min-w-0 flex-1 overflow-hidden rounded-[14px] border border-edge bg-white shadow-[0_1px_3px_rgba(16,24,40,0.05)]">
        <aside className={cx("flex shrink-0 flex-col border-r border-edge bg-rail pt-[13px] pb-3 transition-[width] duration-150", wide ? "w-[232px] px-3" : "w-[56px] items-center")}>
          <div className={cx("mb-[18px] flex items-center", wide ? "gap-2 pl-1" : "flex-col gap-2")}>
            <span className="flex h-[25px] w-[27px] shrink-0 items-center justify-center rounded-[7px] bg-brand text-[14px] font-semibold text-white">a</span>
            {wide && <span className="min-w-0 flex-1 truncate text-[14px] font-semibold">AmberOS mini</span>}
            <button
              onClick={() => setWide(!wide)}
              aria-label={wide ? "Collapse sidebar" : "Expand sidebar"}
              title={`${wide ? "Collapse" : "Expand"} sidebar ( [ )`}
              className="grid size-7 shrink-0 place-items-center rounded-md text-[#6b6c72] hover:bg-white hover:text-ink"
            >
              {wide ? <PanelLeftClose className="size-4" strokeWidth={1.6} /> : <PanelLeftOpen className="size-4" strokeWidth={1.6} />}
            </button>
          </div>
          <button
            onClick={() => window.dispatchEvent(new Event("open-command-palette"))}
            aria-label="Search and go to (⌘K)"
            title="Search and go to (⌘K)"
            className={cx("mb-2 shrink-0 rounded-lg border border-edge bg-white text-[#6b6c72] hover:text-ink", wide ? "flex h-[30px] items-center gap-2 px-2.5 text-[13px]" : "grid size-[34px] place-items-center")}
          >
            <Search className="size-4 shrink-0" strokeWidth={1.6} />
            {wide && (
              <>
                <span className="flex-1 text-left">Search or go to…</span>
                <kbd className="rounded border border-edge px-1 font-sans text-[10.5px]">⌘K</kbd>
              </>
            )}
          </button>
          <nav className={cx("flex flex-col gap-1", !wide && "items-center gap-2")}>
            {NAV.map(({ to, label, icon: Icon }) => {
              const active = to === "/" ? path === "/" || path.startsWith("/quotations") : path.startsWith(to);
              return (
                <Link
                  key={to}
                  to={to}
                  aria-label={label}
                  title={wide ? undefined : label}
                  className={cx(
                    "rounded-lg border",
                    wide ? "flex h-[30px] items-center gap-2.5 px-2.5 text-[13.5px]" : "grid h-8 w-[34px] place-items-center",
                    active ? "border-edge bg-white font-medium text-ink shadow-[0_1px_2px_rgba(16,24,40,0.06)]" : "border-transparent text-[#55565c] hover:bg-white/70 hover:text-ink",
                  )}
                >
                  <Icon className="size-4 shrink-0" strokeWidth={1.6} />
                  {wide && <span className="truncate">{label}</span>}
                </Link>
              );
            })}
          </nav>
          <div className="mt-auto pt-2">
            <Health wide={wide} />
          </div>
        </aside>
        <div className="relative flex min-w-0 flex-1 overflow-hidden">
          <main className="scroll-thin min-w-0 flex-1 overflow-y-auto">
            <Outlet />
          </main>
          <ChiefDock />
        </div>
      </div>
    </div>
  );
}

const root = createRootRoute({
  component: () => (
    <ConfirmProvider>
      <Shell />
      <CommandPalette />
    </ConfirmProvider>
  ),
});
const page = <P extends string>(path: P, component: () => React.ReactElement | null) => createRoute({ getParentRoute: () => root, path, component });
const text = (s: Record<string, unknown>, key: string) => (typeof s[key] === "string" ? (s[key] as string) : undefined);

const routeTree = root.addChildren([
  page("/", QuotationsPage),
  createRoute({ getParentRoute: () => root, path: "/quotations/$id", component: QuotationPage }),
  page("/negotiations", NegotiationsPage),
  createRoute({ getParentRoute: () => root, path: "/negotiations/$id", component: NegotiationPage }),
  page("/purchase-orders", PurchaseOrdersPage),
  createRoute({ getParentRoute: () => root, path: "/purchase-orders/$id", component: PurchaseOrderPage }),
  createRoute({ getParentRoute: () => root, path: "/products", validateSearch: (s: Record<string, unknown>) => ({ q: text(s, "q") }), component: ProductsPage }),
  page("/suppliers", SuppliersPage),
  createRoute({ getParentRoute: () => root, path: "/ask", validateSearch: (s: Record<string, unknown>) => ({ q: text(s, "q") }), component: AskPage }),
]);
const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
