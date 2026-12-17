import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: __dirname,
  plugins: [react(), tailwindcss()],
  // The app host serves this folder as the site and routes /api to the Hono server.
  build: { outDir: "../public", emptyOutDir: true },
  // Overridable so the factory can run one preview per card side by side (factory/preview.ts).
  server: { port: Number(process.env.WEB_PORT ?? 5173), proxy: { "/api": `http://localhost:${process.env.API_PORT ?? 3000}` } },
});
