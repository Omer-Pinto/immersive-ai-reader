/**
 * Unit tests for the relative seek clamp math (Issue #4).
 *
 * The relativeSeek logic in narration-panel.ts computes:
 *   newTarget = clamp(currentPageTime + delta, 0, totalLoaded)
 *
 * We extract and test that pure math function here without mounting the DOM.
 */
import { describe, it, expect } from "vitest";

/** Pure clamp helper — mirrors the logic in relativeSeek(). */
function clampSeek(currentPageTime: number, delta: number, totalLoaded: number): number {
  return Math.max(0, Math.min(totalLoaded, currentPageTime + delta));
}

describe("relativeSeek clamp math", () => {
  it("positive delta within range", () => {
    expect(clampSeek(30, 10, 100)).toBe(40);
  });

  it("positive delta reaching exactly total", () => {
    expect(clampSeek(90, 10, 100)).toBe(100);
  });

  it("positive delta clamped at total loaded", () => {
    // At 40s, +10 → 50; but if total is only 46s, clamp to 46
    expect(clampSeek(40, 10, 46)).toBe(46);
  });

  it("negative delta within range", () => {
    expect(clampSeek(30, -10, 100)).toBe(20);
  });

  it("negative delta clamped at 0", () => {
    // At 10s, -20 → -10 → clamp to 0
    expect(clampSeek(10, -20, 100)).toBe(0);
  });

  it("negative delta from exactly at 0", () => {
    expect(clampSeek(0, -5, 100)).toBe(0);
  });

  it("+5 at 43s of 46s loaded → 46", () => {
    // Spec example from issue description: +5 from 43s, total=46 → 46
    expect(clampSeek(43, 5, 46)).toBe(46);
  });

  it("-20 from 10s → 0", () => {
    // Spec example from issue description
    expect(clampSeek(10, -20, 100)).toBe(0);
  });

  it("zero delta leaves position unchanged", () => {
    expect(clampSeek(55, 0, 100)).toBe(55);
  });

  it("large positive delta on short audio clamped to total", () => {
    expect(clampSeek(2, 20, 5)).toBe(5);
  });
});
