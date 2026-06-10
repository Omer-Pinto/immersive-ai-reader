/**
 * Vitest global setup: configure PDF.js to use the local worker file
 * so unit tests run offline in Node without spawning a web worker.
 */
import * as pdfjsLib from "pdfjs-dist";
import { resolve } from "path";
import { fileURLToPath } from "url";

const workerPath = resolve(
  fileURLToPath(import.meta.url),
  "../../../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"
);

pdfjsLib.GlobalWorkerOptions.workerSrc = workerPath;
