/**
 * E2E tests — Playwright browser tests for the render layer.
 *
 * Covers the two bugs fixed in this slice:
 *   Bug 1 — continuous vertical scroll: Position follows scroll; go-to-page
 *            scrolls to the target page.
 *   Bug 2 — empty-state prompt is hidden once a Document is loaded.
 *
 * The old "click Next renders page 2" single-canvas test is replaced by
 * scroll-model equivalents.
 */
import { test, expect } from "@playwright/test";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const fixturePath = resolve(__dirname, "../fixtures/three-pages.pdf");

/** Reveal the Reader shell without opening a document (app is library-first). */
async function showReader(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/");
  await page.evaluate(() => {
    document.querySelector("#library-view")?.setAttribute("hidden", "");
    document.querySelector("#app")?.removeAttribute("hidden");
  });
}

test.describe("Reader — initial state", () => {
  test("page indicator shows 'No document open' before any PDF is loaded", async ({
    page,
  }) => {
    await showReader(page);
    await expect(page.locator("#page-indicator")).toHaveText("No document open");
  });

  test("empty-state prompt is visible before any PDF is loaded", async ({
    page,
  }) => {
    await showReader(page);
    await expect(page.locator("#empty-state")).toBeVisible();
  });
});

test.describe("Reader — after opening a Document (Bug 2)", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.locator("#open-file").setInputFiles(fixturePath);
    // Wait for the document to load and page indicator to update
    await expect(page.locator("#page-indicator")).toHaveText("Page 1 of 3", {
      timeout: 15_000,
    });
  });

  test("empty-state prompt is NOT visible once a Document is loaded", async ({
    page,
  }) => {
    await expect(page.locator("#empty-state")).toBeHidden();
  });

  test("page scroll column is visible once a Document is loaded", async ({
    page,
  }) => {
    await expect(page.locator("#page-scroll")).toBeVisible();
  });

  test("page indicator shows 'Page 1 of 3' on open", async ({ page }) => {
    await expect(page.locator("#page-indicator")).toHaveText("Page 1 of 3");
  });

  test("three page-slot elements are created for the 3-page fixture", async ({
    page,
  }) => {
    const slots = page.locator(".page-slot");
    await expect(slots).toHaveCount(3);
  });

  test("page 1 canvas is rendered (lazy-render rendered the first page)", async ({
    page,
  }) => {
    // The first page slot should have a canvas rendered inside it
    const firstSlotCanvas = page.locator(".page-slot:first-child canvas");
    await expect(firstSlotCanvas).toBeVisible({ timeout: 10_000 });
  });
});

test.describe("Reader — scroll model (Bug 1)", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.locator("#open-file").setInputFiles(fixturePath);
    await expect(page.locator("#page-indicator")).toHaveText("Page 1 of 3", {
      timeout: 15_000,
    });
  });

  test("clicking Next advances page indicator to page 2", async ({ page }) => {
    await page.locator("#btn-next").click();
    await expect(page.locator("#page-indicator")).toHaveText("Page 2 of 3", {
      timeout: 10_000,
    });
  });

  test("clicking Prev from page 2 returns to page 1", async ({ page }) => {
    await page.locator("#btn-next").click();
    await expect(page.locator("#page-indicator")).toHaveText("Page 2 of 3", {
      timeout: 10_000,
    });
    await page.locator("#btn-prev").click();
    await expect(page.locator("#page-indicator")).toHaveText("Page 1 of 3", {
      timeout: 10_000,
    });
  });

  test("go-to-page input scrolls to and reflects that page", async ({
    page,
  }) => {
    const pageInput = page.locator("#page-input");
    await pageInput.fill("3");
    await pageInput.press("Enter");

    // Page indicator and input should both reflect page 3
    await expect(page.locator("#page-indicator")).toHaveText("Page 3 of 3", {
      timeout: 10_000,
    });
    await expect(pageInput).toHaveValue("3");
  });

  test("go-to-page scrolls the third page slot into view", async ({ page }) => {
    const pageInput = page.locator("#page-input");
    await pageInput.fill("3");
    await pageInput.press("Enter");

    // Give the smooth scroll a moment to complete
    await page.waitForTimeout(600);

    // The third page slot should be in the viewport
    const thirdSlot = page.locator(".page-slot[data-page='3']");
    await expect(thirdSlot).toBeInViewport({ ratio: 0.1, timeout: 5_000 });
  });

  test("page 2 canvas renders after scrolling to it via Next", async ({
    page,
  }) => {
    await page.locator("#btn-next").click();
    await expect(page.locator("#page-indicator")).toHaveText("Page 2 of 3", {
      timeout: 10_000,
    });
    // After navigating to page 2, page 2's canvas should appear
    const secondSlotCanvas = page.locator(".page-slot[data-page='2'] canvas");
    await expect(secondSlotCanvas).toBeVisible({ timeout: 10_000 });
  });
});

/**
 * Layout invariants — REGRESSION for the flex-shell bug where #app had no
 * flex column, so #canvas-container ballooned to full content height. That
 * pushed the toolbar off-screen and made the page unscrollable. The earlier
 * tests all passed during that bug because they navigate via scrollIntoView,
 * which works regardless of whether the container itself scrolls. These assert
 * the actual rendered layout instead.
 */
test.describe("Reader — layout invariants (regression)", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.locator("#open-file").setInputFiles(fixturePath);
    await expect(page.locator("#page-indicator")).toHaveText("Page 1 of 3", {
      timeout: 15_000,
    });
  });

  test("toolbar (header + nav) stays within the viewport after a Document loads", async ({
    page,
  }) => {
    const viewportH = page.viewportSize()!.height;
    for (const sel of ["header", "nav"]) {
      const box = await page.locator(sel).boundingBox();
      expect(box, `${sel} should have a box`).not.toBeNull();
      // Was the bug: header.y === -131 (pushed off the top).
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.y + box!.height).toBeLessThanOrEqual(viewportH + 1);
    }
  });

  test("the page area sits BELOW the toolbar, not under it", async ({
    page,
  }) => {
    const nav = (await page.locator("nav").boundingBox())!;
    const container = (await page.locator("#canvas-container").boundingBox())!;
    // The scroll container must start at or below the bottom of the nav.
    expect(container.y).toBeGreaterThanOrEqual(nav.y + nav.height - 1);
  });

  test("scroll container is capped to the viewport and actually scrollable", async ({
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
    // Was the bug: clientHeight === scrollHeight (==434979), i.e. the container
    // grew to fit ALL pages instead of being capped + scrolling internally.
    expect(metrics.clientHeight).toBeLessThanOrEqual(metrics.viewportH);
    expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
  });

  test("setting scrollTop on the container actually scrolls it", async ({
    page,
  }) => {
    const moved = await page.evaluate(() => {
      const c = document.querySelector("#canvas-container") as HTMLElement;
      const before = c.scrollTop;
      c.scrollTop = 1000;
      const after = c.scrollTop;
      c.scrollTop = before;
      return after - before;
    });
    expect(moved).toBeGreaterThan(0);
  });
});
