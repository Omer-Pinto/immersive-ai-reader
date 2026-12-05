import { defineConfig } from "vite";
import { resolve } from "path";

// Port + backend proxy target are env-overridable so multiple instances
// (e.g. parallel worktrees) can run side by side. Defaults preserve the
// canonical dev setup: frontend :6060 → backend :8200 (see start.sh).
const DEV_PORT = Number(process.env.VITE_PORT ?? 6060);
const API_TARGET = process.env.VITE_API_TARGET ?? "http://127.0.0.1:8200";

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
    port: DEV_PORT,
    strictPort: true,
    // Default: this Mac only. VITE_HOST=<address> also serves another device
    // (e.g. this Mac's Tailscale address).
    host: process.env.VITE_HOST || undefined,
    // Proxy library + narration API to the FastAPI backend (see start.sh).
    // `/api/books/1/file` → `http://127.0.0.1:8200/books/1/file`.
    proxy: {
      "/api": {
        target: API_TARGET,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
});
