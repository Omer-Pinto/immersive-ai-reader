/**
 * E2E tests — Table of Contents (TOC) sidebar.
 *
 * Covers issue #2 acceptance criteria:
 *   1. TOC renders entries from a PDF with an embedded outline.
 *   2. Clicking a TOC entry scrolls to that page (Position updates).
 *   3. PDF with no outline shows graceful "No contents" state.
 *   4. Reading still works normally (existing tests remain green).
 *
 * Fixtures:
 *   outline.pdf  — 7-page PDF with embedded 2-level outline (pdfkit-generated).
 *   three-pages.pdf — 3-page PDF with NO outline (pdf-lib-generated).
 */
import { test, expect } from "@playwright/test";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const outlineFixturePath = resolve(__dirname, "../fixtures/outline.pdf");
const noOutlineFixturePath = resolve(__dirname, "../fixtures/three-pages.pdf");

// ------------------------------------------------------------------
// Helper: open a file in the reader and wait for it to load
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

/** Reveal the Reader shell without opening a document (app is library-first). */
async function showReader(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/");
  await page.evaluate(() => {
    document.querySelector("#library-view")?.setAttribute("hidden", "");
    document.querySelector("#app")?.removeAttribute("hidden");
  });
}

/**
 * Open the children of the entry that targets `tocPage` by clicking its
 * expand arrow (child entries are collapsed until their parent is opened).
 */
async function expandEntry(
  page: import("@playwright/test").Page,
  tocPage: number
): Promise<void> {
  await page
    .locator(".toc-row", { has: page.locator(`[data-toc-page="${tocPage}"]`) })
    .locator(".toc-toggle")
    .click();
}

// ------------------------------------------------------------------
// TOC button presence
// ------------------------------------------------------------------

test.describe("TOC sidebar — Contents button", () => {
  test("a Contents icon button is present in the header", async ({ page }) => {
    await showReader(page);
    // The toggle is now an icon button (≡ glyph) with aria-label="Contents"
    await expect(page.locator("#btn-toc-toggle")).toBeVisible();
    await expect(page.locator("#btn-toc-toggle")).toHaveAttribute("aria-label", "Contents");
  });

  test("TOC panel is hidden by default (not open)", async ({ page }) => {
    await showReader(page);
    // Panel exists but has width: 0 (closed); aria-hidden = 'true'
    await expect(page.locator("#toc-panel")).toHaveAttribute("aria-hidden", "true");
  });

  test("clicking the icon toggles the sidebar open", async ({ page }) => {
    await showReader(page);
    await page.locator("#btn-toc-toggle").click();
    await expect(page.locator("#toc-panel")).toHaveAttribute("aria-hidden", "false");
    await expect(page.locator("#toc-panel")).toHaveClass(/toc-panel--open/);
  });

  test("clicking the icon again closes the sidebar", async ({ page }) => {
    await showReader(page);
    await page.locator("#btn-toc-toggle").click();
    await page.locator("#btn-toc-toggle").click();
    await expect(page.locator("#toc-panel")).toHaveAttribute("aria-hidden", "true");
  });

  test("close button (×) inside the panel header closes the sidebar", async ({ page }) => {
    await showReader(page);
    // Open the panel via the icon
    await page.locator("#btn-toc-toggle").click();
    await expect(page.locator("#toc-panel")).toHaveClass(/toc-panel--open/);
    // Close via the in-panel × button
    await page.locator(".toc-close-btn").click();
    await expect(page.locator("#toc-panel")).toHaveAttribute("aria-hidden", "true");
    await expect(page.locator("#toc-panel")).not.toHaveClass(/toc-panel--open/);
  });
});

// ------------------------------------------------------------------
// TOC with no-outline PDF (graceful fallback)
// ------------------------------------------------------------------

test.describe("TOC sidebar — no-outline PDF (three-pages.pdf)", () => {
  test.beforeEach(async ({ page }) => {
    await openDocument(page, noOutlineFixturePath, "Page 1 of 3");
    // Open the TOC sidebar
    await page.locator("#btn-toc-toggle").click();
  });

  test("shows 'No contents in this PDF.' when the PDF has no outline", async ({
    page,
  }) => {
    await expect(page.locator(".toc-empty")).toBeVisible({ timeout: 5_000 });
    await expect(page.locator(".toc-empty")).toHaveText("No contents in this PDF.");
  });

  test("reading still works — Next advances page indicator", async ({ page }) => {
    await page.locator("#btn-next").click();
    await expect(page.locator("#page-indicator")).toHaveText("Page 2 of 3", {
      timeout: 10_000,
    });
  });
});

// ------------------------------------------------------------------
// TOC with outline PDF
// ------------------------------------------------------------------

