/**
 * Chief of Staff chat — full page (/ask) or right-hand dock beside another page.
 * Same threads, read-only tools and guard; messages share the assistant API.
 */
import { Fragment, useEffect, useRef, useState } from "react";
import { ArrowUp, ChevronDown, ChevronRight, Download, FileSpreadsheet, MessageSquare, SquarePen, Terminal, X } from "lucide-react";
import { ago, api, queryClient, useApi } from "../lib";
import { Spark, cx } from "../ui";

type Table = { title: string; columns: string[]; rows: (string | number)[][]; links?: (string | null)[] };
type FileRef = { id: string; name: string; kind: "csv"; rows: number };
type Msg = { id: string; role: "user" | "assistant"; content: string; steps: { label: string; detail: string }[]; tables: Table[]; files: FileRef[]; model: string | null; pending?: boolean };
type Thread = { id: string; title: string; updatedAt: string };

const SUGGESTIONS = [
  { text: "Compare the suppliers: quality, lead time and payment terms", icon: MessageSquare },
  { text: "Which SKUs are in the OPP027 family?", icon: MessageSquare },
  { text: "How big is the catalog?", icon: MessageSquare },
  { text: "Export the suppliers as CSV", icon: MessageSquare },
];

/** Just enough markdown for the agent: paragraphs, bullets, **bold** and `code`. */
function Md({ text }: { text: string }) {
  const inline = (s: string) =>
    s.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((p, i) =>
      p.startsWith("**") ? (
        <strong key={i} className="font-semibold">
          {p.slice(2, -2)}
        </strong>
      ) : p.startsWith("`") ? (
        <code key={i} className="rounded bg-chip px-1 font-mono text-[12px]">
          {p.slice(1, -1)}
        </code>
      ) : (
        <Fragment key={i}>{p}</Fragment>
      ),
    );
  return (
    <div className="space-y-2">
      {text.split(/\n{2,}/).map((block, i) => {
        const lines = block.split("\n");
        if (lines.every((l) => /^\s*([-•*]|\d+\.)\s/.test(l)))
          return (
            <ul key={i} className="list-disc space-y-1 pl-5">
              {lines.map((l, j) => (
                <li key={j}>{inline(l.replace(/^\s*([-•*]|\d+\.)\s/, ""))}</li>
              ))}
            </ul>
          );
        return (
          <p key={i}>
            {lines.map((l, j) => (
              <Fragment key={j}>
                {j > 0 && <br />}
                {inline(l)}
              </Fragment>
            ))}
          </p>
        );
      })}
    </div>
  );
}

