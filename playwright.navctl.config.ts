import { defineConfig, devices } from "@playwright/test";
export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "navctl-issues.spec.ts",
  timeout: 60_000,
  retries: 0,
  reporter: "list",
  use: { baseURL: "http://localhost:6262", headless: true },
  webServer: {
    command: "npx vite --port 6262",
    port: 6262,
    reuseExistingServer: false,
    timeout: 30_000,
    env: { ...process.env, VITE_OPENAI_API_KEY: "sk-test-dummy" },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
