/**
 * Unit tests for the multi-page page-range label logic (Issue #7).
 *
 * The PageSelection interface gained an `endPage` field. These tests verify
 * that the label-building logic (mirrored from summary-panel.ts) correctly
 * produces "p.N" for single-page and "pp.N–M" for multi-page selections.
 */
import { describe, it, expect } from "vitest";
import type { PageSelection } from "../../src/render/renderer.js";

/** Mirror of the label helper in summary-panel.ts — kept in sync by hand. */
function pageLabel(sel: Pick<PageSelection, "page" | "endPage">): string {
  return sel.endPage > sel.page
    ? `pp.${sel.page}–${sel.endPage}`
    : `p.${sel.page}`;
}

describe("PageSelection — page range label (Issue #7)", () => {
  it("returns 'p.N' for a single-page selection", () => {
    const sel: PageSelection = { page: 5, endPage: 5, text: "hello" };
    expect(pageLabel(sel)).toBe("p.5");
  });

  it("returns 'pp.N–M' for a two-page selection", () => {
    const sel: PageSelection = { page: 28, endPage: 29, text: "hello world" };
    expect(pageLabel(sel)).toBe("pp.28–29");
  });

  it("returns 'pp.N–M' for a selection spanning three pages", () => {
    const sel: PageSelection = { page: 3, endPage: 5, text: "a long excerpt" };
    expect(pageLabel(sel)).toBe("pp.3–5");
  });

  it("returns 'p.N' when page equals endPage (guard against equal case)", () => {
    const sel: PageSelection = { page: 1, endPage: 1, text: "x" };
    expect(pageLabel(sel)).toBe("p.1");
  });
});