function DataTable({ t }: { t: Table }) {
  const [all, setAll] = useState(false);
  const rows = all ? t.rows : t.rows.slice(0, 8);
  return (
    <div className="overflow-hidden rounded-[10px] border border-edge">
      <div className="flex items-center justify-between border-b border-line bg-group px-3 py-1.5 text-[12px] font-semibold">
        {t.title}
        <span className="font-normal text-muted">{t.rows.length} rows</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-[12.5px]">
          <thead>
            <tr className="text-left text-[11.5px] text-muted">
              {t.columns.map((c) => (
                <th key={c} className="px-3 py-1.5 font-medium whitespace-nowrap">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className="border-t border-line">
                {r.map((v, j) => (
                  <td key={j} className={cx("px-3 py-1.5 align-top", j === 0 ? "font-medium whitespace-nowrap" : "text-[#37383f]", typeof v === "number" && "num text-right")}>
                    {j === 0 && t.links?.[i] ? (
                      <a href={t.links[i]!} className="text-st-new hover:underline">
                        {v}
                      </a>
                    ) : (
                      v
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {t.rows.length > 8 && (
        <button onClick={() => setAll(!all)} className="w-full border-t border-line py-1.5 text-[12px] text-muted hover:bg-hover hover:text-ink">
          {all ? "Show fewer" : `Show all ${t.rows.length} rows`}
        </button>
      )}
    </div>
  );
}

function Steps({ steps }: { steps: Msg["steps"] }) {
  const [open, setOpen] = useState(false);
  if (!steps.length) return null;
  return (
    <div className="text-[12.5px]">
      <button onClick={() => setOpen(!open)} aria-expanded={open} className="flex items-center gap-1.5 text-muted hover:text-ink">
        <Terminal className="size-3.5" /> Ran code and retrieved data · {steps.length} step{steps.length === 1 ? "" : "s"}
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
      </button>
      {open && (
        <ol className="mt-1.5 space-y-1.5 border-l border-edge pl-3">
          {steps.map((s, i) => (
            <li key={i}>
              <div className="text-[#37383f]">{s.label}</div>
              <div className="font-mono text-[11px] text-muted">{s.detail}</div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function Files({ files }: { files: FileRef[] }) {
  if (!files.length) return null;
  return (
    <div className="space-y-1.5">
      {files.map((f) => (
        <div key={f.id} className="flex items-center gap-2.5 rounded-[10px] border border-edge bg-white px-3 py-2">
          <FileSpreadsheet className="size-4 shrink-0 text-[#2e936b]" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-medium">{f.name}</div>
            <div className="text-[11.5px] text-muted">CSV · {f.rows} rows</div>
          </div>
          <a href={`/api/assistant/files/${f.id}/pdf`} download={`${f.name.replace(/\.csv$/, "")}.pdf`} aria-label={`Download ${f.name.replace(/\.csv$/, "")} as PDF`} className="inline-flex h-7 items-center gap-1 rounded-md border border-edge px-2.5 text-[12.5px] hover:bg-hover">
            <Download className="size-3.5" /> PDF
          </a>
          <a href={`/api/assistant/files/${f.id}`} download={f.name} aria-label={`Download ${f.name}`} className="inline-flex h-7 items-center gap-1 rounded-md border border-edge px-2.5 text-[12.5px] hover:bg-hover">
            <Download className="size-3.5" /> CSV
          </a>
        </div>
      ))}
    </div>
  );
}

export type ChiefOfStaffProps = {
  /** Full /ask page, or a right dock beside another page. */
  variant?: "page" | "dock";
  /** Visible page name above the dock composer (Quotes, Orders, …). */
  pageLabel?: string | null;
  onClose?: () => void;
  /** ⌘K hand-off: ask this once (page variant only). */
  initialQuestion?: string | null;
  onInitialQuestionConsumed?: () => void;
};

export function ChiefOfStaff({ variant = "page", pageLabel = null, onClose, initialQuestion = null, onInitialQuestionConsumed }: ChiefOfStaffProps) {
  const dock = variant === "dock";
  const { data: threads = [] } = useApi<Thread[]>("/assistant/threads");
  const [threadId, setThreadId] = useState<string | null>(null);
  const { data: saved = [] } = useApi<Msg[]>(threadId ? `/assistant/threads/${threadId}` : null);
  const [local, setLocal] = useState<Msg[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const sentHanded = useRef<string | null>(null);
  const msgs = [...saved, ...local.filter((l) => !saved.some((s) => s.id === l.id))];

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [msgs.map((m) => m.id).join()]);

  const send = async (q: string) => {
    if (!q.trim() || busy) return;
    setText("");
    setBusy(true);
    setLocal([
      { id: "local-q", role: "user", content: q, steps: [], tables: [], files: [], model: null },
      { id: "local-a", role: "assistant", content: "", steps: [], tables: [], files: [], model: null, pending: true },
    ]);
    try {
      const r = await api.post<{ thread: Thread; user: Msg; answer: Msg }>("/assistant/messages", { threadId, text: q });
      setLocal([r.user, r.answer]);
      queryClient.setQueryData([`/assistant/threads/${r.thread.id}`], (old: Msg[] | undefined) => [...(old ?? []).filter((m) => m.id !== r.user.id && m.id !== r.answer.id), r.user, r.answer]);
      setThreadId(r.thread.id);
      await queryClient.invalidateQueries({ queryKey: ["/assistant/threads"] });
    } catch (e) {
      setLocal((l) => l.map((m) => (m.pending ? { ...m, pending: false, content: `Something went wrong: ${(e as Error).message}` } : m)));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!initialQuestion || sentHanded.current === initialQuestion || busy) return;
    sentHanded.current = initialQuestion;
    setThreadId(null);
    setLocal([]);
    onInitialQuestionConsumed?.();
    void send(initialQuestion);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialQuestion, busy]);

  const newChat = () => {
    setThreadId(null);
    setLocal([]);
  };

  const composer = (
    <form
      className={cx(dock ? "w-full px-3 pb-3" : "mx-auto w-full max-w-[780px] px-4 pb-4")}
      onSubmit={(e) => {
        e.preventDefault();
        void send(text);
      }}
    >
      {dock && pageLabel && (
        <p data-testid="chief-dock-page" className="mb-1.5 truncate px-0.5 text-[12px] font-medium text-muted">
          {pageLabel}
        </p>
      )}
      <div className="flex items-end gap-2 rounded-2xl border border-edge bg-white p-2 shadow-[0_1px_3px_rgba(16,24,40,0.06)] focus-within:border-stone-400">
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send(text);
            }
          }}
          rows={1}
          aria-label="Message the Chief of Staff"
          placeholder={msgs.length ? "Follow up: “export that as CSV”…" : "Ask about suppliers, products, negotiations or purchase orders…"}
          className="max-h-40 min-h-[36px] flex-1 resize-none bg-transparent px-2 py-1.5 text-[14px] outline-none"
        />
        <button type="submit" aria-label="Send" disabled={busy || !text.trim()} className="grid size-8 shrink-0 place-items-center rounded-full bg-brand text-white disabled:opacity-30">
          <ArrowUp className="size-4" />
        </button>
      </div>
      {!dock && (
        <p className="mt-1.5 text-center text-[11px] text-muted">Read-only: answers come from your records; the model never writes data.</p>
      )}
    </form>
  );

  const chatBody = (
    <div className={cx("scroll-thin flex-1 overflow-y-auto", dock && "min-h-0")}>
      <div className={cx("space-y-6", dock ? "px-3 py-4" : "mx-auto max-w-[780px] px-5 py-6")}>
        {!msgs.length && (
          <div className={dock ? "pt-4" : "pt-[10vh]"}>
            <div className="text-center">
              <Spark className="mx-auto size-6 text-ai" />
              <h1 className={cx("mt-2 font-semibold tracking-[-0.01em]", dock ? "text-[16px]" : "text-[20px]")}>What do you want to know?</h1>
              <p className="mt-1 text-[13px] text-muted">Answers come from your records. Ask for a table, then export it as CSV or PDF.</p>
            </div>
            {!dock && (
              <div className="mx-auto mt-6 grid max-w-[560px] gap-2">
                {SUGGESTIONS.map((s) => (
                  <button key={s.text} onClick={() => void send(s.text)} className="flex items-center gap-2.5 rounded-[10px] border border-edge px-3 py-2.5 text-left text-[13.5px] hover:bg-hover">
                    <s.icon className="size-4 shrink-0 text-[#6b6c72]" />
                    {s.text}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {msgs.map((m) =>
          m.role === "user" ? (
            <div key={m.id} className="ml-auto w-fit max-w-[80%] rounded-2xl rounded-br-md bg-[#f1f1f3] px-3.5 py-2 text-[14px]">
              {m.content}
            </div>
          ) : (
            <div key={m.id} className="space-y-3 text-[14px] leading-relaxed" data-testid="answer">
              <div className="flex items-center gap-1.5 text-[12.5px] font-semibold">
                <span className="grid size-5 place-items-center rounded-md bg-brand text-white">
                  <Spark className="size-2.5" />
                </span>
                Chief of Staff
              </div>
              {m.pending ? (
                <div className="flex items-center gap-2 text-[13px] text-muted">
                  <span className="pulse-dot size-2 rounded-full bg-ai" /> Planning, then running tools on your records…
                </div>
              ) : (
                <>
                  <Steps steps={m.steps} />
                  <Md text={m.content} />
                  {m.tables.map((t, i) => (
                    <DataTable key={i} t={t} />
                  ))}
                  <Files files={m.files} />
                  {m.model && <div className="text-[11px] text-muted">{m.model === "rules" ? "Planned by rules · numbers computed from records" : `Planned by ${m.model} · numbers computed from records`}</div>}
                </>
              )}
            </div>
          ),
        )}
        <div ref={end} />
      </div>
    </div>
  );

  if (dock) {
    return (
      <div data-testid="chief-dock" className="flex h-full min-h-0 w-full flex-col bg-white">
        <div className="flex h-[47px] shrink-0 items-center justify-between border-b border-edge pr-2 pl-3">
          <span className="flex items-center gap-2 text-[14px] font-semibold">
            <span className="grid size-6 place-items-center rounded-md bg-brand text-white">
              <Spark className="size-3" />
            </span>
            Chief of Staff
          </span>
          <div className="flex items-center gap-0.5">
            <button onClick={newChat} aria-label="New chat" title="New chat" className="grid size-7 place-items-center rounded-md text-[#55565c] hover:bg-[#f5f5f6] hover:text-ink">
              <SquarePen className="size-4" />
            </button>
            {onClose && (
              <button onClick={onClose} aria-label="Close Chief of Staff" title="Close" className="grid size-7 place-items-center rounded-md text-[#55565c] hover:bg-[#f5f5f6] hover:text-ink">
                <X className="size-4" />
              </button>
            )}
          </div>
        </div>
        {threads.length > 0 && (
          <nav aria-label="Conversations" className="scroll-thin max-h-[88px] shrink-0 space-y-0.5 overflow-y-auto border-b border-edge px-2 py-1.5">
            {threads.map((t) => (
              <button
                key={t.id}
                onClick={() => {
                  setThreadId(t.id);
                  setLocal([]);
                }}
                aria-current={t.id === threadId}
                className={cx("w-full rounded-md px-2 py-1 text-left", t.id === threadId ? "bg-[#f5f5f6]" : "hover:bg-[#f5f5f6]")}
              >
                <div className="truncate text-[12.5px]">{t.title}</div>
              </button>
            ))}
          </nav>
        )}
        {chatBody}
        <div className="shrink-0 border-t border-edge pt-2">{composer}</div>
      </div>
    );
  }

  return (
    <div className="flex h-full">
      <aside className="flex w-[232px] shrink-0 flex-col border-r border-edge bg-[#fbfbfc]">
        <div className="flex h-[47px] shrink-0 items-center justify-between border-b border-edge pr-2 pl-4">
          <span className="flex items-center gap-2 text-[14px] font-semibold">
            <span className="grid size-6 place-items-center rounded-md bg-brand text-white">
              <Spark className="size-3" />
            </span>
            Chief of Staff
          </span>
          <button onClick={newChat} aria-label="New chat" title="New chat" className="grid size-7 place-items-center rounded-md text-[#55565c] hover:bg-white hover:text-ink">
            <SquarePen className="size-4" />
          </button>
        </div>
        <nav aria-label="Conversations" className="scroll-thin flex-1 space-y-0.5 overflow-y-auto p-2">
          {!threads.length && <div className="px-2 py-3 text-[12.5px] text-muted">Your conversations show up here.</div>}
          {threads.map((t) => (
            <button
              key={t.id}
              onClick={() => {
                setThreadId(t.id);
                setLocal([]);
              }}
              aria-current={t.id === threadId}
              className={cx("w-full rounded-md px-2.5 py-1.5 text-left", t.id === threadId ? "bg-white shadow-[0_0_0_1px_var(--color-edge)]" : "hover:bg-white")}
            >
              <div className="truncate text-[13px]">{t.title}</div>
              <div className="text-[11px] text-muted">{ago(t.updatedAt)}</div>
            </button>
          ))}
        </nav>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        {chatBody}
        {composer}
      </div>
    </div>
  );
}
