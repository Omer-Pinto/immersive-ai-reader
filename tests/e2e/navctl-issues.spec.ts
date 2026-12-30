/**
 * E2E tests for Issues #16a, #16b, #16c, #12.
 *
 * Uses the stub-backend approach (page.route) so tests run headless without a
 * real FastAPI/TTS stack.  Real-audio timing in headless Chromium is too flaky
 * for sub-second assertions, so we test the state-machine behaviour via
 * observable DOM state (elapsed display, seek bar value, record inputs).
 *
 * Fake WAV: a 10-second silent chunk (80000 samples @ 8000 Hz, 8-bit mono PCM).
 * We synthesize two chunks per page so cross-chunk seek can be exercised.
 */
import { test, expect, type Page } from "@playwright/test";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { readFileSync } from "fs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const fixtureBytes = readFileSync(resolve(__dirname, "../fixtures/three-pages.pdf"));

/**
 * Build a PCM WAV with the specified duration in seconds (8000 Hz, 8-bit mono).
 * We clamp at 400 000 samples (50 s) to keep memory sane.
 */
function makeWav(durationSeconds = 30): Buffer {
  const sampleRate = 8000;
  const dataSize = Math.min(sampleRate * durationSeconds, 400_000);
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);          // PCM
  buf.writeUInt16LE(1, 22);          // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  buf.fill(128, 44);                 // silence
  return buf;
}

// 30-second chunks so seeking to +10, +10 (=20s in chunk 1) stays well within bounds.
const wav30s = makeWav(30);

