import { QueryClientProvider } from "@tanstack/react-query";
import { Link, Outlet, RouterProvider, createRootRoute, createRoute, createRouter, useRouterState } from "@tanstack/react-router";
import { Box, FileText, Handshake, Package, PanelLeftClose, PanelLeftOpen, Search, Sparkles, Users, type LucideIcon } from "lucide-react";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Activity } from "./components/activity";
import { CommandPalette } from "./components/command-palette";
import { clientLog, pageLabel } from "./log";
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

/** Screens the challenge brief actually asks for, plus the catalog and the partners the agents negotiate with. */
type NavItem = { to: string; label: string; icon: LucideIcon };

const NAV: NavItem[] = [
  { to: "/", label: "Quotes", icon: FileText },
  { to: "/negotiations", label: "Negotiations", icon: Handshake },
  { to: "/purchase-orders", label: "Orders", icon: Package },
  { to: "/products", label: "Products", icon: Box },
  { to: "/suppliers", label: "Partners", icon: Users },
  { to: "/ask", label: "Chief of Staff", icon: Sparkles },
];

function navActive(path: string, to: string) {
  if (to === "/") return path === "/" || path.startsWith("/quotations");
  if (to === "/suppliers") return path.startsWith("/suppliers");
  if (to === "/purchase-orders") return path.startsWith("/purchase-orders");
  return path === to || path.startsWith(`${to}/`);
}

/** Labeled sidebar by default, so the Amber module names are on screen. "[" toggles the rail. */
function useSidebar() {
  const read = () => {
    try {
      return localStorage.getItem("sidebar") !== "narrow";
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
  const [activity, setActivity] = useState(false);
  const path = useRouterState({ select: (s) => s.location.pathname });
  useEffect(() => {
    clientLog("info", "opened page", { page: pageLabel(path), path });
  }, [path]);
  return (
    <div className="relative flex h-full bg-white">
      <aside className={cx("flex shrink-0 flex-col border-r border-edge bg-[#f6f6f7] pt-3 pb-3 transition-[width] duration-150", wide ? "w-[232px] px-2" : "w-[56px] items-center px-1.5")}>
        <div className={cx("mb-2 flex items-center", wide ? "gap-2 px-1.5" : "flex-col gap-2")}>
          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-brand text-[13px] font-semibold text-white">V</span>
          {wide && (
            <span className="min-w-0 flex-1 truncate text-[14px] font-semibold" title="Workspace. The demo calls this Olympia; this build is the Valden brand.">
              Valden
            </span>
          )}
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
          className={cx("mb-2 shrink-0 rounded-lg border border-edge bg-white text-[#6b6c72] hover:text-ink", wide ? "mx-1 flex h-[30px] items-center gap-2 px-2.5 text-[13px]" : "grid size-[34px] place-items-center")}
        >
          <Search className="size-4 shrink-0" strokeWidth={1.6} />
          {wide && (
            <>
              <span className="flex-1 text-left">Search</span>
              <kbd className="rounded border border-edge px-1 font-sans text-[10.5px]">⌘K</kbd>
            </>
          )}
        </button>
        <nav className={cx("scroll-thin flex flex-1 flex-col gap-0.5 overflow-y-auto", !wide && "items-center gap-1.5")}>
          {NAV.map(({ to, label, icon: Icon }) => {
            const active = navActive(path, to);
            return (
              <Link
                key={to}
                to={to}
                aria-label={label}
                title={wide ? undefined : label}
                className={cx(
                  "rounded-lg",
                  wide ? "flex h-[30px] items-center gap-2.5 px-2.5 text-[13.5px]" : "grid h-8 w-[34px] place-items-center",
                  active ? "bg-white font-medium text-ink shadow-[0_1px_2px_rgba(16,24,40,0.06)]" : "text-[#3c3d42] hover:bg-white/80 hover:text-ink",
                )}
              >
                <Icon className="size-4 shrink-0" strokeWidth={1.6} />
                {wide && <span className="truncate">{label}</span>}
              </Link>
            );
          })}
        </nav>
        <div className="mt-2 flex flex-col gap-1 pt-2">
          <button
            type="button"
            onClick={() => setActivity((v) => !v)}
            aria-pressed={activity}
            aria-label="Activity"
            title="Activity"
            className={cx("rounded-lg text-[12px] text-muted hover:bg-white hover:text-ink", wide ? "px-2.5 py-1 text-left" : "grid h-8 w-[34px] place-items-center")}
          >
            {wide ? "Activity" : "•"}
          </button>
          <Health wide={wide} />
        </div>
      </aside>
      <main className="scroll-thin min-w-0 flex-1 overflow-y-auto bg-white">
        <Outlet />
      </main>
      <Activity open={activity} onClose={() => setActivity(false)} />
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