test.describe("TOC sidebar — outline PDF (outline.pdf)", () => {
  test.beforeEach(async ({ page }) => {
    await openDocument(page, outlineFixturePath, "Page 1 of 7");
    // Open the TOC sidebar
    await page.locator("#btn-toc-toggle").click();
    // Wait for TOC entries to appear
    await expect(page.locator(".toc-entry").first()).toBeVisible({ timeout: 8_000 });
  });

  test("renders top-level TOC entries from the outline", async ({ page }) => {
    // Should have at least 2 top-level entries (Part I and Part II)
    // Each entry sits in a row next to its expand/collapse arrow.
    const topEntries = page.locator(".toc-list--root > .toc-item > .toc-row > .toc-entry");
    await expect(topEntries).toHaveCount(2);
    await expect(topEntries.first()).toContainText("Part I");
    await expect(topEntries.nth(1)).toContainText("Part II");
  });

  test("renders nested (child) TOC entries", async ({ page }) => {
    // Chapter 1 and Chapter 2 are nested under Part I
    const allEntries = page.locator(".toc-entry");
    // We expect 6 total: Part I, Ch1, Ch2, Part II, Ch3, Ch4
    await expect(allEntries).toHaveCount(6);
  });

  test("each entry has a data-toc-page attribute with its target page", async ({
    page,
  }) => {
    // Part I → page 2
    const partI = page.locator('[data-toc-page="2"]');
    await expect(partI).toBeVisible();
    await expect(partI).toContainText("Part I");
  });

  test("clicking a top-level entry updates the page indicator", async ({
    page,
  }) => {
    // Click "Part II: Advanced Topics" which targets page 5
    const partII = page.locator('[data-toc-page="5"]');
    await partII.click();
    await expect(page.locator("#page-indicator")).toHaveText("Page 5 of 7", {
      timeout: 10_000,
    });
  });

  test("nested entries start collapsed and the arrow opens them", async ({ page }) => {
    const ch3 = page.locator('[data-toc-page="6"]');
    await expect(ch3).toBeHidden();
    await expandEntry(page, 5);
    await expect(ch3).toBeVisible();
  });

  test("clicking a nested entry jumps to the correct page", async ({ page }) => {
    // Chapters start collapsed under their part: open "Part II" (page 5) first.
    await expandEntry(page, 5);
    // Click "Chapter 3: Deep Dive" which targets page 6
    const ch3 = page.locator('[data-toc-page="6"]');
    await ch3.click();
    await expect(page.locator("#page-indicator")).toHaveText("Page 6 of 7", {
      timeout: 10_000,
    });
  });

  test("clicking a TOC entry scrolls its page slot into view", async ({
    page,
  }) => {
    // Chapters start collapsed under their part: open "Part II" (page 5) first.
    await expandEntry(page, 5);
    // Click "Chapter 4: Conclusion" → page 7
    const ch4 = page.locator('[data-toc-page="7"]');
    await ch4.click();

    // Give smooth-scroll time to settle
    await page.waitForTimeout(700);

    const page7Slot = page.locator('.page-slot[data-page="7"]');
    await expect(page7Slot).toBeInViewport({ ratio: 0.1, timeout: 8_000 });
  });

  test("clicking 'Chapter 1' then 'Chapter 2' navigates to page 4", async ({
    page,
  }) => {
    // Chapters start collapsed under their part: open "Part I" (page 2) first.
    await expandEntry(page, 2);
    await page.locator('[data-toc-page="3"]').click();
    await expect(page.locator("#page-indicator")).toHaveText("Page 3 of 7", {
      timeout: 10_000,
    });

    await page.locator('[data-toc-page="4"]').click();
    await expect(page.locator("#page-indicator")).toHaveText("Page 4 of 7", {
      timeout: 10_000,
    });
  });
});

// ------------------------------------------------------------------
// Layout invariants — TOC sidebar must not break existing layout
// ------------------------------------------------------------------

test.describe("TOC sidebar — layout invariants", () => {
  test.beforeEach(async ({ page }) => {
    await openDocument(page, noOutlineFixturePath, "Page 1 of 3");
  });

  test("header stays within viewport with TOC closed", async ({ page }) => {
    const viewportH = page.viewportSize()!.height;
    const box = await page.locator("header").boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewportH + 1);
  });

  test("header stays within viewport with TOC open", async ({ page }) => {
    await page.locator("#btn-toc-toggle").click();
    const viewportH = page.viewportSize()!.height;
    const box = await page.locator("header").boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewportH + 1);
  });

  test("canvas-container is scrollable with TOC open", async ({ page }) => {
    await page.locator("#btn-toc-toggle").click();
    // Wait for TOC panel to animate open
    await page.waitForTimeout(300);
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

  test("AI panel is still visible with TOC open", async ({ page }) => {
    // The AI panel is closed by default; open it, then open Contents.
    await page.locator("#btn-ai-toggle").click();
    await expect(page.locator("#ai-panel")).toHaveClass(/ai-panel--open/);
    await page.locator("#btn-toc-toggle").click();
    await expect(page.locator("#toc-panel")).toHaveClass(/toc-panel--open/);
    await expect(page.locator("#ai-panel")).toBeVisible();
    await expect(page.locator("#ai-panel")).toBeInViewport();
  });
});
