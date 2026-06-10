import { defineConfig } from "vitest/config";
import { resolve } from "path";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/unit/**/*.test.ts"],
    globals: false,
    setupFiles: ["tests/unit/setup.ts"],
  },
  resolve: {
    alias: {
      // pdfjs-dist main entry uses DOMMatrix which doesn't exist in Node;
      // redirect the whole package to its legacy/node-compatible build.
      "pdfjs-dist": resolve(
        __dirname,
        "node_modules/pdfjs-dist/legacy/build/pdf.mjs"
      ),
    },
  },
});
