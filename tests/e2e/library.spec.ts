/**
 * E2E — Library shelf + Reader open/resume + streaming narration wiring.
 *
 * The FastAPI backend isn't running under Playwright, so we stub `/api/*` with
 * page.route: a one-book library, the real fixture PDF for /file, a saved
 * position, a 2-chunk narration plan, and a tiny valid WAV per chunk so the
 * real <audio> element actually plays and the streaming state machine advances.
 */
import { test, expect, type Page } from "@playwright/test";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { readFileSync } from "fs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const fixtureBytes = readFileSync(resolve(__dirname, "../fixtures/three-pages.pdf"));

/** Build a tiny valid 8-bit PCM mono WAV (~0.2 s of silence). */
function makeWav(): Buffer {
  const sampleRate = 8000;
  const dataSize = 1600;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  buf.fill(128, 44); // unsigned-8-bit silence
  return buf;
}

interface StubState {
  savedPositions: number[];
}

async function stubBackend(page: Page): Promise<StubState> {
  const state: StubState = { savedPositions: [] };

  await page.route("**/api/books", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        { id: 1, title: "Test Book", author: "A. Author", page_count: 3 },
      ]),
    })
  );

  await page.route("**/api/books/1/cover", (route) => route.fulfill({ status: 404 }));

  await page.route("**/api/books/1/file", (route) =>
    route.fulfill({ status: 200, contentType: "application/pdf", body: fixtureBytes })
  );

  await page.route("**/api/books/1/position", (route) => {
    if (route.request().method() === "PUT") {
      const body = JSON.parse(route.request().postData() ?? "{}") as { page: number };
      state.savedPositions.push(body.page);
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ page: body.page }) });
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ page: 0 }) });
  });

  await page.route("**/api/books/1/narration/plan**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ page: 0, chunk_count: 2 }) })
  );

  await page.route("**/api/books/1/narration/chunk**", (route) =>
    route.fulfill({ status: 200, contentType: "audio/wav", body: makeWav() })
  );

  return state;
}

async function openTheBook(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator(".library-book-card")).toHaveCount(1);
  await page.locator('button[aria-label="Open Test Book"]').click();
  await expect(page.locator("#page-indicator")).toHaveText("Page 1 of 3", { timeout: 15_000 });
}

test.beforeEach(async ({ page }) => {
  await stubBackend(page);
});

// ------------------------------------------------------------------
// Library
// ------------------------------------------------------------------

test.describe("Library", () => {
  test("renders app icon and wordmark branding at the top of the Library view", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator(".library-brand-logo")).toBeVisible();
    await expect(page.locator(".library-brand-logo")).toHaveAttribute("alt", "Immersive AI Reader app icon");
    await expect(page.locator(".library-brand-name")).toHaveText("Immersive AI Reader");
  });

  test("renders a book card with title and author from the backend", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator(".library-book-title")).toHaveText("Test Book");
    await expect(page.locator(".library-book-author")).toHaveText("A. Author");
  });

  test("opening a card switches to the Reader and renders the PDF", async ({ page }) => {
    await openTheBook(page);
    await expect(page.locator("#app")).toBeVisible();
    await expect(page.locator("#library-view")).toBeHidden();
    await expect(page.locator(".page-slot")).toHaveCount(3);
  });

  test("the ← Library button returns to the shelf", async ({ page }) => {
    await openTheBook(page);
    await page.locator("#btn-library").click();
    await expect(page.locator("#library-view")).toBeVisible();
    await expect(page.locator("#app")).toBeHidden();
  });

  test("reading saves the position back to the backend (debounced)", async ({ page }) => {
    const state = await stubBackend(page); // capture this run's state
    await openTheBook(page);
    await page.locator("#page-input").fill("2");
    await page.locator("#page-input").press("Enter");
    await expect(page.locator("#page-indicator")).toHaveText("Page 2 of 3");
    // 1-based page 2 → 0-based 1 persisted.
    await expect.poll(() => state.savedPositions.at(-1)).toBe(1);
  });
});

// ------------------------------------------------------------------
// Streaming narration (stubbed neural backend)
// ------------------------------------------------------------------

test.describe("Streaming narration", () => {
  test("Play streams chunk 0 and highlights the current page", async ({ page }) => {
    await openTheBook(page);
    await page.locator("#narrate-play").click();

    // Audio element points at the streaming chunk endpoint (0-based page 0).
    await expect
      .poll(() => page.locator("#narrate-audio").evaluate((a: HTMLAudioElement) => a.src))
      .toContain("/api/books/1/narration/chunk?page=0&i=0");

    await expect(page.locator("#narrate-status")).toHaveText(/Reading page 1|Generating page 1/);
    await expect(page.locator('.page-slot[data-page="1"] .narrate-mark')).toBeVisible();
    await expect(page.locator("#narrate-play")).toHaveText("⏸ Pause");
  });

  test("Stop clears the audio and the highlight", async ({ page }) => {
    await openTheBook(page);
    await page.locator("#narrate-play").click();
    await expect(page.locator(".narrate-mark")).toHaveCount(1);

    await page.locator("#narrate-stop").click();
    await expect(page.locator("#narrate-status")).toHaveText("Stopped.");
    await expect(page.locator(".narrate-mark")).toHaveCount(0);
    await expect(page.locator("#narrate-play")).toHaveText("▶ Play");
  });
});
