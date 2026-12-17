# Video walkthrough script (~10 minutes)

Tone: calm demo for reviewers who have not read the repo. Screen: web UI on the left when possible; Inngest dashboard on a second monitor or quick alt-tab for the negotiation beats. Use `MODEL_*=fake` in `.env` so the run is fast, deterministic and needs no API key.

Timing is approximate; pad with silence while uploads or Inngest steps finish.

---

## 0:00–1:00 — Problem and what we built

**Say**

> Fashion brands get supplier quotations as Excel files — merged cells, multiple languages, price tiers in rows or columns, typos in SKUs. They need to compare offers, negotiate with alternate suppliers, handle surprises mid-negotiation, and end with a purchase order auditors can trust.
>
> AmberOS mini is a modular monolith for that loop: parse and match, negotiate with agents, score deterministically, convert to PO. A Chief of Staff and command-K sit on top for questions and navigation.

**Show** Home / sidebar: Quotes, Negotiations, Orders, Products, Partners, Chief of Staff. Mention ⌘K briefly (do not deep-dive yet).

---

## 1:00–4:00 — Demo with an unseen spreadsheet

**Setup (before recording)** Place a fifth XLSX in `fixtures/quotations/` — e.g. copy `quotation_2.xlsx`, change a few SKUs and column headers, or combine tier-in-rows from one fixture with Spanish headers. Do not rehearse this exact file on camera.

**Say**

> The challenge says reviewers may upload a file we have never seen. The parser is not one prompt — it's code that finds the header row, maps columns through a multilingual dictionary, detects tier layout, and runs plausibility checks. The model only maps headers the dictionary misses, and we validate that too.

**Show**

1. Quotes → drop the unseen file.
2. Open the new quotation. Walk **lines**, **tiers**, **payment / lead time** if present.
3. Point at **issues** if any (swapped price/qty, odd totals). *If quotation_4-style swap*: "The Chinese headers had quantity in the price column — we flag that instead of trusting labels."
4. **Ambiguous / unmatched**: resolve one SKU or exclude a line. *If the file is clean*, note that quotation_3 in the repo is the stress test for ambiguous `AP004-GLW-28`.
5. Add a **guidance note**: e.g. "Prioritise lead time; need delivery within 45 days."
6. **Start negotiation** when the UI allows it.

**Say**

> Matching is brand-scoped — we only fuzzy-match inside Valden's catalog so we do not pick a look-alike from another brand. Every line is exact, corrected, ambiguous, or unmatched before we spend tokens negotiating.

---

## 4:00–5:15 — Curveball without restart

**Show** Negotiation page: live transcript, round indicators.

**Say**

> Negotiation runs in Inngest — one function per negotiation, each agent turn is a durable step. If the process crashes or we send a curveball, completed steps are memoised; we do not restart from round zero.

**Show** After round 1, click **Supplier 2 can only fulfill 60%. Re-evaluate**. Optional: flash Inngest UI — `waitForEvent` and new steps after the event.

**Say**

> The requirement was to re-evaluate when a supplier can only fulfil part of the order. The workflow waits for an event, then the brand agent re-plans — for example a split award — using the same structured offers as before.

---

## 5:15–6:15 — Recommendation and purchase order

**Show** Decision / recommendation section when it appears; read one sentence of the brand agent's explanation.

**Say**

> The winner is not vibes — it's a scoring function over landed cost, quality, lead time and payment terms, with weights from your note. The model explains; TypeScript decides.

**Show** **Convert to PO** → PO detail or list. Open purchase orders list; show supplier, totals, link back to negotiation.

**Say**

> Conversion is idempotent — same idempotency key, same PO. Downstream notify and payment milestones fire after commit via Inngest, not inside the HTTP handler.

---

## 6:15–7:45 — Architecture

**Show** README architecture diagram ([README.md](../README.md)) or a simple slide: Web → Hono API → Postgres; Inngest ↔ negotiation / purchasing.

**Say**

> Modular monolith — catalog, quotes, negotiation, purchasing, assistant — each with its own Postgres schema. Modules talk through HTTP handlers and events, not by reaching into each other's tables.
>
> Mastra runs brand and supplier agents; offers go through Zod tools so numbers never come from prose. Inngest gives retries, concurrency and a timeline. Drizzle owns schema; card branches change schema only and migrations land at merge time so parallel factory cards do not fight over migration numbers — ADR-015 through 017 in DECISIONS.

**Optional 15s** ⌘K: type "purchase orders" or a PO id. Chief of Staff: "Why did supplier 3 win?" — emphasize read-only tools and registry-minted links.

---

## 7:45–9:00 — Trade-offs

**Say**

| Choice | Why | Cost |
|--------|-----|------|
| Deterministic parser + checks | Testable on unseen layouts; catches swap traps | More code than "send sheet to Claude" |
| Brand-scoped matching | Wrong SKU → wrong PO | Human step for ambiguous lines |
| Inngest steps per turn | Curveball without restart; Amber-shaped ops | Extra dev process; steps must stay deterministic |
| Scoring in code | Auditable winner | Less "agent magic" in the decision |
| Rules-first ⌘K / CoS | Fast, free, safe navigation | Keyword lists to maintain |
| Factory + merge-time migrations | Parallel AI-built cards | Slower than hand-editing for tiny fixes |

---

## 9:00–9:30 — How the factory built it (~30 seconds)

**Show** Notion board thumbnail or `factory/README.md` — optional terminal: `bun run factory --once`.

**Say**

> We dogfooded Amber's shape: Notion card in To Do, Claude Code in a git worktree, `bun run check`, reviewer agent in JSON, security pass, push and pull request. AmberCop promotes repeated mistakes into prompt rules. Each card got a preview on its own ports and database. The board is the build log.

---

## 9:30–10:00 — Close

**Say**

> You can run it with Bun and Docker — fake models need no key. README has setup, testing a new spreadsheet, and `bun run check` for the full unit suite. DECISIONS has every ADR. Thanks — happy to take questions on parser edge cases or negotiation scoring.

**Show** README links on screen; fade out.