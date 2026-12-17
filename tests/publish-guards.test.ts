import { afterEach, describe, expect, test } from "bun:test";
import { createApp } from "../server/app";
import { resetRateLimits } from "../server/rate";
import { freshDb } from "./helpers";

afterEach(() => {
  delete process.env.CURSOR_APP_ID;
  delete process.env.QUOTE_UPLOAD_LIMIT;
  resetRateLimits();
});

describe("published host", () => {
  test("does not serve the dev job endpoint or the model ping", async () => {
    process.env.CURSOR_APP_ID = "app_test";
    const app = createApp();
    expect((await app.request("/api/inngest")).status).toBe(404);
    expect((await app.request("/api/system/ping", { method: "POST" })).status).toBe(404);
  });
});

describe("upload budget", () => {
  test("stops accepting spreadsheets after the budget", async () => {
    await freshDb();
    process.env.QUOTE_UPLOAD_LIMIT = "1";
    const form = () => {
      const body = new FormData();
      body.append("file", new File(["not a spreadsheet"], "notes.txt"));
      return body;
    };
    const first = await createApp().request("/api/quotations", { method: "POST", body: form() });
    expect(first.status).toBe(400);
    const second = await createApp().request("/api/quotations", { method: "POST", body: form() });
    expect(second.status).toBe(429);
  });
});
