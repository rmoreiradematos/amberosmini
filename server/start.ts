import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { initDb } from "./db/client";
import { env } from "./env";
import * as suppliers from "./modules/suppliers";

await initDb(env.DATABASE_URL);
await suppliers.seed();

serve({ fetch: createApp().fetch, port: env.PORT }, (info) => {
  console.log(`API on http://localhost:${info.port}  ·  Inngest functions at /api/inngest`);
});
