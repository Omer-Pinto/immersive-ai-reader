/**
 * Unit tests for ReaderLinkService (Issue #17 — clickable PDF links).
 *
 * Tests cover:
 *   - Internal named destinations (string) → page number via goToPage
 *   - Internal inline array destinations → page number via goToPage
 *   - Direct 0-based page index in dest array
 *   - Unresolvable named destination → goToPage NOT called
 *   - External URL link attributes (href, target=_blank, rel)
 *
 * The tests mock PDFDocumentProxy — no real PDF, no network.
 */
import { describe, it, expect, vi } from "vitest";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { ReaderLinkService } from "../../src/render/renderer.js";

// ------------------------------------------------------------------
// Minimal PDFDocumentProxy mock helpers
// ------------------------------------------------------------------

function mockDoc(overrides: {
  /** named dest id → dest array (or null if unresolvable) */
  namedDests?: Record<string, Array<unknown> | null>;
  /** 0-based page index returned by getPageIndex for a given ref.num key */
  pageIndices?: Record<string, number>;
}): PDFDocumentProxy {
  const { namedDests = {}, pageIndices = {} } = overrides;

  return {
    getDestination: vi.fn().mockImplementation(async (id: string) => {
      return id in namedDests ? namedDests[id] : null;
    }),

    getPageIndex: vi.fn().mockImplementation(async (ref: unknown) => {
      const key = String((ref as { num: number }).num);
      if (key in pageIndices) return pageIndices[key];
      throw new Error(`No page index for ref ${key}`);
    }),
  } as unknown as PDFDocumentProxy;
}

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

/** Build a ReaderLinkService wired with a mock pdf and a spy goToPage. */
function makeService(doc: PDFDocumentProxy): {
  service: ReaderLinkService;
  spy: ReturnType<typeof vi.fn>;
} {
  const service = new ReaderLinkService();
  service.pdfDocument = doc;
  const spy = vi.fn();
  service.setGoToPage(spy);
  return { service, spy };
}

// ------------------------------------------------------------------
// Tests: named destination (string)
// ------------------------------------------------------------------

describe("ReaderLinkService.goToDestination — named destination (string)", () => {
  it("resolves a named dest to the correct 1-based page and calls goToPage", async () => {
    const doc = mockDoc({
      namedDests: {
        ch1: [{ num: 10, gen: 0 }, { name: "XYZ" }, 0, 841, null],
      },
      pageIndices: { "10": 4 }, // 0-based 4 → page 5
    });
    const { service, spy } = makeService(doc);

    await service.goToDestination("ch1");

    expect(spy).toHaveBeenCalledOnce();
    expect(spy).toHaveBeenCalledWith(5);
  });

  it("does NOT call goToPage when the named dest resolves to null", async () => {
    const doc = mockDoc({ namedDests: {} }); // "missing" is absent
    const { service, spy } = makeService(doc);

    await service.goToDestination("missing");

    expect(spy).not.toHaveBeenCalled();
  });

  it("does NOT call goToPage when the named dest array is empty", async () => {
    const doc = mockDoc({ namedDests: { empty: [] } });
    const { service, spy } = makeService(doc);

    await service.goToDestination("empty");

    expect(spy).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------
// Tests: inline array destination
// ------------------------------------------------------------------

describe("ReaderLinkService.goToDestination — inline array destination", () => {
  it("resolves an inline dest array with a RefProxy to the correct page", async () => {
    const doc = mockDoc({
      pageIndices: { "5": 0 }, // ref.num=5 → 0-based 0 → page 1
    });
    const { service, spy } = makeService(doc);

    await service.goToDestination([{ num: 5, gen: 0 }, { name: "XYZ" }]);

    expect(spy).toHaveBeenCalledWith(1);
  });

  it("resolves a direct numeric page index in dest array (0-based → 1-based)", async () => {
    // Some PDFs put a 0-based page number as the first element directly.
    const doc = mockDoc({});
    const { service, spy } = makeService(doc);

    // dest[0] = 2 means 0-based page index 2 → page 3
    await service.goToDestination([2, { name: "XYZ" }, 0, 0, null]);

    expect(spy).toHaveBeenCalledWith(3);
  });

  it("does NOT call goToPage when getPageIndex throws (unresolvable ref)", async () => {
    const doc = mockDoc({ pageIndices: {} }); // ref 99 not in map
    const { service, spy } = makeService(doc);

    await service.goToDestination([{ num: 99, gen: 0 }]);

    expect(spy).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------
// Tests: no pdfDocument set
// ------------------------------------------------------------------

describe("ReaderLinkService.goToDestination — no document", () => {
  it("does nothing when pdfDocument is null", async () => {
    const service = new ReaderLinkService();
    const spy = vi.fn();
    service.setGoToPage(spy);
    // pdfDocument intentionally not set

    await service.goToDestination("someDest");

    expect(spy).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------
// Tests: addLinkAttributes (external URLs) — no DOM needed
// ------------------------------------------------------------------

describe("ReaderLinkService.addLinkAttributes — external links", () => {
  it("sets href, target=_blank and rel on a plain object (no DOM)", () => {
    const service = new ReaderLinkService();
    // Use a plain object that matches HTMLAnchorElement's writable fields.
    const link = { href: "", target: "", rel: "" } as HTMLAnchorElement;

    service.addLinkAttributes(link, "https://example.com");

    expect(link.href).toBe("https://example.com");
    expect(link.target).toBe("_blank");
    expect(link.rel).toContain("noopener");
    expect(link.rel).toContain("noreferrer");
  });

  it("sets target=_blank when newWindow is true", () => {
    const service = new ReaderLinkService();
    const link = { href: "", target: "", rel: "" } as HTMLAnchorElement;

    service.addLinkAttributes(link, "https://example.com/page", true);

    expect(link.target).toBe("_blank");
  });

  it("does NOT set target=_blank when newWindow is explicitly false", () => {
    const service = new ReaderLinkService();
    const link = { href: "", target: "", rel: "" } as HTMLAnchorElement;

    service.addLinkAttributes(link, "https://example.com/page", false);

    // target should remain its default empty string, not "_blank"
    expect(link.target).not.toBe("_blank");
  });
});
