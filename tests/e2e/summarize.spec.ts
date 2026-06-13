/**
 * E2E tests — Playwright tests for the unified AI panel.
 *
 * The OpenAI key lives on the SERVER (ADR-0011); the browser talks only to the
 * backend proxy. We stub /api/ai and /api/ai/status with page.route so no real
 * backend, key, or credits are required.
 *
 * Model (single box):
 *   - One textarea. Empty → summarise the current window; text → ask.
 *   - Window: Selected text (DEFAULT) | Page(s) from here.
 *   - Source: Book | Web | Both.
 *   - Page mode marks covered pages orange; Selected text uses the native
 *     blue highlight over the text layer (mirrored by a persistent overlay).
 *
 * Task #34: The AI panel is now a right slide-in panel, closed by default.
 * Tests open it via #btn-ai-toggle before interacting with panel controls.
 */
import { test, expect } from "@playwright/test";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const fixturePath = resolve(__dirname, "../fixtures/three-pages.pdf");

const MOCK_RESULT = "This is a mocked AI response from the panel.";

/**
 * Stub the backend AI proxy: /api/ai/status (key configured) and POST /api/ai
 * (canned answer). The OpenAI key lives on the SERVER (ADR-0011), so the browser
 * only ever talks to /api/* — there is no api.openai.com call to intercept.
 */
async function stubAi(page: import("@playwright/test").Page): Promise<void> {
  await page.route("**/api/ai/status", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ has_key: true }) })
  );
  await page.route("**/api/ai", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: MOCK_RESULT }) })
  );
}

/**
 * Open the AI panel via the toggle button (#btn-ai-toggle).
 * The panel is hidden by default (Task #34); every test that interacts with
 * panel controls must call this first.
 */
async function openAiPanel(page: import("@playwright/test").Page): Promise<void> {
  await page.locator("#btn-ai-toggle").click();
  await expect(page.locator("#ai-panel")).toHaveClass(/ai-panel--open/);
}

async function openFixturePdf(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/");
  await page.locator("#open-file").setInputFiles(fixturePath);
  await expect(page.locator("#page-indicator")).toHaveText("Page 1 of 3", {
    timeout: 15_000,
  });
  await openAiPanel(page);
}

/**
 * Reveal the Reader view without opening a document. The app is now
 * library-first (the Reader is hidden until a book is opened), so panel-presence
 * tests that don't need a PDF reveal the Reader shell directly.
 */
async function showReader(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/");
  await page.evaluate(() => {
    document.querySelector("#library-view")?.setAttribute("hidden", "");
    document.querySelector("#app")?.removeAttribute("hidden");
  });
  await openAiPanel(page);
}

/** Switch to Page-window mode with N pages (default window is Selected text). */
async function usePageWindow(
  page: import("@playwright/test").Page,
  n = 2
): Promise<void> {
  await page.locator("#ai-granularity-page").check();
  await page.locator("#ai-num-n").fill(String(n));
}

// ------------------------------------------------------------------
// Panel presence
// ------------------------------------------------------------------

// Every test needs the AI proxy stubbed (the panel checks /api/ai/status on
// load, and there is no backend running under Playwright).
test.beforeEach(async ({ page }) => {
  await stubAi(page);
});

