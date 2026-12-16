import { createApp } from "./app";
import { initDb } from "./db/client";
import { env } from "./env";
import * as suppliers from "./modules/suppliers";

await initDb(env.DATABASE_URL);
await suppliers.seed();

Bun.serve({ port: env.PORT, fetch: createApp().fetch });
console.log(`API on http://localhost:${env.PORT}  ·  Inngest functions at /api/inngest`);
