import { defineConfig, devices } from "@playwright/test";
import { resolve } from "path";

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 30_000,
  retries: 0,
  reporter: "list",
  use: {
    baseURL: "http://localhost:6060",
    headless: true,
  },
  webServer: {
    command: "npx vite --port 6060",
    port: 6060,
    reuseExistingServer: false,
    timeout: 30_000,
    // Provide a dummy key so VITE_OPENAI_API_KEY is non-empty in E2E tests.
    // Real network calls never happen — api.openai.com is stubbed via page.route.
    env: { ...process.env, VITE_OPENAI_API_KEY: "sk-test-dummy" },
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