test.describe("AI panel — presence", () => {
  test("toggle button #btn-ai-toggle exists in the reader header", async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() => {
      document.querySelector("#library-view")?.setAttribute("hidden", "");
      document.querySelector("#app")?.removeAttribute("hidden");
    });
    const btn = page.locator("#btn-ai-toggle");
    await expect(btn).toHaveCount(1);
    await expect(btn).toHaveAttribute("aria-label", "AI Companion");
  });

  test("AI panel is hidden by default; opens via toggle button", async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() => {
      document.querySelector("#library-view")?.setAttribute("hidden", "");
      document.querySelector("#app")?.removeAttribute("hidden");
    });
    // Panel starts closed (width:0, no open class)
    await expect(page.locator("#ai-panel")).not.toHaveClass(/ai-panel--open/);
    // Open it
    await page.locator("#btn-ai-toggle").click();
    await expect(page.locator("#ai-panel")).toHaveClass(/ai-panel--open/);
  });

  test("close button inside the panel closes it", async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() => {
      document.querySelector("#library-view")?.setAttribute("hidden", "");
      document.querySelector("#app")?.removeAttribute("hidden");
    });
    await page.locator("#btn-ai-toggle").click();
    await expect(page.locator("#ai-panel")).toHaveClass(/ai-panel--open/);
    await page.locator("#ai-panel-close").click();
    await expect(page.locator("#ai-panel")).not.toHaveClass(/ai-panel--open/);
  });

  test("AI panel + Run button are visible after opening", async ({ page }) => {
    await showReader(page);
    await expect(page.locator("#ai-panel")).toHaveClass(/ai-panel--open/);
    await expect(page.locator("#ai-run-btn")).toBeVisible();
  });

  test("the single ask box is always visible with the summarise-by-default hint", async ({
    page,
  }) => {
    await showReader(page);
    const box = page.locator("#ai-question");
    await expect(box).toBeVisible();
    await expect(box).toHaveAttribute("placeholder", /summari[sz]e nicely/i);
  });

  test("there are no Summarize/Ask mode radios (one box now)", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("#ai-mode-summarize")).toHaveCount(0);
    await expect(page.locator("#ai-mode-ask")).toHaveCount(0);
  });

  test("key status shows the server has a key when configured", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.locator("#ai-key-status")).toHaveText(
      "OpenAI key loaded on the server"
    );
  });
});

// ------------------------------------------------------------------
// Granularity (Window) controls
// ------------------------------------------------------------------

test.describe("AI panel — window", () => {
  test.beforeEach(async ({ page }) => {
    await showReader(page);
  });

  test("Selected text is the default window; the pick hint shows", async ({ page }) => {
    await expect(page.locator("#ai-granularity-selection")).toBeChecked();
    await expect(page.locator("#ai-select-hint")).toBeVisible();
    await expect(page.locator("#ai-num-wrap")).toBeHidden();
  });

  test("there is no Chapter window option", async ({ page }) => {
    await expect(page.locator("#ai-granularity-chapter")).toHaveCount(0);
  });

  test("choosing Page reveals the inline page count, defaulting to 1", async ({ page }) => {
    await page.locator("#ai-granularity-page").check();
    await expect(page.locator("#ai-num-wrap")).toBeVisible();
    await expect(page.locator("#ai-num-n")).toHaveValue("1");
    await expect(page.locator("#ai-select-hint")).toBeHidden();
  });
});

// ------------------------------------------------------------------
// Source (grounding) + model
// ------------------------------------------------------------------

test.describe("AI panel — source & model", () => {
  test.beforeEach(async ({ page }) => {
    await showReader(page);
  });

  test("Book is selected by default; Web and Both are disabled for now", async ({ page }) => {
    await expect(page.locator("#ai-source-book")).toBeChecked();
    await expect(page.locator("#ai-source-web")).toBeDisabled();
    await expect(page.locator("#ai-source-both")).toBeDisabled();
  });

  test("model is a <select> defaulting to gpt-5.4-nano and persists across reload", async ({
    page,
  }) => {
    const tag = await page.locator("#ai-model").evaluate((el) => el.tagName.toLowerCase());
    expect(tag).toBe("select");
    await expect(page.locator("#ai-model")).toHaveValue("gpt-5.4-nano");
    await page.locator("#ai-model").selectOption("gpt-5.4-mini");
    await page.reload();
    // Re-open panel after reload
    await page.evaluate(() => {
      document.querySelector("#library-view")?.setAttribute("hidden", "");
      document.querySelector("#app")?.removeAttribute("hidden");
    });
    await openAiPanel(page);
    await expect(page.locator("#ai-model")).toHaveValue("gpt-5.4-mini");
  });
});

// ------------------------------------------------------------------
// Summarise (empty box) + Book — Page window
// ------------------------------------------------------------------

