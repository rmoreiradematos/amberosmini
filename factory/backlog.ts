import { markdownToBlocks } from "./markdown";
import { notionApi, notionId } from "./notion";

/**
 * Turns docs/BACKLOG.md into cards: every `## ` section becomes a page in the
 * board's first column (Triage), with the section body as the card's text.
 * Cards whose title already exists on the board are skipped, so it is safe to
 * run again after adding sections.
 */
export type BacklogCard = { title: string; body: string };

export function parseBacklog(markdown: string): BacklogCard[] {
  return markdown
    .split(/^## /m)
    .slice(1)
    .map((section) => {
      const [title, ...rest] = section.split("\n");
      return { title: title!.trim(), body: rest.join("\n").trim() };
    })
    .filter((c) => c.title);
}

type Property = { type: string; name?: string };
type DataSource = { properties: Record<string, Property> };
type Page = { properties: Record<string, { type: string; title?: { plain_text: string }[] }> };
type Query = { results: Page[]; has_more: boolean; next_cursor: string | null };

export async function createBacklogCards(opts: { token: string; database: string; statusProperty: string; status: string; cards: BacklogCard[]; log?: (m: string) => void }) {
  const call = notionApi(opts.token);
  const log = opts.log ?? (() => {});
  const db = await call<{ data_sources: { id: string }[] }>("GET", `/databases/${notionId(opts.database)}`);
  const source = db.data_sources[0]!.id;
  const schema = await call<DataSource>("GET", `/data_sources/${source}`);
  const titleProp = Object.entries(schema.properties).find(([, p]) => p.type === "title")![0];
  const status = schema.properties[opts.statusProperty];
  if (!status) throw new Error(`The board has no "${opts.statusProperty}" property`);

  const existing = new Set<string>();
  let cursor: string | null = null;
  do {
    const r: Query = await call("POST", `/data_sources/${source}/query`, { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
    for (const page of r.results) existing.add((page.properties[titleProp]?.title ?? []).map((t) => t.plain_text).join(""));
    cursor = r.has_more ? r.next_cursor : null;
  } while (cursor);

  let created = 0;
  for (const card of opts.cards) {
    if (existing.has(card.title)) {
      log(`· exists: ${card.title}`);
      continue;
    }
    const blocks = markdownToBlocks(card.body);
    const page = await call<{ id: string }>("POST", "/pages", {
      parent: { type: "data_source_id", data_source_id: source },
      properties: {
        [titleProp]: { title: [{ text: { content: card.title } }] },
        [opts.statusProperty]: { [status.type]: { name: opts.status } },
      },
      children: blocks.slice(0, 100),
    });
    for (let i = 100; i < blocks.length; i += 100) await call("PATCH", `/blocks/${page.id}/children`, { children: blocks.slice(i, i + 100) });
    created++;
    log(`✓ ${card.title}`);
  }
  return created;
}

if (import.meta.main) {
  const token = process.env.NOTION_TOKEN;
  const database = process.env.NOTION_DATABASE;
  if (!token || !database) throw new Error("Set NOTION_TOKEN and NOTION_DATABASE in .env");
  const cards = parseBacklog(await Bun.file(new URL("../docs/BACKLOG.md", import.meta.url)).text());
  const n = await createBacklogCards({ token, database, statusProperty: process.env.NOTION_STATUS_PROPERTY ?? "Status", status: process.env.FACTORY_LIST_TRIAGE ?? "Triage", cards, log: console.log });
  console.log(`${n} card(s) created in Triage, ${cards.length - n} already on the board.`);
}
