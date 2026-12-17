import { defineConfig, devices } from "@playwright/test";

/**
 * E2E against a running app. Point at a factory preview, `bun dev`, or a Cursor/cloud
 * preview by setting PREVIEW_URL (e.g. http://localhost:5183).
 */
export default defineConfig({
  testDir: "e2e",
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 180_000,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: process.env.PREVIEW_URL ?? "http://localhost:5173",
    trace: "on-first-retry",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