test.describe("AI panel — Summarise + Book (mocked)", () => {
  test.beforeEach(async ({ page }) => {
    await openFixturePdf(page);
  });

  test("empty box + Page window + Run summarises and shows the result", async ({ page }) => {
    await usePageWindow(page, 2);
    await page.locator("#ai-run-btn").click();
    await expect(page.locator("#ai-result")).toHaveText(MOCK_RESULT, { timeout: 10_000 });
    await expect(page.locator("#ai-status")).toHaveText("Done.");
    await expect(page.locator("#ai-run-btn")).toBeEnabled();
  });

  test("page-mode summarise marks the summarised pages in orange", async ({ page }) => {
    await usePageWindow(page, 2);
    await page.locator("#ai-run-btn").click();
    await expect(page.locator("#ai-result")).toHaveText(MOCK_RESULT, { timeout: 10_000 });
    await expect(page.locator(".page-mark")).toHaveCount(2);
  });

  test("Selected-text window with no selection is rejected", async ({ page }) => {
    // Default window is Selected text; nothing highlighted yet.
    await page.locator("#ai-run-btn").click();
    await expect(page.locator("#ai-status")).toHaveText(/Highlight some text/i);
  });
});

// ------------------------------------------------------------------
// Ask (typed question) + Book
// ------------------------------------------------------------------

test.describe("AI panel — Ask + Book (mocked)", () => {
  test.beforeEach(async ({ page }) => {
    await openFixturePdf(page);
  });

  test("typing a question over a Page window + Run shows a result", async ({ page }) => {
    await usePageWindow(page, 2);
    await page.locator("#ai-question").fill("What is the main idea?");
    await page.locator("#ai-run-btn").click();
    await expect(page.locator("#ai-result")).toHaveText(MOCK_RESULT, { timeout: 10_000 });
  });
});

// ------------------------------------------------------------------
// Source behaviour
// ------------------------------------------------------------------

test.describe("AI panel — source behaviour", () => {
  // The key + web_search wiring now lives in the backend (tests/test_ai.py).
  // Here we assert the FRONTEND posts the right body to /api/ai and never to
  // OpenAI directly (the browser has no key — ADR-0011).

  test("posts Book source (no web) to the /api/ai proxy, never to OpenAI", async ({ page }) => {
    let capturedBody: Record<string, unknown> | null = null;
    let openAiCalled = false;
    await page.route("https://api.openai.com/**", (route) => {
      openAiCalled = true;
      return route.abort();
    });
    await page.route("**/api/ai", async (route) => {
      capturedBody = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: MOCK_RESULT }) });
    });

    await openFixturePdf(page);
    await usePageWindow(page, 1);
    await page.locator("#ai-run-btn").click();
    await expect(page.locator("#ai-result")).toHaveText(MOCK_RESULT, { timeout: 10_000 });

    expect(capturedBody!["source"]).toBe("book");
    expect(openAiCalled).toBe(false);
  });

  test("selected model is sent in the /api/ai request body", async ({ page }) => {
    let capturedModel: string | undefined;
    await page.route("**/api/ai", async (route) => {
      const body = JSON.parse(route.request().postData() ?? "{}") as { model?: string };
      capturedModel = body.model;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: MOCK_RESULT }) });
    });

    await openFixturePdf(page);
    await usePageWindow(page, 1);
    await page.locator("#ai-model").selectOption("gpt-5.4-mini");
    await page.locator("#ai-run-btn").click();
    await expect(page.locator("#ai-result")).toHaveText(MOCK_RESULT, { timeout: 10_000 });
    expect(capturedModel).toBe("gpt-5.4-mini");
  });
});

// ------------------------------------------------------------------
// Reading keeps working while panel is open
// ------------------------------------------------------------------

test.describe("AI panel — reading still works while panel is open", () => {
  test.beforeEach(async ({ page }) => {
    await openFixturePdf(page);
  });

  test("clicking Next page still works while the AI panel is open", async ({ page }) => {
    await usePageWindow(page, 1);
    await page.locator("#ai-run-btn").click();
    await expect(page.locator("#ai-result")).toHaveText(MOCK_RESULT, { timeout: 10_000 });
    await page.locator("#btn-next").click();
    await expect(page.locator("#page-indicator")).toHaveText("Page 2 of 3", { timeout: 10_000 });
  });

  test("layout invariant: canvas-container is still scrollable while panel is open", async ({
    page,
  }) => {
    const metrics = await page.evaluate(() => {
      const c = document.querySelector("#canvas-container") as HTMLElement;
      return {
        clientHeight: c.clientHeight,
        scrollHeight: c.scrollHeight,
        viewportH: window.innerHeight,
      };
    });
    expect(metrics.clientHeight).toBeLessThanOrEqual(metrics.viewportH);
    expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
  });
});
