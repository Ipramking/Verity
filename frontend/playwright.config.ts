import { defineConfig, devices } from "@playwright/test";

const API = "http://localhost:3901";
const APP = "http://localhost:3900";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"], ["html", { open: "never" }]],
  use: { baseURL: APP },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    { command: "node e2e/fixture-backend.mjs", url: `${API}/health`, reuseExistingServer: false },
    {
      command: "pnpm exec next build && pnpm exec next start -p 3900",
      url: APP,
      env: { BACKEND_URL: API, SITE_URL: APP },
      reuseExistingServer: false,
      timeout: 300_000,
    },
  ],
});
