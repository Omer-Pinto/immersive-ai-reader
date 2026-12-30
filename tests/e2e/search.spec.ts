/**
 * E2E tests — in-app text search (issue #8, updated for #36 browser-style find bar).
 *
 * Fixture: paragraphs.pdf — 1 page, 4 paragraphs containing "Alpha", "Beta",
 * "Gamma", "Delta".
 * Also: three-pages.pdf — 3 pages, each containing "page N" and "content".
 *
 * Acceptance criteria:
 *   - Search bar is HIDDEN by default; Ctrl/Cmd+F opens it as a floating popup
 *   - Ctrl/Cmd+F focuses the in-app search box (browser find prevented)
 *   - Searching finds matches → match count appears ("1 / 2")
 *   - Non-empty query with no results shows "0 / 0"
 *   - The typed query stays visible in the search box while it is open
 *   - Next/Prev cycle through matches and scroll to each page
 *   - A yellow highlight element appears over the page for the current match
 *   - ESC and × button hide the bar and clear state
 *   - All existing reader/TOC/layout tests stay green (covered by those specs)
 *
 * Note: the old floating results list was removed (it rendered unreadably in a
 * narrow corner). Feedback is now the count + the on-page yellow highlight.
 */

import { test, expect } from "@playwright/test";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const paragraphsFixture = resolve(__dirname, "../fixtures/paragraphs.pdf");
const threePagesFixture = resolve(__dirname, "../fixtures/three-pages.pdf");

// ------------------------------------------------------------------
// Helper: open a PDF and wait for the page indicator
// ------------------------------------------------------------------
async function openDocument(
  page: import("@playwright/test").Page,
  fixturePath: string,
  expectedIndicator: string
): Promise<void> {
  await page.goto("/");
  await page.locator("#open-file").setInputFiles(fixturePath);
  await expect(page.locator("#page-indicator")).toHaveText(expectedIndicator, {
    timeout: 15_000,
  });
}

// ------------------------------------------------------------------
// Helper: open the find bar via Ctrl/Cmd+F (cross-platform)
// ------------------------------------------------------------------
async function openFindBar(page: import("@playwright/test").Page): Promise<void> {
  // Try Meta+F first (macOS); fall back behaviour is handled by the app —
  // both Ctrl+F and Meta+F call openSearch(). Playwright on all platforms
  // accepts both; we use Control+f to be CI-safe.
  await page.keyboard.press("Control+f");
  // Bar should now be open
  await expect(page.locator("#search-bar")).toHaveClass(/search-bar--open/, {
    timeout: 2_000,
  });
}

// ------------------------------------------------------------------
// Helper: open the find bar, then type a query and wait for results
// ------------------------------------------------------------------
async function typeQuery(
  page: import("@playwright/test").Page,
  query: string
): Promise<void> {
  await openFindBar(page);
  await page.locator("#search-input").fill(query);
  // Wait for debounce + search to complete
  await page.waitForTimeout(500);
}

/** Reveal the Reader shell without opening a document (app is library-first). */
async function showReader(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/");
  await page.evaluate(() => {
    document.querySelector("#library-view")?.setAttribute("hidden", "");
    document.querySelector("#app")?.removeAttribute("hidden");
  });
}

// ------------------------------------------------------------------
// Search bar presence
// ------------------------------------------------------------------

test.describe("Search bar — presence", () => {
  test("search bar is present in the DOM but hidden by default", async ({ page }) => {
    await showReader(page);
    // The container exists in DOM but must NOT be visible until Ctrl+F
    await expect(page.locator("#search-bar")).toBeAttached();
    await expect(page.locator("#search-bar")).not.toHaveClass(/search-bar--open/);
  });

  test("search input is visible after opening with Ctrl+F", async ({ page }) => {
    await showReader(page);
    await openFindBar(page);
    await expect(page.locator("#search-input")).toBeVisible();
  });

  test("prev/next buttons are present and initially disabled", async ({
    page,
  }) => {
    await page.goto("/");
    await openFindBar(page);
    await expect(page.locator("#search-prev")).toBeDisabled();
    await expect(page.locator("#search-next")).toBeDisabled();
  });

  // The find bar used to live in the header; it is now its own row inside the
  // reader column, directly above the reading area (so it never covers the
  // side panels).
  test("search bar is its own row in the reader column, right above the page area", async ({
    page,
  }) => {
    await page.goto("/");
    const placement = await page.locator("#search-bar").evaluate((el) => ({
      parentId: el.parentElement?.id,
      nextId: el.nextElementSibling?.id,
    }));
    expect(placement.parentId).toBe("reader-column");
    expect(placement.nextId).toBe("canvas-container");
  });
});

