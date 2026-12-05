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
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
