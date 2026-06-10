import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import { createReader, type Reader } from "../../src/core/reader.js";

const fixturePath = resolve(__dirname, "../fixtures/three-pages.pdf");
const fixtureBytes = readFileSync(fixturePath);

// Slice 1 — tracer bullet: openDocument resolves with numPages
describe("Reader core — openDocument", () => {
  it("resolves with the correct numPages for the 3-page fixture", async () => {
    const reader = createReader();
    const result = await reader.openDocument(new Uint8Array(fixtureBytes));
    expect(result.numPages).toBe(3);
  });
});

// Slice 2 — Position starts at page 1 after opening
describe("Reader core — initial Position", () => {
  it("position is page 1 after openDocument", async () => {
    const reader = createReader();
    await reader.openDocument(new Uint8Array(fixtureBytes));
    expect(reader.position.page).toBe(1);
  });
});

// Slice 3 — nextPage / prevPage change Position and clamp at boundaries
describe("Reader core — navigation", () => {
  let reader: Reader;

  beforeEach(async () => {
    reader = createReader();
    await reader.openDocument(new Uint8Array(fixtureBytes)); // 3 pages
  });

  it("nextPage advances from page 1 to page 2", () => {
    reader.nextPage();
    expect(reader.position.page).toBe(2);
  });

  it("nextPage advances from page 2 to page 3", () => {
    reader.nextPage();
    reader.nextPage();
    expect(reader.position.page).toBe(3);
  });

  it("nextPage clamps at numPages (page 3)", () => {
    reader.nextPage();
    reader.nextPage();
    reader.nextPage(); // would be 4 — must clamp to 3
    expect(reader.position.page).toBe(3);
  });

  it("prevPage clamps at page 1 when already on page 1", () => {
    reader.prevPage();
    expect(reader.position.page).toBe(1);
  });

  it("prevPage moves back from page 3 to page 2", () => {
    reader.nextPage();
    reader.nextPage(); // now on 3
    reader.prevPage();
    expect(reader.position.page).toBe(2);
  });
});

// Slice 4 — goToPage jumps and clamps out-of-range input
describe("Reader core — goToPage", () => {
  let reader: Reader;

  beforeEach(async () => {
    reader = createReader();
    await reader.openDocument(new Uint8Array(fixtureBytes)); // 3 pages
  });

  it("goToPage(2) sets position to page 2", () => {
    reader.goToPage(2);
    expect(reader.position.page).toBe(2);
  });

  it("goToPage(3) sets position to page 3", () => {
    reader.goToPage(3);
    expect(reader.position.page).toBe(3);
  });

  it("goToPage(0) clamps to page 1", () => {
    reader.goToPage(0);
    expect(reader.position.page).toBe(1);
  });

  it("goToPage(-5) clamps to page 1", () => {
    reader.goToPage(-5);
    expect(reader.position.page).toBe(1);
  });

  it("goToPage(99) clamps to numPages (3)", () => {
    reader.goToPage(99);
    expect(reader.position.page).toBe(3);
  });

  it("goToPage(4) clamps to numPages (3) when numPages is 3", () => {
    reader.goToPage(4);
    expect(reader.position.page).toBe(3);
  });
});
