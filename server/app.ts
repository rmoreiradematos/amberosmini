import { zValidator } from "@hono/zod-validator";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { serve } from "inngest/hono";
import { z } from "zod";
import { db } from "./db/client";
import { inngest } from "./inngest/client";
import { functions } from "./inngest/functions";
import * as catalog from "./modules/catalog";
import * as negotiation from "./modules/negotiation";
import * as purchasing from "./modules/purchasing";
import * as quotes from "./modules/quotes";
import * as suppliers from "./modules/suppliers";
import { env } from "./env";
import { log, type Level, type LogFields } from "./platform/log";

/** Attach parsed guidance weights so the review UI can show how the note is scored. */
function quotationWithGuidance(q: quotes.Quotation) {
  return { ...q, guidance: negotiation.parseGuidance(q.guidanceNote) };
}

/** The HTTP surface. Modules hold the logic; routes only validate input and shape output. */
export function createApp() {
  const api = new Hono()
    .get("/health", async (c) => {
      await db().execute(sql`select 1`);
      const models = [env.MODEL_BRAND, env.MODEL_SUPPLIER, env.MODEL_PARSER];
      const modelMode = models.every((m) => m === "fake")
        ? "fake"
        : models.every((m) => m !== "fake")
          ? "live"
          : "mixed";
      return c.json({ ok: true, modelMode });
    })
    .post("/system/ping", async (c) => {
      const { ids } = await inngest.send({ name: "system/ping", data: {} });
      return c.json({ eventId: ids[0] }, 202);
    })

    // Catalog and suppliers
    .get("/products", zValidator("query", z.object({ q: z.string().default("") })), async (c) => {
      const { q } = c.req.valid("query");
      return c.json({ rows: await catalog.search(q, 200), total: await catalog.count() });
    })
    .get("/suppliers", async (c) => c.json(await suppliers.list()))

    // Quotations
    .post("/quotations", async (c) => {
      const body = await c.req.parseBody();
      const file = body.file;
      if (!(file instanceof File)) return c.json({ error: "Send the spreadsheet as multipart field file." }, 400);
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        return c.json(await quotes.createFromXlsx(file.name, bytes), 201);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes(".xlsx") || message.includes("5 MB")) return c.json({ error: message }, 400);
        throw err;
      }
    })
    .get("/quotations", async (c) => c.json(await quotes.list()))
    .get("/quotations/:id", async (c) => {
      const q = await quotes.get(c.req.param("id"));
      if (!q) return c.json({ error: "quotation not found" }, 404);
      return c.json(quotationWithGuidance(q));
    })
    .patch("/quotations/:id", zValidator("json", z.object({ guidanceNote: z.string().max(4000) })), async (c) => {
      try {
        return c.json(quotationWithGuidance(await quotes.updateGuidance(c.req.param("id"), c.req.valid("json").guidanceNote)));
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 404) return c.json({ error: "quotation not found" }, 404);
        throw err;
      }
    })
    .post("/quotations/:id/lines/:lineId/resolve", zValidator("json", z.object({ sku: z.string().min(1) })), async (c) => {
      try {
        return c.json(quotationWithGuidance(await quotes.resolveLine(c.req.param("id"), c.req.param("lineId"), c.req.valid("json").sku)));
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 404 || status === 400) return c.json({ error: err instanceof Error ? err.message : String(err) }, status);
        throw err;
      }
    })
    .post("/quotations/:id/lines/:lineId/exclude", async (c) => {
      try {
        return c.json(quotationWithGuidance(await quotes.excludeLine(c.req.param("id"), c.req.param("lineId"))));
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 404 || status === 400) return c.json({ error: err instanceof Error ? err.message : String(err) }, status);
        throw err;
      }
    })
    .patch(
      "/quotations/:id/lines/:lineId/quantity",
      zValidator("json", z.object({ quantity: z.number().int().positive() })),
      async (c) => {
        try {
          return c.json(
            quotationWithGuidance(
              await quotes.setLineQuantity(c.req.param("id"), c.req.param("lineId"), c.req.valid("json").quantity),
            ),
          );
        } catch (err) {
          const status = (err as { status?: number }).status;
          if (status === 404 || status === 400) return c.json({ error: err instanceof Error ? err.message : String(err) }, status);
          throw err;
        }
      },
    )
    .post(
      "/quotations/:id/issues/acknowledge",
      zValidator("json", z.object({ kind: z.enum(quotes.ISSUE_KINDS) })),
      async (c) => {
        try {
          return c.json(
            quotationWithGuidance(await quotes.acknowledgeIssue(c.req.param("id"), c.req.valid("json").kind)),
          );
        } catch (err) {
          const status = (err as { status?: number }).status;
          if (status === 404 || status === 400) return c.json({ error: err instanceof Error ? err.message : String(err) }, status);
          throw err;
        }
      },
    )
    .post(
      "/quotations/:id/quantity",
      zValidator(
        "json",
        z.union([
          z.object({ kind: z.literal("text"), text: z.string().min(1).max(500) }),
          z.object({
            kind: z.literal("order-tier"),
            minQty: z.number().int().positive(),
            reading: z.string().max(2000).default(""),
            source: z.enum(["option", "text"]),
            confirm: z.boolean().optional(),
          }),
          z.object({
            kind: z.literal("per-line"),
            bound: z.enum(["lower", "upper"]),
            reading: z.string().max(2000).default(""),
            source: z.enum(["option", "text"]),
            confirm: z.boolean().optional(),
          }),
        ]),
      ),
      async (c) => {
        try {
          const result = await quotes.confirmQuantity(c.req.param("id"), c.req.valid("json"));
          if ("needsConfirm" in result) return c.json(result);
          return c.json(quotationWithGuidance(result));
        } catch (err) {
          const status = (err as { status?: number }).status;
          if (status === 404 || status === 400) return c.json({ error: err instanceof Error ? err.message : String(err) }, status);
          throw err;
        }
      },
    )
    .post("/quotations/:id/quantity-voice", async (c) => {
      try {
        return c.json(await quotes.voiceQuantityQuestion(c.req.param("id")));
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 404) return c.json({ error: "quotation not found" }, 404);
        throw err;
      }
    })
    .post("/quotations/:id/start-negotiation", async (c) => {
      try {
        const raw = await c.req.json().catch(() => ({}));
        const parsed = z.object({ guidanceNote: z.string().max(4000).optional() }).safeParse(raw);
        const guidanceNote = parsed.success ? parsed.data.guidanceNote : undefined;
        return c.json(await quotes.startNegotiation(c.req.param("id"), { guidanceNote }), 202);
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 404 || status === 400) return c.json({ error: err instanceof Error ? err.message : String(err) }, status);
        throw err;
      }
    })

    // Negotiations
    .get("/negotiations", async (c) => c.json(await negotiation.list()))
    .get("/negotiations/:id", async (c) => {
      const n = await negotiation.get(c.req.param("id"));
      if (!n) return c.json({ error: "negotiation not found" }, 404);
      return c.json(n);
    })
    .post("/negotiations", zValidator("json", negotiation.CreateNegotiationBodySchema), async (c) => {
      const body = c.req.valid("json");
      return c.json(
        await negotiation.create({
          baseline: body.baseline,
          guidanceNote: body.guidanceNote,
          quotationId: body.quotationId,
          currency: body.currency,
        }),
        202,
      );
    })
    .post("/negotiations/:id/capacity", zValidator("json", negotiation.CapacityChangeBodySchema), async (c) => {
      try {
        return c.json(
          await negotiation.reportCapacityChange({
            negotiationId: c.req.param("id"),
            supplierId: c.req.valid("json").supplierId,
            fulfilmentPct: c.req.valid("json").fulfilmentPct,
          }),
          202,
        );
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 404 || status === 409) {
          return c.json({ error: err instanceof Error ? err.message : String(err) }, status);
        }
        throw err;
      }
    })
    .post("/negotiations/:id/continue", async (c) => {
      try {
        return c.json(await negotiation.continueWithoutCapacityChange(c.req.param("id")), 202);
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 404 || status === 409) {
          return c.json({ error: err instanceof Error ? err.message : String(err) }, status);
        }
        throw err;
      }
    })
    .post("/negotiations/:id/purchase-orders", async (c) => {
      const key = c.req.header("Idempotency-Key")?.trim();
      if (!key) return c.json({ error: "Idempotency-Key header is required" }, 400);
      const rawText = await c.req.text();
      let payload: { recommendationId?: string; recommendationVersion?: number } = {};
      if (rawText.trim().length > 0) {
        let json: unknown;
        try {
          json = JSON.parse(rawText);
        } catch {
          return c.json({ error: "Malformed JSON approval payload." }, 400);
        }
        const parsed = z
          .object({
            recommendationId: z.string().min(1).optional(),
            recommendationVersion: z.number().int().nonnegative().optional(),
          })
          .strict()
          .safeParse(json);
        if (!parsed.success) {
          return c.json(
            {
              error: `Invalid approval payload: ${parsed.error.issues.map((i) => `${i.path.join(".") || "body"} ${i.message}`).join("; ")}`,
            },
            400,
          );
        }
        payload = parsed.data;
      }
      try {
        const result = await purchasing.convert(c.req.param("id"), key, payload);
        const status = result.replayed || result.alreadyConverted ? 200 : 201;
        return c.json(result, status);
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 404 || status === 400 || status === 409) {
          return c.json({ error: err instanceof Error ? err.message : String(err) }, status);
        }
        throw err;
      }
    })

    // Purchase orders
    .get("/purchase-orders", async (c) => c.json(await purchasing.list()))
    .get("/purchase-orders/:id", async (c) => {
      const po = await purchasing.get(c.req.param("id"));
      if (!po) return c.json({ error: "purchase order not found" }, 404);
      return c.json(po);
    })
    .post(
      "/logs",
      zValidator(
        "json",
        z.object({
          events: z
            .array(
              z.object({
                level: z.enum(["debug", "info", "warn", "error"]),
                msg: z.string().min(1).max(160),
                fields: z.record(z.string().max(40), z.union([z.string().max(200), z.number(), z.boolean(), z.null()])).optional(),
              }),
            )
            .max(20),
        }),
      ),
      async (c) => {
        let kept = 0;
        for (const event of c.req.valid("json").events) {
          log(event.level as Level, event.msg, { source: "web", ...safeFields(event.fields) });
          kept++;
        }
        return c.json({ ok: true, kept });
      },
    );

  return new Hono()
    .use("*", async (c, next) => {
      const requestId = crypto.randomUUID();
      const started = performance.now();
      c.header("x-request-id", requestId);
      const path = new URL(c.req.url).pathname;
      let status = 500;
      try {
        await next();
        status = c.res.status;
      } catch (err) {
        log("error", "http request", { method: c.req.method, path, status, durationMs: Math.round(performance.now() - started), requestId });
        throw err;
      }
      log(status >= 500 ? "error" : "info", "http request", {
        method: c.req.method,
        path,
        status,
        durationMs: Math.round(performance.now() - started),
        requestId,
      });
    })
    .on(["GET", "POST", "PUT"], "/api/inngest", serve({ client: inngest, functions }))
    .route("/api", api)
    .onError((err, c) => c.json({ error: err.message }, 500));
}

const SECRET_FIELD = /prompt|content|text|body|file|bytes|key|token|secret|password|authorization|completion/i;

function safeFields(fields: Record<string, string | number | boolean | null> | undefined): LogFields {
  const out: LogFields = {};
  for (const [key, value] of Object.entries(fields ?? {})) {
    if (SECRET_FIELD.test(key)) continue;
    out[key] = value;
  }
  return out;
}

export type AppType = ReturnType<typeof createApp>;
