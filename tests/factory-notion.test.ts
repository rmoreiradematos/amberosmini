import { afterEach, describe, expect, test } from "bun:test";
import { markdownToBlocks } from "../factory/markdown";
import { blocksToText, notionBoard, notionId } from "../factory/notion";

const DB = "1f2e3d4c5b6a79881f2e3d4c5b6a7988";
const DS = "ds_1";
const PAGE = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

type Call = { method: string; path: string; body?: any; headers: Record<string, string> };
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A fake Notion API: one database, one data source with a Status property, one page in To Do. */
function fakeNotion(statusType: "status" | "select" = "status") {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://api.notion.com/v1", "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method ?? "GET", path, body, headers: init.headers as Record<string, string> });
    const json = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });
    if (path === `/databases/${DB}`) return json({ data_sources: [{ id: DS }] });
    if (path === `/data_sources/${DS}`) return json({ properties: { Status: { type: statusType }, Name: { type: "title" } } });
    if (path === `/data_sources/${DS}/query`) return json({ results: [{ id: PAGE, url: "https://notion.so/p", properties: { Name: { type: "title", title: [{ plain_text: "Match SKUs" }] } } }] });
    if (path.startsWith(`/blocks/${PAGE}/children?`))
      return json({
        has_more: false,
        next_cursor: null,
        results: [
          { id: "b1", type: "heading_2", heading_2: { rich_text: [{ plain_text: "Done when" }] } },
          { id: "b2", type: "bulleted_list_item", bulleted_list_item: { rich_text: [{ plain_text: "0PP027 → OPP027" }] } },
          { id: "b3", type: "heading_2", heading_2: { rich_text: [{ plain_text: "🏭 Factory report · old" }] } },
          { id: "b4", type: "paragraph", paragraph: { rich_text: [{ plain_text: "an old report" }] } },
        ],
      });
    return json({});
  }) as typeof fetch;
  return calls;
}

describe("Notion board", () => {
  test("accepts a database link or a bare id", () => {
    expect(notionId(`https://www.notion.so/team/Factory-${DB}?v=123`)).toBe(DB);
    expect(notionId("1f2e3d4c-5b6a-7988-1f2e-3d4c5b6a7988")).toBe(DB);
    expect(() => notionId("nope")).toThrow();
  });

  test("lists the To Do pages with their body as the spec, without old factory reports", async () => {
    const calls = fakeNotion();
    const board = notionBoard({ token: "secret", database: DB, statusProperty: "Status" });
    const [card] = await board.cards("To Do");
    expect(card).toMatchObject({ id: PAGE, name: "Match SKUs", shortLink: "eeeeeeee" });
    expect(card!.desc).toBe("## Done when\n- 0PP027 → OPP027");
    const query = calls.find((c) => c.path.endsWith("/query"))!;
    expect(query.body.filter).toEqual({ property: "Status", status: { equals: "To Do" } });
    expect(query.headers["Notion-Version"]).toBe("2025-09-03");
    expect(query.headers.Authorization).toBe("Bearer secret");
  });

  test("moves a card by setting Status, as a Status or a Select property", async () => {
    for (const type of ["status", "select"] as const) {
      const calls = fakeNotion(type);
      await notionBoard({ token: "t", database: DB, statusProperty: "Status" }).move(PAGE, "Review");
      expect(calls.at(-1)).toMatchObject({ method: "PATCH", path: `/pages/${PAGE}`, body: { properties: { Status: { [type]: { name: "Review" } } } } });
    }
  });

  test("comments, and appends the report to the page as blocks", async () => {
    const calls = fakeNotion();
    const board = notionBoard({ token: "t", database: DB, statusProperty: "Status" });
    await board.comment(PAGE, "Picked up");
    expect(calls.at(-1)).toMatchObject({ method: "POST", path: "/comments", body: { parent: { page_id: PAGE } } });
    await board.report!(PAGE, "**Checks** passed.\n- a nit\n```\n 2 files changed\n```");
    const append = calls.at(-1)!;
    expect(append.path).toBe(`/blocks/${PAGE}/children`);
    expect(append.body.children.map((b: { type: string }) => b.type)).toEqual(["divider", "heading_2", "paragraph", "bulleted_list_item", "code"]);
  });

  test("long text is split into Notion's 2,000-character pieces", () => {
    const [block] = markdownToBlocks("x".repeat(4500)) as { paragraph: { rich_text: unknown[] } }[];
    expect(block!.paragraph.rich_text).toHaveLength(3);
  });

  test("markdown docs become Notion blocks: headings, tables, code, inline bold and links", () => {
    const blocks = markdownToBlocks("# Plan\n\nSee **ADR-001** and [Notion](https://notion.so) or [local](docs/x.md).\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```\nbun dev\n```") as any[];
    expect(blocks.map((b) => b.type)).toEqual(["heading_1", "paragraph", "table", "code"]);
    const rt = blocks[1].paragraph.rich_text;
    expect(rt.find((r: any) => r.annotations?.bold).text.content).toBe("ADR-001");
    expect(rt.find((r: any) => r.text.content === "Notion").text.link.url).toBe("https://notion.so");
    expect(rt.find((r: any) => r.text.content === "local").text.link).toBeUndefined();
    expect(blocks[2].table.children).toHaveLength(2);
  });

  test("page blocks become plain text with light markdown", () => {
    expect(blocksToText([{ id: "1", type: "to_do", to_do: { checked: true, rich_text: [{ plain_text: "tests" }] } }])).toBe("- [x] tests");
  });
});

