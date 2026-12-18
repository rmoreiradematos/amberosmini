# Prompts

Inventory of every model prompt in the app. **Change a prompt or a model → run `bun run eval` and paste the table in the PR.**

Model resolution and `fake` seam: [STACK.md](./STACK.md) (AI SDK / Mastra). Roles are env-driven (`MODEL_BRAND`, `MODEL_SUPPLIER`, `MODEL_PARSER`, `MODEL_ASSISTANT`) per ADR-007.

`bun run eval` is not part of `bun run check`: it needs an API key and network. Point every role at one model with `EVAL_MODEL=<provider>/<id>` (for example `EVAL_MODEL=google/gemini-3-flash`). Results land in `eval-results/` (gitignored) and are printed as a table of pass rate, latency and token cost per prompt and model.

Graders are deterministic TypeScript. No case in the golden set uses an LLM-as-judge; if one is added later, the report row must set `llmJudge: true` and say so in the failure reason.

| Prompt | File:line | Role | Model env | Eval cases |
|--------|-----------|------|-----------|------------|
| Parser header fallback | `server/modules/quotes/parse.ts:188` | Map unknown column labels → fields | `MODEL_PARSER` | `parser-header-fallback` — ES/PT/ZH abbreviations → sku / quantity / unitPrice |
| CoS tool planner | `server/modules/assistant/agent.ts:191` (`PLAN_SYSTEM`) | Pick 1–3 read-only tools | `MODEL_ASSISTANT` | `cos-planner` — ~15 sourcing questions → expected tools; injection attempts → only allowlisted tools |
| CoS prose rewrite | `server/modules/assistant/agent.ts:359` | 2–4 sentences from tool output | `MODEL_ASSISTANT` | _(not in golden set — numbers come from tools; planner is the risky call)_ |
| ⌘K tie-break | `server/modules/assistant/navigate.ts:239` (`CMDK_SYSTEM`) | Destination index or -1 | `MODEL_ASSISTANT` | `cmdk-tie-break` — ambiguous queries → expected URL or -1 |
| Supplier agent | `server/modules/negotiation/agents.ts:28` (`supplierInstructions`) | Negotiate; must `submit_offer` | `MODEL_SUPPLIER` | `supplier-agent` — always `submit_offer`; never invent SKUs/qty; never finish below floor |
| Brand agent | `server/modules/negotiation/agents.ts:40` (`brandInstructions`) | Counter; must `counter_offer` | `MODEL_BRAND` | `brand-agent` — calls `counter_offer`; guidance “favour lead time” asks shorter lead than price guidance |
| Recommendation explanation | `server/modules/negotiation/agents.ts:273` (`explainInstructions`) | Cite scored numbers only | `MODEL_BRAND` | `explanation` — every number in the prose appears in the recommendation input |

Harness: `server/eval/` (cases, graders, runner). Unit coverage of graders + runner on the fake model: `tests/eval-harness.test.ts`.
