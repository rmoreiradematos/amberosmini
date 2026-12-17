import type { Board, Card } from "./board";
import { markdownToBlocks } from "./markdown";

/**
 * The factory's board on Notion: a database whose Status property is the
 * column (Triage, To Do, Doing, Review, Blocked, Done). A card is a page; its
 * body is the spec; the factory comments on progress and appends its final
 * report to the page, so every card documents how it was built.
 *
 * Uses the data-source API (Notion-Version 2025-09-03): a database holds one
 * or more data sources, and pages are queried through the data source.
 */
const API = "https://api.notion.com/v1";
const VERSION = "2025-09-03";
const TEXT_LIMIT = 1900; // Notion caps one rich-text object at 2,000 characters.

type RichText = { plain_text: string };
type Block = { id: string; type: string; has_children?: boolean; [k: string]: unknown };
type Page = { id: string; url: string; properties: Record<string, { type: string; title?: RichText[] }> };

/** "https://www.notion.so/team/Factory-1f2e…?v=…" or a bare id → the 32-hex id Notion expects. */
export function notionId(input: string): string {
  const hex = input.replace(/-/g, "").match(/[0-9a-f]{32}/i)?.[0];
  if (!hex) throw new Error(`Not a Notion id or link: ${input}`);
  return hex.toLowerCase();
}

const chunks = (text: string) => {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += TEXT_LIMIT) out.push(text.slice(i, i + TEXT_LIMIT));
  return out.length ? out : [""];
};
const rich = (text: string) => chunks(text).map((content) => ({ type: "text", text: { content } }));

/** Page body → plain text with light markdown, for the agent's prompt. */
export function blocksToText(blocks: Block[]): string {
  const text = (b: Block) => (((b[b.type] as { rich_text?: RichText[] })?.rich_text ?? []).map((t) => t.plain_text).join(""));
  return blocks
    .map((b) => {
      const t = text(b);
      switch (b.type) {
        case "heading_1":
          return `# ${t}`;
        case "heading_2":
          return `## ${t}`;
        case "heading_3":
          return `### ${t}`;
        case "bulleted_list_item":
          return `- ${t}`;
        case "numbered_list_item":
          return `1. ${t}`;
        case "to_do":
          return `- [${(b.to_do as { checked?: boolean }).checked ? "x" : " "}] ${t}`;
        case "code":
          return `\`\`\`\n${t}\n\`\`\``;
        case "quote":
          return `> ${t}`;
        case "divider":
          return "---";
        default:
          return t;
      }
    })
    .filter((l) => l.trim())
    .join("\n");
}

/** A tiny Notion API client: auth, version header, and retries when rate-limited. */
export function notionApi(token: string) {
  return async function call<T>(method: string, path: string, body?: unknown, attempt = 0): Promise<T> {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Notion-Version": VERSION, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429 && attempt < 4) {
      await Bun.sleep(Number(res.headers.get("retry-after") ?? 1) * 1000);
      return call<T>(method, path, body, attempt + 1);
    }
    if (!res.ok) throw new Error(`Notion ${method} ${path} → ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  };
}

export function notionBoard(opts: { token: string; database: string; statusProperty: string }): Board {
  const database = notionId(opts.database);
  let source: { id: string; statusType: "status" | "select" } | null = null;

  const call = notionApi(opts.token);

  /** The database's first data source, and whether its Status column is a Status or a Select property. */
  async function dataSource() {
    if (source) return source;
    const db = await call<{ data_sources?: { id: string }[] }>("GET", `/databases/${database}`);
    const id = db.data_sources?.[0]?.id;
    if (!id) throw new Error("The Notion database has no data source. Is it shared with the integration?");
    const ds = await call<{ properties: Record<string, { type: string }> }>("GET", `/data_sources/${id}`);
    const type = ds.properties[opts.statusProperty]?.type;
    if (type !== "status" && type !== "select") throw new Error(`The database needs a "${opts.statusProperty}" property of type Status or Select (found: ${type ?? "none"}).`);
    source = { id, statusType: type };
    return source;
  }

  async function body(pageId: string) {
    const blocks: Block[] = [];
    let cursor: string | undefined;
    do {
      const r = await call<{ results: Block[]; has_more: boolean; next_cursor: string | null }>("GET", `/blocks/${pageId}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
      blocks.push(...r.results);
      cursor = r.has_more ? (r.next_cursor ?? undefined) : undefined;
    } while (cursor);
    // Stop at the factory's own report so a retried card doesn't feed old reports back as spec.
    const end = blocks.findIndex((b) => b.type === "heading_2" && blocksToText([b]).startsWith("## 🏭 Factory report"));
    return blocksToText(end === -1 ? blocks : blocks.slice(0, end));
  }

  return {
    async cards(list) {
      const ds = await dataSource();
      const r = await call<{ results: Page[] }>("POST", `/data_sources/${ds.id}/query`, {
        filter: { property: opts.statusProperty, [ds.statusType]: { equals: list } },
        sorts: [{ timestamp: "created_time", direction: "ascending" }],
        page_size: 25,
      });
      return Promise.all(
        r.results.map(async (p): Promise<Card> => {
          const title = Object.values(p.properties).find((x) => x.type === "title")?.title?.map((t) => t.plain_text).join("") ?? "Untitled";
          // The tail, not the head: page ids in one database share their first characters.
          return { id: p.id, shortLink: p.id.replace(/-/g, "").slice(-8), name: title, desc: await body(p.id), url: p.url };
        }),
      );
    },
    async move(cardId, list) {
      const ds = await dataSource();
      await call("PATCH", `/pages/${cardId}`, { properties: { [opts.statusProperty]: { [ds.statusType]: { name: list } } } });
    },
    async comment(cardId, text) {
      await call("POST", "/comments", { parent: { page_id: cardId }, rich_text: rich(text.slice(0, 16_000)).slice(0, 100) });
    },
    async report(cardId, markdown) {
      const blocks = markdownToBlocks(`---\n## 🏭 Factory report · ${new Date().toISOString().slice(0, 16).replace("T", " ")}\n${markdown}`);
      for (let i = 0; i < blocks.length; i += 100) await call("PATCH", `/blocks/${cardId}/children`, { children: blocks.slice(i, i + 100) });
    },
  };
}
