import { InngestTestEngine } from "@inngest/test";
import { beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { createApp } from "../server/app";
import { db } from "../server/db/client";
import { ping } from "../server/inngest/system";
import { freshDb } from "./helpers";

beforeAll(freshDb);

describe("setup", () => {
  test("API answers health with the database reachable and active model mode", async () => {
    const res = await createApp().request("/api/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; modelMode: string };
    expect(body.ok).toBe(true);
    expect(["fake", "live", "mixed"]).toContain(body.modelMode);
  });

  test("each core module owns its Postgres schema", async () => {
    const r = await db().execute(
      sql`select schema_name from information_schema.schemata where schema_name in ('catalog','suppliers','quotes','negotiation','purchasing') order by 1`,
    );
    expect((r as unknown as { rows: { schema_name: string }[] }).rows.map((x) => x.schema_name)).toEqual([
      "catalog",
      "negotiation",
      "purchasing",
      "quotes",
      "suppliers",
    ]);
  });

  test("catalog and suppliers are loaded", async () => {
    const body = (await (await createApp().request("/api/products?q=OPP027")).json()) as { rows: unknown[]; total: number };
    expect(body.total).toBe(9133);
    expect(body.rows.length).toBeGreaterThan(0);
    expect(((await (await createApp().request("/api/suppliers")).json()) as unknown[]).length).toBe(3);
  });

  test("durable path: an Inngest step runs a Mastra agent with structured output", async () => {
    const { result } = await new InngestTestEngine({ function: ping }).execute();
    expect(result).toEqual({ ok: true, answer: { reply: "pong" } });
  });
});
