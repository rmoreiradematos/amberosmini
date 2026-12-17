import { useEffect, useState } from "react";
import { recentLogs, subscribeLogs, type ClientEvent } from "../log";
import { cn } from "./ui/utils";

const TONE: Record<ClientEvent["level"], string> = {
  debug: "text-faint",
  info: "text-ink",
  warn: "text-st-progress",
  error: "text-st-risk",
};

function clock(iso: string) {
  return new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** Recent browser events, newest first. Polls stay hidden until asked for. */
export function Activity({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [events, setEvents] = useState<ClientEvent[]>(() => recentLogs());
  const [polls, setPolls] = useState(false);
  useEffect(() => subscribeLogs(() => setEvents(recentLogs().slice())), []);
  if (!open) return null;
  const shown = (polls ? events : events.filter((e) => e.level !== "debug")).slice().reverse();
  return (
    <section className="absolute inset-x-0 bottom-0 z-20 border-t border-edge bg-white shadow-[0_-8px_24px_rgba(16,24,40,0.06)]" aria-label="Activity">
      <header className="flex h-9 items-center gap-3 border-b border-line px-4">
        <span className="text-[13px] font-medium">Activity</span>
        <span className="text-[12px] text-muted">Written by the server logger. Polls are the quiet GETs.</span>
        <label className="ml-auto flex items-center gap-1.5 text-[12px] text-muted">
          <input type="checkbox" checked={polls} onChange={(e) => setPolls(e.target.checked)} />
          Polls
        </label>
        <button type="button" onClick={onClose} className="text-[12px] text-muted hover:text-ink">
          Close
        </button>
      </header>
      <ol className="scroll-thin max-h-[240px] overflow-y-auto px-4 py-2 font-mono text-[12px]">
        {shown.length === 0 && <li className="py-2 text-muted">Nothing yet. Open a page or run an action.</li>}
        {shown.map((event, i) => (
          <li key={`${event.time}-${i}`} className={cn("flex gap-3 py-0.5", TONE[event.level])}>
            <span className="shrink-0 text-faint">{clock(event.time)}</span>
            <span className="w-12 shrink-0 uppercase">{event.level}</span>
            <span className="min-w-0 flex-1 truncate">
              {event.msg}
              {Object.entries(event.fields).map(([key, value]) => (
                <span key={key} className="text-muted">
                  {" "}
                  {key}={String(value)}
                </span>
              ))}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
