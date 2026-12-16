import { markdownToBlocks } from "./markdown";
import { notionApi, notionId } from "./notion";

/**
 * Mirrors the repo's docs into Notion pages under one parent page. The repo
 * stays the source of truth; Notion is the readable copy. Each run replaces
 * the content of every page it owns, so it is safe to run again.
 */
export const DOCS = [
  { title: "Overview", file: "README.md" },
  { title: "Plan", file: "docs/PLAN.md" },
  { title: "Decisions", file: "docs/DECISIONS.md" },
  { title: "Software factory", file: "factory/README.md" },
] as const;

type Child = { id: string; type: string; child_page?: { title: string } };
type List = { results: Child[]; has_more: boolean; next_cursor: string | null };

export async function syncDocs(opts: { token: string; parent: string; read: (file: string) => Promise<string>; log?: (m: string) => void }) {
  const call = notionApi(opts.token);
  const parent = notionId(opts.parent);
  const log = opts.log ?? (() => {});

  async function children(id: string) {
    const out: Child[] = [];
    let cursor: string | null = null;
    do {
      const r: List = await call("GET", `/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
      out.push(...r.results);
      cursor = r.has_more ? r.next_cursor : null;
    } while (cursor);
    return out;
  }

  const existing = await children(parent);
  for (const doc of DOCS) {
    const blocks = markdownToBlocks(await opts.read(doc.file));
    let page = existing.find((c) => c.type === "child_page" && c.child_page?.title === doc.title)?.id;
    if (page) {
      for (const old of await children(page)) await call("DELETE", `/blocks/${old.id}`);
    } else {
      page = (await call<{ id: string }>("POST", "/pages", { parent: { page_id: parent }, properties: { title: { title: [{ text: { content: doc.title } }] } } })).id;
    }
    for (let i = 0; i < blocks.length; i += 100) await call("PATCH", `/blocks/${page}/children`, { children: blocks.slice(i, i + 100) });
    log(`✓ ${doc.title} ← ${doc.file} (${blocks.length} blocks)`);
  }
}

if (import.meta.main) {
  const token = process.env.NOTION_TOKEN;
  const parent = process.env.NOTION_DOCS_PAGE;
  if (!token || !parent) throw new Error("Set NOTION_TOKEN and NOTION_DOCS_PAGE (the AmberOS mini page link) in .env");
  const root = new URL("..", import.meta.url).pathname;
  await syncDocs({ token, parent, read: (f) => Bun.file(`${root}${f}`).text(), log: console.log });
}
