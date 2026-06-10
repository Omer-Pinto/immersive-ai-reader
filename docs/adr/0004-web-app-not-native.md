# Web app, not native macOS

v1 is a web app (PDF.js for rendering + text-position extraction, Web Audio for narration playback). We rejected native macOS/PDFKit despite its superior PDF rendering, because Swift/Xcode is the worst iteration loop for an AI-directed, agent-driven development workflow. Web optimizes for build speed and "just open it" daily use, which matters more for a personal tool at this stage. Native/PDFKit stays a later option if web PDF handling proves too painful.
