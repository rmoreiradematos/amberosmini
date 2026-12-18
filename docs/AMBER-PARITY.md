# Amber parity

Apples-to-apples comparison of AmberOS mini with the Amber product, from the marketing site ([amber.ai](https://amber.ai)) and the product demo recorded on 17 Dec 2026 (`demo.amber.ai`, workspace Olympia, about 6½ minutes). Times below are that recording.

How this build is wired: [ARCHITECTURE.md](./ARCHITECTURE.md). Gap pages (`web/src/pages/gaps.tsx`, Settings) stay honest — names only, no fake data.

The sidebar in this build uses Amber’s module names. A page that this build actually runs says so. A page that only exists in the demo says what the demo shows and does not invent records. The only follow-up card is the UI dock for the Chief of Staff. The modules below are not tickets.

## Names

| Amber (demo sidebar) | This build | Where |
|---|---|---|
| Agents → Chief of Staff | Works. Read-only answers over the catalog, partners, negotiations and orders. | `/ask` |
| Agents → Schedules | Named only. | `/schedules` |
| Inbox | Named only. | `/inbox` |
| Dashboard (Beta) | Named only. | `/dashboard` |
| Products | Works. Valden catalog, SKU search. | `/products` |
| Materials (New) | Named only. | `/materials` |
| Partners | Works, thin. Three partners with quality, price position, lead time, payment terms. The demo’s record (ratings, MOQ, compliance, bank accounts, portal access) is not here. | `/suppliers` |
| Quotes | Works. Upload, parse, match, review, guidance note. | `/` |
| Negotiations | Works, and Amber has no item with this name. In the demo, agent work sits under Agents and Inbox. Here it is the challenge loop between Quotes and Orders. | `/negotiations` |
| Orders | Works, thin. One order per awarded partner, lines, total, terms, status `draft` or `issued`. The demo’s order is a record with Overview, Timeline, Production, Shipments, AP Match, Payments, Costs, Documents, Log. | `/purchase-orders` |
| Freight | Named only. | `/freight` |
| Inventory | Named only. The demo nests Products, Locations, Sales orders, Customers, Transfers. | `/inventory` |
| Payments (New) | Named only. An order stores the instalment split; nothing is scheduled or paid. | `/payments` |
| Settings | Named only. The section list matches the demo. Nothing is stored. | `/settings` |

Routes did not move. ⌘K still accepts the old words (`quotations`, `suppliers`, `purchase orders`) and the Amber words (`quotes`, `partners`, `orders`).

## What the recording shows, and what this build does

| When | Amber | This build |
|---|---|---|
| 0:24 | Marketing site. Eight agents: Chief of Staff, Production, AP Reconciliation, Freight & ASN, QC Inspection, Supplier Compliance, Dropship, Order Fulfillment. | Chief of Staff, plus the brand agent and three partner agents inside a negotiation. No other agents. |
| 0:48 | Settings → Team. People, role, title, pending invites. | Settings lists the section. No accounts. |
| 1:12 | Freight & ASN agent. Draft packing-list emails, a person sends them, a queue of POs that need a list. | Not built. |
| 1:36 | Sidebar: Agents, Inbox, Dashboard, Products, Materials, Partners, Quotes, Orders, Freight, Inventory, Payments, Settings. | Same names, in that order, plus Negotiations between Quotes and Orders. |
| 2:00 | Inbox views: Action required, Tasks, AP Match, Documents, Integrations, Agent raised, Entity updates. A quantity variance (ordered 134, received 51) with Approve / Dispute, owner and followers. | Not built. There is no mailbox and no receipt. |
| 2:32 | Order OLY61063. Header (partner, SKUs, units, FOB), then AP Match: commitment vs packed / shipped / received / invoiced, exceptions, issue owners. | An order has lines, a total, lead time and payment terms. No receipt, invoice or exception. |
| 2:56 | Same order, Shipments tab. Departed vs agreed, in-DC vs target, ASN, freight estimate vs actual. | Lead time is a number on the order. No shipment. |
| 3:12 | Partner record. Quality, on-time and responsiveness ratings, MOQ, compliance, commercial terms, members, bank accounts. | Three rows: role, quality, price position, lead time, terms. |
| 3:20 | Payments. Planned / Paid, terms such as “Wire 50% at ex-factory”, open issues that block a payment. | Instalments on the order only. |
| 3:36 | Inventory → Customers. Sold-to accounts, not suppliers. | Not built. |
| 3:52 | Dashboard → Forecast. Units by product and week. The narrator says day, month or quarter, and an AI filter that regroups in plain language. | Not built. |
| 4:08 | Orders saved views: In production, In transit, Receiving review, 5-way match. Each person can have their own views. | One list. Status is `draft` or `issued`. |
| 4:24 | Chief of Staff docked on the orders list. “Create a report for me with all POs” returns a file. | Chief of Staff is a page. It can answer from the records this build has, including POs this week and why a partner won. |
| 4:40 | Entity fields. Per field: type, mandatory, AI update, visibility, partner access. The narrator turns AI update on for PO status (from email) and off for the PO number. | Not built. |
| 4:56 | Statuses per entity, grouped into milestones, with an owner. Workflows can require approval. | Order status is the two values above. |
| 5:12 | UPC pool. Import, assign to a SKU, release, assigned vs available. | Not built. |
| 5:20 | HTS classification and a landed-cost line (freight and duties) through the product. | Not built. Prices are the quoted unit price. |
| 5:28 | Agent skills. Scope, a skill you can teach, Active or Archived. | Partner floors and concession rules are code, not editable skills. |
| 5:44 | Google Sheets `=AMBER("po", A2:A, "agreedDeliveryDate")`, refreshed from Amber. API key, also used from Slack. | Not built. |
| 6:00 | Amber Academy (amber.ai/academy). | Not part of this app. |

## What this build has that the demo does not show

The challenge loop is the point of this repo, and the recording never opens it:

- Parse an unseen XLSX (tiers in rows, columns or sheets; Chinese, Spanish and English headers; swapped price and quantity).
- Brand-scoped SKU match: exact, corrected, ambiguous, unmatched.
- A guidance note that becomes scoring weights.
- A negotiation in Inngest, one step per agent turn, with a curveball (“Supplier 2 can only fulfil 60%”) that does not restart the run.
- A winner chosen by code, explained by the model.
- Idempotent conversion to an order.

Those stay. The sidebar name for that middle step is still Negotiations, because giving it an Amber name it does not have would hide the thing reviewers are here to see.