describe("docs sync", () => {
  test("creates missing doc pages, replaces the content of existing ones", async () => {
    const { syncDocs, DOCS } = await import("../factory/docs-sync");
    const PARENT = "1f2e3d4c5b6a79881f2e3d4c5b6a7988";
    const calls: { method: string; path: string; body?: any }[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const path = url.replace("https://api.notion.com/v1", "");
      calls.push({ method: init.method ?? "GET", path, body: init.body ? JSON.parse(String(init.body)) : undefined });
      const json = (x: unknown) => new Response(JSON.stringify(x));
      if (path.startsWith(`/blocks/${PARENT}/children`)) return json({ has_more: false, next_cursor: null, results: [{ id: "plan_page", type: "child_page", child_page: { title: "Plan" } }] });
      if (path.startsWith("/blocks/plan_page/children?")) return json({ has_more: false, next_cursor: null, results: [{ id: "old_1", type: "paragraph" }] });
      if (path === "/pages") return json({ id: `new_${calls.length}` });
      return json({});
    }) as typeof fetch;

    await syncDocs({ token: "t", parent: PARENT, read: async (f) => `# ${f}\n\nBody.` });
    expect(calls.filter((c) => c.path === "/pages")).toHaveLength(DOCS.length - 1);
    expect(calls.some((c) => c.method === "DELETE" && c.path === "/blocks/old_1")).toBe(true);
    const planAppend = calls.find((c) => c.method === "PATCH" && c.path === "/blocks/plan_page/children")!;
    expect(planAppend.body.children[0].heading_1.rich_text[0].text.content).toBe("docs/PLAN.md");
  });
});

describe("backlog", () => {
  test("every ## section of BACKLOG.md becomes a Triage card; existing titles are skipped", async () => {
    const { parseBacklog, createBacklogCards } = await import("../factory/backlog");
    const cards = parseBacklog(await Bun.file(new URL("../docs/BACKLOG.md", import.meta.url)).text());
    expect(cards.length).toBeGreaterThan(10);
    expect(cards.every((c) => c.body.includes("Acceptance criteria"))).toBe(true);

    const posted: any[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const path = url.replace("https://api.notion.com/v1", "");
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      const json = (x: unknown) => new Response(JSON.stringify(x));
      if (path.startsWith("/databases/")) return json({ data_sources: [{ id: "ds1" }] });
      if (path === "/data_sources/ds1") return json({ properties: { Name: { type: "title" }, Status: { type: "status" } } });
      if (path === "/data_sources/ds1/query") return json({ has_more: false, next_cursor: null, results: [{ properties: { Name: { type: "title", title: [{ plain_text: cards[0]!.title }] } } }] });
      if (path === "/pages") return (posted.push(body), json({ id: `p${posted.length}` }));
      return json({});
    }) as typeof fetch;

    const n = await createBacklogCards({ token: "t", database: "1f2e3d4c5b6a79881f2e3d4c5b6a7988", statusProperty: "Status", status: "Triage", cards });
    expect(n).toBe(cards.length - 1);
    expect(posted[0].parent).toEqual({ type: "data_source_id", data_source_id: "ds1" });
    expect(posted[0].properties.Status).toEqual({ status: { name: "Triage" } });
    expect(posted[0].properties.Name.title[0].text.content).toBe(cards[1]!.title);
    expect(posted[0].children.length).toBeGreaterThan(0);
  });
});
