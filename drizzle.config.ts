import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./server/db/schema.ts",
  out: "./drizzle",
  schemaFilter: ["catalog", "suppliers", "assistant", "quotes", "negotiation", "purchasing"],
  dbCredentials: { url: process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/amberosmini" },
});