// 3-page fixture book, 2 chunks per page, each chunk 10 s → 20 s total per page.
async function stubBackend(page: Page, savedPage = 0): Promise<void> {
  await page.route("**/api/books", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        { id: 1, title: "Test Book", author: "Test Author", page_count: 3 },
      ]),
    })
  );

  await page.route("**/api/books/1/cover", (route) => route.fulfill({ status: 404 }));

  await page.route("**/api/books/1/file", (route) =>
    route.fulfill({ status: 200, contentType: "application/pdf", body: fixtureBytes })
  );

  await page.route("**/api/books/1/position", (route) => {
    if (route.request().method() === "PUT") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ page: 0 }) });
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ page: savedPage }) });
  });

  // 2 chunks per page, each ~10 s.
  await page.route("**/api/books/1/narration/plan**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ page: 0, chunk_count: 2 }) })
  );

  // Answer byte-range requests like the real server does. Without this the
  // browser treats the audio as not seekable, so every seek snaps back to 0
  // and the relative-seek tests cannot tell a working seek from a broken one.
  await page.route("**/api/books/1/narration/chunk**", (route) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers()["range"] ?? "");
    if (!range) {
      return route.fulfill({
        status: 200,
        contentType: "audio/wav",
        headers: { "Accept-Ranges": "bytes" },
        body: wav30s,
      });
    }
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), wav30s.length - 1) : wav30s.length - 1;
    return route.fulfill({
      status: 206,
      contentType: "audio/wav",
      headers: {
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${wav30s.length}`,
      },
      body: wav30s.subarray(start, end + 1),
    });
  });

  // Sections for record chapter modes — a simple 3-section book (0-based pages).
  await page.route("**/api/books/1/sections", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        { sec_id: "1-0", title: "Front Matter", level: 1, start_page: 0, end_page: 0 },
        { sec_id: "1-1", title: "Chapter 1", level: 1, start_page: 1, end_page: 1 },
        { sec_id: "1-2", title: "Chapter 2", level: 1, start_page: 2, end_page: 2 },
      ]),
    })
  );

  await page.route("**/api/books/1/narration/record**", (route) =>
    route.fulfill({ status: 200, contentType: "audio/wav", body: makeWav(1) })
  );
}

async function openBook(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator(".library-book-card")).toHaveCount(1, { timeout: 10_000 });
  await page.locator('button[aria-label="Open Test Book"]').click();
  await expect(page.locator("#page-indicator")).toHaveText("Page 1 of 3", { timeout: 15_000 });
}

/**
 * Start narration and wait for it to be in a playing state.
 * Waits for the status to show "Reading page 1" and the seek bar to be enabled.
 */
async function startNarrationAndWaitForPlay(page: Page): Promise<void> {
  await page.locator("#narrate-play").click();
  // Wait until the narration starts playing (status updates and seek bar is enabled)
  await expect(page.locator("#narrate-status")).toContainText(/Reading page|Paused/, { timeout: 20_000 });
  await expect(page.locator("#narrate-seek")).not.toBeDisabled({ timeout: 10_000 });
}

// ------------------------------------------------------------------
// Issue #16a — relative seek accumulation
// ------------------------------------------------------------------

test.describe("Issue #16a — relative seek accumulates correctly", () => {
  test.beforeEach(async ({ page }) => {
    await stubBackend(page);
  });

  test("+10 twice moves elapsed by ~20s (not stuck at 0)", async ({ page }) => {
    await openBook(page);
    await startNarrationAndWaitForPlay(page);

    // Wait for both chunks to be probed (full 60s = 2×30s known).
    await expect(page.locator("#narrate-duration")).toHaveText("1:00", { timeout: 15_000 });

    const durationText = await page.locator("#narrate-duration").textContent();
    console.log("Duration after load:", durationText);

    // Read initial elapsed
    const initialElapsed = await page.locator("#narrate-elapsed").textContent();
    console.log("Initial elapsed:", initialElapsed);

    // Click +10 twice
    const plus10 = page.locator('button[aria-label="Seek forward 10 seconds"]');
    await plus10.click();
    await page.waitForTimeout(100); // brief wait for DOM update

    const afterFirst = await page.locator("#narrate-elapsed").textContent();
    console.log("After first +10:", afterFirst);

    await plus10.click();
    await page.waitForTimeout(100);

    const afterSecond = await page.locator("#narrate-elapsed").textContent();
    console.log("After second +10:", afterSecond);

    // Both presses must have moved us — second > first, and first > initial.
    // Parse M:SS format
    const parseElapsed = (text: string | null): number => {
      if (!text) return 0;
      const parts = text.split(":").map(Number);
      return (parts[0] ?? 0) * 60 + (parts[1] ?? 0);
    };

    const initialSec = parseElapsed(initialElapsed);
    const firstSec = parseElapsed(afterFirst);
    const secondSec = parseElapsed(afterSecond);

    console.log(`Elapsed: initial=${initialSec}s, after1st=${firstSec}s, after2nd=${secondSec}s`);

    // First press should have moved forward.
    expect(firstSec).toBeGreaterThan(initialSec);
    // Second press should have moved further (accumulation).
    expect(secondSec).toBeGreaterThan(firstSec);
    // Together they should have moved ~20 seconds.
    expect(secondSec - initialSec).toBeGreaterThanOrEqual(18); // allow 2s rounding
  });

  test("seek bar value advances after each +10 press (both chunks probed)", async ({ page }) => {
    await openBook(page);
    await startNarrationAndWaitForPlay(page);
    // Wait until BOTH chunks are probed (full 1:00 = 2×30s known) before seeking.
    // This ensures totalLoaded > 0 and cross-chunk seek is possible.
    await expect(page.locator("#narrate-duration")).toHaveText("1:00", { timeout: 15_000 });

    const getSeekValue = async () => {
      const v = parseFloat(await page.locator("#narrate-seek").inputValue());
      const t = await page.locator("#narrate-elapsed").textContent();
      return { v, t };
    };

    // Debug: check state before seeking
    const statusText = await page.locator("#narrate-status").textContent();
    const seekDisabled = await page.locator("#narrate-seek").isDisabled();
    const durationNow = await page.locator("#narrate-duration").textContent();
    console.log(`State: status=${statusText}, seekDisabled=${seekDisabled}, duration=${durationNow}`);

    // Seek from 0: first +10 → 10, second +10 → 20.
    // The app computes each jump from the audio element's real position, so the
    // stub serves the audio with byte ranges (see stubBackend) to make it seekable.
    const { v: before, t: t0 } = await getSeekValue();
    await page.locator('button[aria-label="Seek forward 10 seconds"]').click();
    const { v: after1, t: t1 } = await getSeekValue();
    await page.locator('button[aria-label="Seek forward 10 seconds"]').click();
    const { v: after2, t: t2 } = await getSeekValue();

    const audioCurrentTime = await page.evaluate(() => {
      const a = document.querySelector<HTMLAudioElement>("#narrate-audio");
      return a ? { ct: a.currentTime, rs: a.readyState, paused: a.paused } : null;
    });
    console.log(`Seek bar: before=${before}(${t0}), after1=${after1}(${t1}), after2=${after2}(${t2}), audio=${JSON.stringify(audioCurrentTime)}`);

    // Each press must have advanced the committed position.
    expect(after1).toBeGreaterThan(before + 5);
    expect(after2).toBeGreaterThan(after1 + 5);
  });
});

// ------------------------------------------------------------------
// Issue #16b — record range defaults to current page
// ------------------------------------------------------------------

test.describe("Issue #16b — record range defaults to current reader page", () => {
  test.beforeEach(async ({ page }) => {
    await stubBackend(page);
  });

  test("record inputs show page 1 on book open (position=0)", async ({ page }) => {
    await openBook(page);
    // Narration panel is present; scope should be range by default.
    const scopeSel = page.locator("#narrate-record-scope");
    await expect(scopeSel).not.toBeDisabled({ timeout: 5_000 });
    // The scope starts as "range"; inputs should reflect current page (1).
    await expect(page.locator("#narrate-record-from")).toHaveValue("1");
    await expect(page.locator("#narrate-record-to")).toHaveValue("1");
  });

  test("record inputs update when reader navigates to page 2", async ({ page }) => {
    await openBook(page);
    // Navigate to page 2
    await page.locator("#btn-next").click();
    await expect(page.locator("#page-indicator")).toContainText("Page 2", { timeout: 5_000 });
    // Record range should now reflect page 2
    await expect(page.locator("#narrate-record-from")).toHaveValue("2");
    await expect(page.locator("#narrate-record-to")).toHaveValue("2");
  });

  test("record inputs update when reader navigates to page 3", async ({ page }) => {
    await openBook(page);
    await page.locator("#btn-next").click();
    await expect(page.locator("#page-indicator")).toContainText("Page 2", { timeout: 5_000 });
    await page.locator("#btn-next").click();
    await expect(page.locator("#page-indicator")).toContainText("Page 3", { timeout: 5_000 });
    await expect(page.locator("#narrate-record-from")).toHaveValue("3");
    await expect(page.locator("#narrate-record-to")).toHaveValue("3");
  });

  test("record inputs do NOT change once user has edited them", async ({ page }) => {
    await openBook(page);
    // The record controls live in a popover that is closed until Record is clicked.
    await page.locator("#narrate-record-trigger").click();
    await expect(page.locator("#narrate-record-popover")).toBeVisible();
    // User edits the record-from field
    await page.locator("#narrate-record-scope").selectOption("range");
    await page.locator("#narrate-record-from").fill("1");
    await page.locator("#narrate-record-from").dispatchEvent("input");
    // Now navigate
    await page.locator("#btn-next").click();
    await expect(page.locator("#page-indicator")).toContainText("Page 2", { timeout: 5_000 });
    // The from should stay at 1 (user-set), but to should update to 2 (not user-set)
    await expect(page.locator("#narrate-record-from")).toHaveValue("1");
    await expect(page.locator("#narrate-record-to")).toHaveValue("2");
  });
});

// ------------------------------------------------------------------
// Issue #12 — chapter nav buttons
// ------------------------------------------------------------------

test.describe("Issue #12 — previous/next chapter buttons", () => {
  test.beforeEach(async ({ page }) => {
    await stubBackend(page);
  });

  test("prev-chapter and next-chapter buttons are present in the nav", async ({ page }) => {
    await openBook(page);
    await expect(page.locator("#btn-prev-chapter")).toBeVisible();
    await expect(page.locator("#btn-next-chapter")).toBeVisible();
  });

  test("prev-chapter button is disabled on page 1 (no previous chapter)", async ({ page }) => {
    await openBook(page);
    // Outline from the fixture PDF may not have chapters → buttons stay disabled.
    // At minimum the buttons exist and prev is disabled at p1.
    await expect(page.locator("#btn-prev-chapter")).toBeDisabled();
  });
});