// ------------------------------------------------------------------
// Ctrl/Cmd+F intercept
// ------------------------------------------------------------------

test.describe("Search bar — Ctrl/Cmd+F intercept", () => {
  test("Ctrl+F opens the bar and focuses the in-app search input", async ({ page }) => {
    await showReader(page);
    // Press Ctrl+F (Command+F on Mac)
    await page.keyboard.press("Control+f");
    // The bar must be open
    await expect(page.locator("#search-bar")).toHaveClass(/search-bar--open/, {
      timeout: 2_000,
    });
    // The active element should be the search input
    const activeId = await page.evaluate(() => document.activeElement?.id);
    expect(activeId).toBe("search-input");
  });

  test("Meta+F (Cmd+F) opens the bar and focuses the in-app search input", async ({ page }) => {
    await showReader(page);
    await page.keyboard.press("Meta+f");
    await expect(page.locator("#search-bar")).toHaveClass(/search-bar--open/, {
      timeout: 2_000,
    });
    const activeId = await page.evaluate(() => document.activeElement?.id);
    expect(activeId).toBe("search-input");
  });
});

// ------------------------------------------------------------------
// Search results — match count and list
// ------------------------------------------------------------------

test.describe("Search bar — results", () => {
  test.beforeEach(async ({ page }) => {
    await openDocument(page, paragraphsFixture, "Page 1 of 1");
  });

  test("typing a query that exists shows a match count", async ({ page }) => {
    await typeQuery(page, "Alpha");
    // Count element should be non-empty and contain a slash (e.g. "1 / 2")
    const countText = await page.locator("#search-count").textContent();
    expect(countText).toMatch(/\d+\s*\/\s*\d+/);
  });

  test("match count shows the correct total for a known query", async ({
    page,
  }) => {
    // "Alpha" appears in 2 items: "Alpha content here." and "More alpha content."
    await typeQuery(page, "alpha");
    const countText = await page.locator("#search-count").textContent();
    // Should show X / 2 (2 occurrences of "alpha" on page 1)
    expect(countText).toMatch(/\d+\s*\/\s*2/);
  });

  test("a query not in the document shows '0 / 0'", async ({ page }) => {
    await typeQuery(page, "xyzzy_nonexistent");
    await expect(page.locator("#search-count")).toHaveText("0 / 0");
  });

  test("the typed query stays visible in the search box after searching", async ({
    page,
  }) => {
    await typeQuery(page, "Gamma");
    // The search box (and the text you typed) must remain visible — losing it
    // mid-search was the original bug.
    await expect(page.locator("#search-input")).toBeVisible();
    await expect(page.locator("#search-input")).toHaveValue("Gamma");
  });
});

// ------------------------------------------------------------------
// Next/Prev navigation
// ------------------------------------------------------------------

