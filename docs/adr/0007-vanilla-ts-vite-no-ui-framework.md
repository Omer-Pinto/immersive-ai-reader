# Vanilla TypeScript + Vite, no UI framework

The app is built with vanilla TypeScript on Vite (PDF.js for rendering), with no UI framework (no React/Vue/Svelte). Tests: Vitest for the headless Reader core, Playwright for the render/browser layer. We chose lean over framework to minimise dependencies for a personal tool. The trade-off accepted: as AI-action panels grow, UI state is hand-rolled rather than framework-managed; if that becomes painful, introducing a framework later is a deliberate, non-trivial migration (which is why this is recorded).
