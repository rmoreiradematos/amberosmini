import { afterEach, describe, expect, test } from "bun:test";
import { generateText } from "../server/ai/llm";
import { createApp } from "../server/app";
import { log, setLogLevel, setLogWriter, traceInngest } from "../server/platform/log";

const lines: string[] = [];

afterEach(() => {
  lines.length = 0;
  setLogWriter(null);
  setLogLevel("info");
});

describe("structured logs", () => {
  test("an http request logs method, path, status and request id, and returns the id", async () => {
    setLogWriter((line) => lines.push(line));
    const res = await createApp().request("/api/no-such-route");
    expect(res.status).toBe(404);
    const id = res.headers.get("x-request-id");
    expect(id).toBeTruthy();
    const row = JSON.parse(lines.at(-1)!);
    expect(row).toMatchObject({ level: "info", msg: "http request", method: "GET", path: "/api/no-such-route", status: 404, requestId: id });
    expect(row.durationMs).toEqual(expect.any(Number));
    expect(lines.at(-1)).not.toContain("?");
  });

  test("a model call logs the spec and not the prompt", async () => {
    setLogWriter((line) => lines.push(line));
    const secret = "PROMPT_SECRET_do_not_log_9f3a";
    await generateText({ system: "reply pong", prompt: secret, model: "fake" });
    const row = JSON.parse(lines.find((l) => l.includes("model call"))!);
    expect(row).toMatchObject({ msg: "model call", model: "fake", ok: true });
    expect(lines.join("\n")).not.toContain(secret);
  });

  test("debug lines are dropped at info", () => {
    setLogWriter((line) => lines.push(line));
    log("debug", "hidden", { prompt: "nope" });
    expect(lines).toHaveLength(0);
    setLogLevel("debug");
    log("debug", "shown", {});
    expect(JSON.parse(lines[0]!).msg).toBe("shown");
  });

  test("an inngest boundary logs the function and the event, not a step result", async () => {
    setLogWriter((line) => lines.push(line));
    await traceInngest("negotiation-run", "negotiation/started", async () => ({ memo: "do-not-log-this-body" }));
    const row = JSON.parse(lines[0]!);
    expect(row).toMatchObject({ msg: "inngest function finished", functionId: "negotiation-run", event: "negotiation/started", ok: true });
    expect(lines[0]).not.toContain("do-not-log-this-body");
  });

  test("a browser event joins the same stream, and a prompt field is dropped", async () => {
    setLogWriter((line) => lines.push(line));
    const res = await createApp().request("/api/logs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        events: [
          { level: "info", msg: "opened page", fields: { page: "Orders", path: "/purchase-orders" } },
          { level: "error", msg: "api failed", fields: { path: "/quotations", prompt: "do not keep", status: 500 } },
          { level: "debug", msg: "poll", fields: { path: "/health" } },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const body = lines.join("\n");
    expect(body).toContain("opened page");
    expect(body).toContain('"source":"web"');
    expect(body).not.toContain("do not keep");
    expect(body).not.toContain('"msg":"poll"');
  });
});
