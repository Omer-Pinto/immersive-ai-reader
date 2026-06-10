import { defineConfig } from "vite";
import { resolve } from "path";

export default defineConfig({
  root: "src",
  // root is "src", so Vite would otherwise look for .env inside src/.
  // envDir overrides that to the repo root where .env actually lives.
  envDir: __dirname,
  publicDir: resolve(__dirname, "public"),
  build: {
    outDir: resolve(__dirname, "dist"),
    emptyOutDir: true,
  },
  optimizeDeps: {
    include: ["pdfjs-dist"],
  },
  server: {
    port: 6060,
    strictPort: true,
    // Proxy library + narration API to the FastAPI backend (see start.sh).
    // `/api/books/1/file` → `http://127.0.0.1:8200/books/1/file`.
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8200",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
});
