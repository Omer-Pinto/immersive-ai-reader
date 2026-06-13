/**
 * Playwright config for seek audio-continuity tests (Issue #26).
 * Targets the already-running instance on port 6161 (started via
 * ./start-instance.sh 8261 6161).  No webServer entry — the server
 * must be up before running these tests.
 */
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "seek-audio-continuity.spec.ts",
  timeout: 90_000,
  retries: 0,
  reporter: "list",
  use: {
    baseURL: "http://localhost:6161",
    headless: true,
    // Enable audio in headless Chromium
    launchOptions: {
      args: ["--autoplay-policy=no-user-gesture-required", "--use-fake-ui-for-media-stream"],
    },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