test.describe("Search bar — Next/Prev navigation", () => {
  test.beforeEach(async ({ page }) => {
    await openDocument(page, paragraphsFixture, "Page 1 of 1");
  });

  test("Next/Prev buttons become enabled after a successful search", async ({
    page,
  }) => {
    await typeQuery(page, "Alpha");
    await expect(page.locator("#search-next")).toBeEnabled();
    await expect(page.locator("#search-prev")).toBeEnabled();
  });

  test("clicking Next advances the current match index in count", async ({
    page,
  }) => {
    await typeQuery(page, "alpha");
    // After initial search: "1 / 2"
    const countBefore = await page.locator("#search-count").textContent();
    expect(countBefore).toMatch(/^1\s*\/\s*2$/);

    await page.locator("#search-next").click();
    // Should advance to "2 / 2"
    await expect(page.locator("#search-count")).toHaveText(/^2\s*\/\s*2$/);
  });

  test("clicking Prev wraps back from first to last match", async ({ page }) => {
    await typeQuery(page, "alpha");
    // Start at "1 / 2"
    await page.locator("#search-prev").click();
    // Should wrap to "2 / 2"
    await expect(page.locator("#search-count")).toHaveText(/^2\s*\/\s*2$/);
  });

  test("clicking Next wraps from last to first match", async ({ page }) => {
    await typeQuery(page, "alpha");
    await page.locator("#search-next").click(); // 2/2
    await page.locator("#search-next").click(); // wraps to 1/2
    await expect(page.locator("#search-count")).toHaveText(/^1\s*\/\s*2$/);
  });
});

// ------------------------------------------------------------------
// Navigation across pages (three-pages.pdf)
// ------------------------------------------------------------------

test.describe("Search bar — cross-page navigation", () => {
  test.beforeEach(async ({ page }) => {
    await openDocument(page, threePagesFixture, "Page 1 of 3");
  });

  test("search finds matches on multiple pages", async ({ page }) => {
    await typeQuery(page, "content");
    const countText = await page.locator("#search-count").textContent();
    // "content" appears once per page × 3 pages = 3 matches minimum
    expect(countText).toMatch(/\d+\s*\/\s*[3-9]/);
  });

  test("clicking Next when on last match of page 1 jumps to page 2", async ({
    page,
  }) => {
    await typeQuery(page, "content");
    // Advance to match on page 2 (1 match per page, so Next once from match 1)
    await page.locator("#search-next").click();
    // Page indicator should update to page 2 (or the page of the second match)
    await expect(page.locator("#page-indicator")).toHaveText("Page 2 of 3", {
      timeout: 5_000,
    });
  });

  test("stepping Next through matches reaches page 3", async ({ page }) => {
    await typeQuery(page, "content");
    // One match per page; step forward to the page-3 match.
    await page.locator("#search-next").click();
    await page.locator("#search-next").click();
    await expect(page.locator("#page-indicator")).toHaveText("Page 3 of 3", {
      timeout: 8_000,
    });
  });
});

// ------------------------------------------------------------------
// Yellow highlight overlay
// ------------------------------------------------------------------

test.describe("Search bar — yellow highlight overlay", () => {
  test.beforeEach(async ({ page }) => {
    await openDocument(page, paragraphsFixture, "Page 1 of 1");
    // Wait for first page canvas to render
    await expect(
      page.locator(".page-slot:first-child canvas")
    ).toBeVisible({ timeout: 10_000 });
  });

  test("a highlight overlay div appears after a successful search", async ({
    page,
  }) => {
    await typeQuery(page, "Alpha");
    // Wait for the highlight to appear on the page slot
    await expect(page.locator(".search-highlight")).toBeVisible({
      timeout: 5_000,
    });
  });

  test("the active highlight div has the --active CSS class", async ({
    page,
  }) => {
    await typeQuery(page, "Alpha");
    await expect(page.locator(".search-highlight--active").first()).toBeVisible({
      timeout: 5_000,
    });
  });

  test("highlight overlay is positioned over the page-slot (not outside it)", async ({
    page,
  }) => {
    await typeQuery(page, "Alpha");
    await page.waitForSelector(".search-highlight", { timeout: 5_000 });

    const inSlot = await page.evaluate(() => {
      const highlight = document.querySelector(".search-highlight");
      const slot = document.querySelector(".page-slot");
      if (!highlight || !slot) return false;
      // The highlight should be a direct child of the page-slot
      return highlight.parentElement === slot;
    });
    expect(inSlot).toBe(true);
  });

  test("clearing the search input removes the highlight", async ({ page }) => {
    await typeQuery(page, "Alpha");
    await expect(page.locator(".search-highlight")).toBeVisible({
      timeout: 5_000,
    });

    // Clear by clicking the close button
    await page.locator("#search-close").click();
    await expect(page.locator(".search-highlight")).toHaveCount(0);
  });

  test("changing the query replaces the highlight", async ({ page }) => {
    await typeQuery(page, "Alpha");
    await expect(page.locator(".search-highlight")).toBeVisible({
      timeout: 5_000,
    });

    // Change query (bar is already open)
    await page.locator("#search-input").fill("Beta");
    await page.waitForTimeout(500);
    // Still should have a highlight (for Beta now)
    await expect(page.locator(".search-highlight")).toBeVisible({
      timeout: 5_000,
    });
  });
});

