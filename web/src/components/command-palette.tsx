/**
 * ⌘K: type where you want to go, in any words. Enter goes to the first result;
 * ↑↓ moves through the list. Pause after typing and the modules appear as
 * filters (Tab cycles them). Rules answer instantly. The model is asked only
 * when the rules aren't sure (no strong match), and its pick arrives a moment
 * later, marked "AI". Text the guard refuses (prompt injection, or nothing to
 * do with the supply chain) never reaches the model or the Chief of Staff.
 */
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useRouter } from "@tanstack/react-router";
import { ArrowRight, CornerDownLeft, Search, ShieldAlert, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib";
import { cn as cx } from "./ui/utils";

type Dest = { title: string; subtitle: string; url: string; module: string; score: number; via: "rules" | "model" };

const ALL_MODULES = ["Quotations", "Negotiations", "Purchase orders", "Products", "Suppliers", "Chief of Staff"];

/** Where each module lives, for the empty state: every module, one keystroke away. */
const HOME: Record<string, string> = {
  Quotations: "/",
  Negotiations: "/negotiations",
  "Purchase orders": "/purchase-orders",
  Products: "/products",
  Suppliers: "/suppliers",
  "Chief of Staff": "/ask",
};

export function CommandPalette() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [results, setResults] = useState<Dest[]>([]);
  const [loadedFor, setLoadedFor] = useState("");
  const [aiPick, setAiPick] = useState<Dest | null>(null);
  const [active, setActive] = useState(0);
  const [module, setModule] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [source, setSource] = useState<"rules" | "asking" | "model" | null>(null);
  const [intent, setIntent] = useState("");
  const seq = useRef(0);

  /** Client-side allowlist mirror: never history.push an absolute / off-app URL. */
  const canNavigate = (url: string) => {
    if (!url.startsWith("/") || url.startsWith("//")) return false;
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return false;
    if (url.includes("..") || url.includes("\\")) return false;
    return true;
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("open-command-palette", onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("open-command-palette", onOpen);
    };
  }, []);

  useEffect(() => {
    if (!open) {
      setText("");
      setResults([]);
      setLoadedFor("");
      setAiPick(null);
      setModule(null);
      setActive(0);
      setPaused(false);
      setBlocked(null);
      setSource(null);
      setIntent("");
    }
  }, [open]);

  // Rules: right away (short debounce). The model: only after a pause, and never blocks.
  useEffect(() => {
    if (!open) return;
    const id = ++seq.current;
    setPaused(false);
    setAiPick(null);
    type Nav = { results: Dest[]; decided: boolean; blocked: string | null; intent?: string };
    let nav: Promise<Nav | null> = Promise.resolve(null);
    const fast = setTimeout(() => {
      if (!text.trim()) {
        setResults([]);
        setBlocked(null);
        setSource(null);
        setIntent("");
        return;
      }
      nav = api.get<Nav>(`/navigate?q=${encodeURIComponent(text)}${module ? `&module=${encodeURIComponent(module)}` : ""}`);
      nav.then((r) => {
        if (!r || id !== seq.current) return;
        setResults(r.results.filter((d) => canNavigate(d.url)));
        setBlocked(r.blocked);
        setIntent(r.intent ?? "");
        setSource(r.blocked ? null : "rules");
        setLoadedFor(text);
        setActive(0);
      });
    }, 90);
    const pause = setTimeout(async () => {
      if (id !== seq.current || !text.trim()) return;
      setPaused(true);
      // The model only when the rules weren't sure, and never for text the guard refused.
      const r = await nav.catch(() => null);
      if (!r || r.blocked || r.decided || id !== seq.current) return;
      setSource("asking");
      try {
        const m = await api.get<{ pick: Dest | null }>(`/navigate/ai?q=${encodeURIComponent(text)}${module ? `&module=${encodeURIComponent(module)}` : ""}`);
        if (id !== seq.current) return;
        if (m.pick && (!module || m.pick.module === module)) {
          setAiPick(m.pick);
          setSource("model");
        } else setSource("rules");
      } catch {
        if (id === seq.current) setSource("rules");
      }
    }, 700);
    return () => {
      clearTimeout(fast);
      clearTimeout(pause);
    };
  }, [text, module, open]);

  const list = useMemo(() => {
    if (!text.trim()) return ALL_MODULES.filter((m) => !module || m === module).map<Dest>((m) => ({ title: m, subtitle: "Go to module", url: HOME[m]!, module: m, score: 0, via: "rules" }));
    const rest = results.filter((r) => r.url !== aiPick?.url);
    return aiPick ? [aiPick, ...rest] : rest;
  }, [text, results, aiPick, module]);

  // Module chips: counts from the current results; shown when empty, or after a pause in typing.
  const counts = useMemo(() => {
    const c = new Map<string, number>();
    for (const r of results) c.set(r.module, (c.get(r.module) ?? 0) + 1);
    return c;
  }, [results]);
  const showChips = !text.trim() || paused || !!module;

  const go = (d: Dest | undefined) => {
    if (!d) return;
    // Hand cleaned intent (not raw injection) to Chief of Staff when needed.
    let url = d.url;
    const askQ = intent || text.trim();
    if (askQ && (d.module === "Chief of Staff" || url === "/ask" || url.startsWith("/ask?"))) {
      if (!/[?&]q=/.test(url)) url = `/ask?q=${encodeURIComponent(askQ)}`;
    }
    if (!canNavigate(url)) {
      console.warn("[⌘K] blocked navigation to non-allowlisted URL", url);
      return;
    }
    setOpen(false);
    if (url.startsWith("/ask")) {
      const q = new URLSearchParams(url.split("?")[1] ?? "").get("q") ?? undefined;
      void router.navigate({ to: "/ask", search: { q } });
      return;
    }
    router.history.push(url);
  };
  const cycleModule = (dir: 1 | -1) => {
    const opts = [null, ...ALL_MODULES.filter((m) => !text.trim() || counts.has(m) || m === module)];
    const i = opts.indexOf(module);
    setModule(opts[(i + dir + opts.length) % opts.length] ?? null);
  };

  return (
    <DialogPrimitive.Root open={open} onOpenChange={setOpen}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-ink/25 backdrop-blur-[1px]" />
        <DialogPrimitive.Content aria-describedby={undefined} className="fixed top-[14vh] left-1/2 z-50 w-[640px] max-w-[94vw] -translate-x-1/2 overflow-hidden rounded-xl border border-edge bg-white shadow-[0_24px_60px_rgba(16,24,40,0.22)]">
          <DialogPrimitive.Title className="sr-only">Go to</DialogPrimitive.Title>
          <div className="flex items-center gap-2.5 border-b border-line px-4">
            <Search className="size-4 shrink-0 text-muted" />
            {module && (
              <button onClick={() => setModule(null)} className="shrink-0 rounded-md bg-brand px-1.5 py-0.5 text-[11.5px] font-medium text-white" aria-label={`Remove filter ${module}`}>
                {module} ×
              </button>
            )}
            <input
              autoFocus
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActive((a) => Math.min(a + 1, list.length - 1));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActive((a) => Math.max(a - 1, 0));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  // Typed and pressed Enter at once: resolve now and go to the first result.
                  if (text.trim() && loadedFor !== text) {
                    void api.get<{ results: Dest[]; blocked: string | null }>(`/navigate?q=${encodeURIComponent(text)}${module ? `&module=${encodeURIComponent(module)}` : ""}`).then((r) => {
                      if (r.blocked) {
                        setResults([]);
                        setBlocked(r.blocked);
                        setLoadedFor(text);
                      } else go(r.results[0]);
                    });
                    return;
                  }
                  if (blocked) return;
                  go(list[active] ?? list[0]);
                } else if (e.key === "Tab") {
                  e.preventDefault();
                  cycleModule(e.shiftKey ? -1 : 1);
                } else if (e.key === "Backspace" && !text && module) setModule(null);
              }}
              placeholder="Where do you want to go? “negotiations”, “OPP027”, “which supplier is fastest?”…"
              aria-label="Where do you want to go?"
              role="combobox"
              aria-expanded
              aria-controls="cmdk-list"
              aria-activedescendant={list[active] ? `cmdk-${active}` : undefined}
              className="h-[52px] min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-faint"
            />
          </div>

          {showChips && (
            <div role="group" aria-label="Filter by module" className="flex flex-wrap gap-1.5 border-b border-line px-4 py-2">
              {ALL_MODULES.filter((m) => !text.trim() || counts.has(m) || m === module).map((m) => (
                <button
                  key={m}
                  onClick={() => setModule(module === m ? null : m)}
                  aria-pressed={module === m}
                  className={cx("rounded-full border px-2.5 py-0.5 text-[12px]", module === m ? "border-brand bg-brand text-white" : "border-edge text-[#37383f] hover:bg-hover")}
                >
                  {m}
                  {text.trim() && counts.get(m) ? <span className="ml-1 opacity-60">{counts.get(m)}</span> : null}
                </button>
              ))}
            </div>
          )}

          <ul id="cmdk-list" role="listbox" aria-label="Destinations" className="scroll-thin max-h-[52vh] overflow-y-auto p-1.5">
            {blocked && text.trim() && (
              <li role="alert" className="flex items-start gap-2 px-3 py-5 text-[13px] text-[#55565c]">
                <ShieldAlert className="mt-0.5 size-4 shrink-0 text-st-risk" />
                {blocked}
              </li>
            )}
            {!blocked && list.length === 0 && text.trim() && <li className="px-3 py-6 text-center text-[13px] text-muted">Looking…</li>}
            {(blocked && text.trim() ? [] : list).map((d, i) => (
              <li
                key={d.url + i}
                id={`cmdk-${i}`}
                role="option"
                aria-selected={i === active}
                onMouseEnter={() => setActive(i)}
                onClick={() => go(d)}
                className={cx("flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2", i === active ? "bg-select" : "")}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 truncate text-[13.5px] font-medium">
                    {d.via === "model" && (
                      <span className="inline-flex items-center gap-0.5 rounded bg-ai-soft px-1 text-[10.5px] font-semibold text-ai">
                        <Sparkles className="size-2.5" /> AI
                      </span>
                    )}
                    {d.title}
                  </div>
                  <div className="truncate text-[12px] text-muted">{d.subtitle}</div>
                </div>
                <span className="shrink-0 rounded-md bg-chip px-1.5 py-0.5 text-[11px] text-[#55565c]">{d.module}</span>
                {i === active ? <CornerDownLeft className="size-3.5 shrink-0 text-muted" /> : <ArrowRight className="size-3.5 shrink-0 text-transparent" />}
              </li>
            ))}
          </ul>
          <div className="flex items-center gap-3 border-t border-line bg-[#fafafb] px-4 py-2 text-[11.5px] text-muted">
            <span>↵ go to first</span>
            <span>↑↓ choose</span>
            <span>Tab filter by module</span>
            <span>esc close</span>
            <span className="ml-auto" aria-live="polite">
              {blocked && text.trim() ? "Blocked by the guard" : source === "rules" ? "Matched by rules · no AI used" : source === "asking" ? "Not sure: asking AI…" : source === "model" ? "AI pick on top" : "Pause typing to see modules"}
            </span>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