// ------------------------------------------------------------------
// Close button and ESC key
// ------------------------------------------------------------------

test.describe("Search bar — close", () => {
  test("close button clears the query, count, highlights, and hides the bar", async ({ page }) => {
    await openDocument(page, paragraphsFixture, "Page 1 of 1");
    await typeQuery(page, "Alpha");
    await expect(page.locator("#search-count")).toHaveText(/\d+\s*\/\s*\d+/);

    await page.locator("#search-close").click();
    // Bar should be hidden
    await expect(page.locator("#search-bar")).not.toHaveClass(/search-bar--open/);
    // Input should be empty
    await expect(page.locator("#search-input")).toHaveValue("");
    // Count cleared and highlights removed
    await expect(page.locator("#search-count")).toHaveText("");
    await expect(page.locator(".search-highlight")).toHaveCount(0);
    // Prev/Next should be disabled again
    await expect(page.locator("#search-prev")).toBeDisabled();
    await expect(page.locator("#search-next")).toBeDisabled();
  });

  test("Escape key closes and hides the search bar", async ({ page }) => {
    await openDocument(page, paragraphsFixture, "Page 1 of 1");
    await typeQuery(page, "Alpha");
    await page.locator("#search-input").press("Escape");
    // Bar should be hidden
    await expect(page.locator("#search-bar")).not.toHaveClass(/search-bar--open/);
    await expect(page.locator("#search-input")).toHaveValue("");
    await expect(page.locator("#search-count")).toHaveText("");
  });

  test("Ctrl+F re-opens the bar after it was closed", async ({ page }) => {
    await showReader(page);
    // Open, then close
    await openFindBar(page);
    await page.locator("#search-close").click();
    await expect(page.locator("#search-bar")).not.toHaveClass(/search-bar--open/);
    // Re-open
    await openFindBar(page);
    await expect(page.locator("#search-input")).toBeVisible();
  });
});

// ------------------------------------------------------------------
// Layout regression — search bar must not break existing layout
// ------------------------------------------------------------------

test.describe("Search bar — layout invariants", () => {
  test.beforeEach(async ({ page }) => {
    await openDocument(page, threePagesFixture, "Page 1 of 3");
  });

  test("header stays within the viewport with search bar present", async ({
    page,
  }) => {
    const viewportH = page.viewportSize()!.height;
    const box = await page.locator("header").boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    // Allow for a header that's grown by the search bar (up to 2× original height)
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewportH);
  });

  test("canvas-container is still scrollable with search bar present", async ({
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

  test("AI panel is still visible with search results open", async ({
    page,
  }) => {
    // The AI panel is closed by default; open it, then search.
    await page.locator("#btn-ai-toggle").click();
    await expect(page.locator("#ai-panel")).toHaveClass(/ai-panel--open/);
    await typeQuery(page, "content");
    await expect(page.locator("#search-count")).toHaveText(/^1 \/ \d+$/);
    await expect(page.locator("#ai-panel")).toBeVisible();
    // The find bar must not cover the panel.
    const bar = (await page.locator("#search-bar").boundingBox())!;
    const panel = (await page.locator("#ai-panel").boundingBox())!;
    expect(bar.x + bar.width).toBeLessThanOrEqual(panel.x + 1);
  });

  test("TOC toggle still works with search results open", async ({ page }) => {
    await typeQuery(page, "content");
    await page.locator("#btn-toc-toggle").click();
    await expect(page.locator("#toc-panel")).toHaveClass(/toc-panel--open/);
  });
});
