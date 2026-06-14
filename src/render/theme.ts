/**
 * theme.ts — Selectable color schemes (Issue #13, refined in #22, #29, #37).
 *
 * Owns:
 *   - The canonical scheme table (CSS variable values per theme).
 *   - Persistence in localStorage under "reader-theme".
 *   - The unified Appearance button + popup (theme list + PDF page-bg swatches).
 *   - applyTheme(): sets data-theme on <html> and updates the CSS variables.
 *   - applyPdfBg(): sets --pdf-bg-filter on <html> and persists choice.
 *
 * Usage:
 *   import { initTheme } from "./render/theme.js";
 *   initTheme(headerElement);   // call once from main.ts
 *
 * Each scheme overrides these CSS custom properties (defined on :root in
 * index.html with the Midnight Blue defaults):
 *
 *   --bg             page / canvas background
 *   --surface        panel / header surface
 *   --surface2       deeper surface (nav bar, inputs)
 *   --border         border colour
 *   --text           primary text
 *   --text-muted     secondary / muted text
 *   --accent         accent (link, highlight, active tint)
 *   --accent2        accent2 (green "add book" / narration Play button bg)
 *   --accent2-hover  hover of accent2
 *   --accent2-text   text color ON accent2 backgrounds (ensures Play btn contrast)
 *   --selection-bg   text-layer ::selection background (rgba)
 *   --pdf-filter     NOT used for PDF page bg (see Issue #28 user control).
 *                    Kept as "none" for all themes — the PDF background is now
 *                    controlled independently via the Page Bg picker.
 */

// ------------------------------------------------------------------
// Scheme table
// ------------------------------------------------------------------

export interface ThemeScheme {
  label: string;
  vars: Record<string, string>;
}

/** The "Midnight Blue" defaults match the original hardcoded colours exactly.
 *  This theme is the DEFAULT and must never be altered or removed. */
const MIDNIGHT_BLUE: ThemeScheme = {
  label: "Midnight Blue",
  vars: {
    "--bg": "#1a1a2e",
    "--surface": "#16213e",
    "--surface2": "#0f3460",
    "--border": "#0f3460",
    "--text": "#e0e0e0",
    "--text-muted": "#a8d8ea",
    "--accent": "#a8d8ea",
    "--accent2": "#1e7a4d",
    "--accent2-hover": "#259660",
    "--accent2-text": "#ffffff",
    "--selection-bg": "rgba(80,140,240,0.45)",
    "--pdf-filter": "none",
  },
};

export const THEMES: Record<string, ThemeScheme> = {
  // ── Default ──────────────────────────────────────────────────────
  "midnight-blue": MIDNIGHT_BLUE,

  // ── Light / Paper ────────────────────────────────────────────────
  "light": {
    label: "Light",
    vars: {
      "--bg": "#ffffff",
      "--surface": "#f4f4f5",
      "--surface2": "#e4e4e7",
      "--border": "#d4d4d8",
      "--text": "#18181b",
      "--text-muted": "#52525b",
      "--accent": "#2563eb",
      // Darkened slightly from #16a34a so white text meets 4.5:1
      "--accent2": "#15803d",
      "--accent2-hover": "#166534",
      "--accent2-text": "#ffffff",
      "--selection-bg": "rgba(37,99,235,0.25)",
      "--pdf-filter": "none",
    },
  },

  "sepia": {
    label: "Sepia",
    vars: {
      "--bg": "#f4ede0",
      "--surface": "#ede0cc",
      "--surface2": "#d8c9aa",
      "--border": "#c4af8a",
      "--text": "#3b2f1e",
      "--text-muted": "#7a6040",
      "--accent": "#a0522d",
      "--accent2": "#4a7c40",
      "--accent2-hover": "#3a6232",
      "--accent2-text": "#ffffff",
      "--selection-bg": "rgba(160,82,45,0.25)",
      "--pdf-filter": "none",
    },
  },

  // ── Solarized (canonical Ethan Schoonover palette) ───────────────
  "solarized-light": {
    label: "Solarized Light",
    vars: {
      // Base tones: base3=#fdf6e3 base2=#eee8d5 base1=#93a1a1 base0=#839496
      // base00=#657b83 base01=#586e75 base02=#073642 base03=#002b36
      "--bg": "#fdf6e3",
      "--surface": "#eee8d5",
      "--surface2": "#ddd6c0",
      "--border": "#ccc5aa",
      // Use base02 (#073642) as primary text so it contrasts on surface2 (#ddd6c0) → 8.95:1
      "--text": "#073642",
      "--text-muted": "#586e75",
      // Accent: blue (Solarized blue) and cyan (teal)
      "--accent": "#268bd2",
      // Solarized cyan with base03 (#002b36) text → 4.75:1 PASS
      "--accent2": "#2aa198",
      "--accent2-hover": "#1d8a82",
      "--accent2-text": "#002b36",
      "--selection-bg": "rgba(38,139,210,0.25)",
      "--pdf-filter": "none",
    },
  },

  "solarized-dark": {
    label: "Solarized Dark",
    vars: {
      // Dark bases: base03=#002b36 base02=#073642 base01=#586e75 base00=#657b83
      "--bg": "#002b36",
      "--surface": "#073642",
      "--surface2": "#0d4455",
      "--border": "#174d60",
      // Use base2 (#eee8d5) as primary text so it contrasts on surface2 → 8.68:1
      "--text": "#eee8d5",
      "--text-muted": "#839496",
      "--accent": "#268bd2",
      "--accent2": "#2aa198",
      "--accent2-hover": "#1d8a82",
      "--accent2-text": "#002b36",
      "--selection-bg": "rgba(38,139,210,0.35)",
      "--pdf-filter": "none",
    },
  },

  // ── Dracula (canonical dracula.style palette) ─────────────────────
  "dracula": {
    label: "Dracula",
    vars: {
      // Background #282a36, Current Line #44475a, Foreground #f8f8f2
      // Comment #6272a4, Cyan #8be9fd, Green #50fa7b, Orange #ffb86c
      // Pink #ff79c6, Purple #bd93f9, Red #ff5555, Yellow #f1fa8c
      "--bg": "#282a36",
      "--surface": "#21222c",
      "--surface2": "#44475a",
      "--border": "#44475a",
      "--text": "#f8f8f2",
      "--text-muted": "#6272a4",
      "--accent": "#bd93f9",
      "--accent2": "#50fa7b",
      "--accent2-hover": "#38e863",
      "--accent2-text": "#282a36",
      "--selection-bg": "rgba(189,147,249,0.3)",
      "--pdf-filter": "none",
    },
  },

  // ── Nord (canonical Arctic Ice Studio palette) ────────────────────
  "nord": {
    label: "Nord",
    vars: {
      // Polar Night: #2e3440 #3b4252 #434c5e #4c566a
      // Snow Storm: #d8dee9 #e5e9f0 #eceff4
      // Frost: #8fbcbb #88c0d0 #81a1c1 #5e81ac
      // Aurora: #bf616a #d08770 #ebcb8b #a3be8c #b48ead
      "--bg": "#2e3440",
      "--surface": "#3b4252",
      "--surface2": "#434c5e",
      "--border": "#4c566a",
      "--text": "#eceff4",
      "--text-muted": "#d8dee9",
      "--accent": "#88c0d0",
      "--accent2": "#a3be8c",
      "--accent2-hover": "#8aaa75",
      "--accent2-text": "#2e3440",
      "--selection-bg": "rgba(136,192,208,0.3)",
      "--pdf-filter": "none",
    },
  },

  // ── Gruvbox Dark (canonical moerhfel/gruvbox palette) ─────────────
  "gruvbox-dark": {
    label: "Gruvbox Dark",
    vars: {
      // bg0_h=#1d2021 bg0=#282828 bg1=#3c3836 bg2=#504945 bg3=#665c54 bg4=#7c6f64
      // fg0=#fbf1c7 fg1=#ebdbb2 fg4=#a89984
      // bright_green=#b8bb26 neutral_green=#98971a
      "--bg": "#282828",
      "--surface": "#3c3836",
      "--surface2": "#504945",
      "--border": "#665c54",
      "--text": "#ebdbb2",
      "--text-muted": "#a89984",
      "--accent": "#fabd2f",
      "--accent2": "#b8bb26",
      "--accent2-hover": "#98971a",
      "--accent2-text": "#1d2021",
      "--selection-bg": "rgba(250,189,47,0.25)",
      "--pdf-filter": "none",
    },
  },

  // ── Tokyo Night (canonical folke/tokyonight palette) ──────────────
  "tokyo-night": {
    label: "Tokyo Night",
    vars: {
      // bg=#1a1b26 bg_dark=#16161e bg_highlight=#292e42
      // fg=#c0caf5 fg_dark=#a9b1d6 comment=#565f89
      // blue=#7aa2f7 green=#9ece6a cyan=#7dcfff purple=#9d7cd8
      "--bg": "#1a1b26",
      "--surface": "#16161e",
      "--surface2": "#292e42",
      "--border": "#3b4261",
      "--text": "#c0caf5",
      "--text-muted": "#565f89",
      "--accent": "#7aa2f7",
      "--accent2": "#9ece6a",
      "--accent2-hover": "#84b84f",
      "--accent2-text": "#1a1b26",
      "--selection-bg": "rgba(122,162,247,0.25)",
      "--pdf-filter": "none",
    },
  },

  // ── Catppuccin Mocha (canonical catppuccin palette) ───────────────
  "catppuccin-mocha": {
    label: "Catppuccin Mocha",
    vars: {
      // Base=#1e1e2e Mantle=#181825 Crust=#11111b Surface0=#313244
      // Surface1=#45475a Text=#cdd6f4 Subtext1=#bac2de Overlay0=#6c7086
      // Green=#a6e3a1 Blue=#89b4fa Mauve=#cba6f7 Teal=#94e2d5
      "--bg": "#1e1e2e",
      "--surface": "#181825",
      "--surface2": "#313244",
      "--border": "#45475a",
      "--text": "#cdd6f4",
      "--text-muted": "#bac2de",
      "--accent": "#89b4fa",
      "--accent2": "#a6e3a1",
      "--accent2-hover": "#8dcf89",
      "--accent2-text": "#1e1e2e",
      "--selection-bg": "rgba(137,180,250,0.25)",
      "--pdf-filter": "none",
    },
  },

  // ── High Contrast (accessibility) ────────────────────────────────
  "high-contrast": {
    label: "High Contrast",
    vars: {
      "--bg": "#000000",
      "--surface": "#0a0a0a",
      "--surface2": "#1a1a1a",
      "--border": "#ffffff",
      "--text": "#ffffff",
      "--text-muted": "#cccccc",
      "--accent": "#ffff00",
      "--accent2": "#00cc66",
      "--accent2-hover": "#00aa55",
      "--accent2-text": "#000000",
      "--selection-bg": "rgba(255,255,0,0.4)",
      "--pdf-filter": "none",
    },
  },
};

// ------------------------------------------------------------------
// Apply / persist — Theme
// ------------------------------------------------------------------

const STORAGE_KEY = "reader-theme";
const DEFAULT_THEME = "midnight-blue";

export function applyTheme(themeId: string): void {
  const scheme = THEMES[themeId] ?? THEMES[DEFAULT_THEME]!;
  const root = document.documentElement;
  root.dataset["theme"] = themeId;
  for (const [prop, value] of Object.entries(scheme.vars)) {
    root.style.setProperty(prop, value);
  }
  try {
    localStorage.setItem(STORAGE_KEY, themeId);
  } catch {
    /* storage unavailable — ignore */
  }
}

export function loadPersistedTheme(): string {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && saved in THEMES) return saved;
  } catch {
    /* ignore */
  }
  return DEFAULT_THEME;
}

// ------------------------------------------------------------------
// Apply / persist — PDF page background (moved from main.ts, Issue #37)
// ------------------------------------------------------------------

export const PDF_BG_STORAGE_KEY = "reader-pdf-bg";

export const PDF_BG_OPTIONS: { id: string; label: string; filter: string; swatch: string }[] = [
  { id: "white", label: "White",  filter: "none",                              swatch: "#f5f5f5" },
  { id: "dark",  label: "Dark",   filter: "invert(1) hue-rotate(180deg)",      swatch: "#1a1a1a" },
  { id: "sepia", label: "Sepia",  filter: "sepia(0.5) brightness(0.95)",       swatch: "#c8a97a" },
];

export function applyPdfBg(bgId: string): void {
  const opt = PDF_BG_OPTIONS.find((o) => o.id === bgId) ?? PDF_BG_OPTIONS[0]!;
  document.documentElement.style.setProperty("--pdf-bg-filter", opt.filter);
  try { localStorage.setItem(PDF_BG_STORAGE_KEY, bgId); } catch { /* ignore */ }
  // Update all swatch buttons in any open appearance menu
  for (const btn of document.querySelectorAll<HTMLButtonElement>(".appearance-bg-swatch")) {
    const isActive = btn.dataset["bgId"] === bgId;
    btn.classList.toggle("appearance-bg-swatch--active", isActive);
    btn.setAttribute("aria-pressed", String(isActive));
  }
}

function loadPersistedPdfBg(): string {
  try {
    const saved = localStorage.getItem(PDF_BG_STORAGE_KEY);
    if (saved && PDF_BG_OPTIONS.some((o) => o.id === saved)) return saved;
  } catch { /* ignore */ }
  return "white";
}

// ------------------------------------------------------------------
// Appearance picker UI  (unified: theme list + pdf-bg swatches)
// ------------------------------------------------------------------

/**
 * Inject ONE "Appearance" button (sun icon) into `headerEl`.
 * The popup contains:
 *   1. PDF page-background row — three color swatches (White / Dark / Sepia).
 *   2. Theme list — all THEMES entries, active one checkmarked.
 * Also applies persisted theme + persisted pdf-bg on first call.
 */
export interface AppearanceOptions {
  /** Include the PDF page-background swatches (only meaningful in the reader). */
  includePageBg?: boolean;
  /** Suffix to keep element ids unique when more than one menu exists. */
  idSuffix?: string;
}

export function initTheme(headerEl: HTMLElement, opts: AppearanceOptions = {}): void {
  const includePageBg = opts.includePageBg ?? true;
  const suffix = opts.idSuffix ?? "";
  const btnId = `btn-appearance${suffix}`;

  if (headerEl.querySelector(`#${btnId}`)) return; // idempotent

  injectAppearanceStyles();

  // Apply persisted choices immediately (before any paint).
  applyTheme(loadPersistedTheme());
  applyPdfBg(loadPersistedPdfBg());

  // Build markup.
  const wrapper = document.createElement("div");
  wrapper.className = "appearance-wrap";

  const bgSwatchesHtml = PDF_BG_OPTIONS.map((o) =>
    `<button
      class="appearance-bg-swatch"
      data-bg-id="${o.id}"
      aria-pressed="false"
      aria-label="Page background: ${o.label}"
      title="Page background: ${o.label}"
      style="background:${o.swatch};"
    ></button>`
  ).join("");

  const themeItemsHtml = Object.entries(THEMES).map(([id, scheme]) => {
    // Representative swatch color: use --bg var value from the scheme
    const bgColor = scheme.vars["--bg"] ?? "#888";
    const accentColor = scheme.vars["--accent"] ?? "#fff";
    return `<button
      class="appearance-theme-item"
      role="option"
      data-theme-id="${id}"
      aria-selected="false"
      title="${scheme.label}"
    >
      <span class="appearance-theme-chip" style="background:${bgColor};border-color:${accentColor};"></span>
      <span class="appearance-theme-label">${scheme.label}</span>
      <span class="appearance-theme-check" aria-hidden="true">&#10003;</span>
    </button>`;
  }).join("");

  // Page-background section is reader-only — in the Library there is no PDF
  // canvas, so only Themes are relevant (per UX feedback).
  const pageBgSection = includePageBg
    ? `<div class="appearance-section-label">Page background</div>
      <div class="appearance-bg-row" role="group" aria-label="PDF page background">
        ${bgSwatchesHtml}
      </div>
      <div class="appearance-divider"></div>`
    : "";

  wrapper.innerHTML = `
    <button
      id="${btnId}"
      class="appearance-btn"
      aria-haspopup="true"
      aria-expanded="false"
      aria-label="Appearance"
      data-tip="Appearance"
    >&#9728;</button>
    <div class="appearance-menu" role="dialog" aria-label="Appearance settings" hidden>
      ${pageBgSection}
      <div class="appearance-section-label">Theme</div>
      <div class="appearance-theme-list" role="listbox" aria-label="Color schemes">
        ${themeItemsHtml}
      </div>
    </div>
  `;

  headerEl.appendChild(wrapper);

  const btn = wrapper.querySelector<HTMLButtonElement>(".appearance-btn")!;
  const menu = wrapper.querySelector<HTMLElement>(".appearance-menu")!;

  function openMenu(): void {
    menu.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    refreshMenuState();
  }

  function closeMenu(): void {
    menu.hidden = true;
    btn.setAttribute("aria-expanded", "false");
  }

  function refreshMenuState(): void {
    // Sync theme active state
    const currentTheme = document.documentElement.dataset["theme"] ?? DEFAULT_THEME;
    for (const item of menu.querySelectorAll<HTMLButtonElement>(".appearance-theme-item")) {
      const active = item.dataset["themeId"] === currentTheme;
      item.setAttribute("aria-selected", String(active));
      item.classList.toggle("appearance-theme-item--active", active);
    }
    // Sync pdf-bg swatch active state
    let currentBg = "white";
    try { currentBg = localStorage.getItem(PDF_BG_STORAGE_KEY) ?? "white"; } catch { /* ignore */ }
    for (const swatch of menu.querySelectorAll<HTMLButtonElement>(".appearance-bg-swatch")) {
      const active = swatch.dataset["bgId"] === currentBg;
      swatch.classList.toggle("appearance-bg-swatch--active", active);
      swatch.setAttribute("aria-pressed", String(active));
    }
  }

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (menu.hidden) {
      openMenu();
    } else {
      closeMenu();
    }
  });

  // Theme selection
  menu.addEventListener("click", (e) => {
    const themeTarget = (e.target as HTMLElement).closest<HTMLButtonElement>(".appearance-theme-item");
    if (themeTarget?.dataset["themeId"]) {
      applyTheme(themeTarget.dataset["themeId"]);
      refreshMenuState();
      // Keep menu open so user can also tweak page-bg
    }

    // Page-bg swatch selection
    const bgTarget = (e.target as HTMLElement).closest<HTMLButtonElement>(".appearance-bg-swatch");
    if (bgTarget?.dataset["bgId"]) {
      applyPdfBg(bgTarget.dataset["bgId"]);
      refreshMenuState();
    }
  });

  // Close on outside click
  document.addEventListener("click", (e) => {
    if (!menu.hidden && !wrapper.contains(e.target as Node)) closeMenu();
  });

  // Close on Escape
  document.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Escape" && !menu.hidden) {
      closeMenu();
      btn.focus();
    }
  });
}

// ------------------------------------------------------------------
// Styles for the unified Appearance picker
// ------------------------------------------------------------------

function injectAppearanceStyles(): void {
  if (document.getElementById("appearance-picker-styles")) return;

  const style = document.createElement("style");
  style.id = "appearance-picker-styles";
  style.textContent = `
    /* ── Wrapper ─────────────────────────────────────────────────── */
    .appearance-wrap {
      position: relative;
      flex-shrink: 0;
    }

    /* ── Toggle button ───────────────────────────────────────────── */
    .appearance-btn {
      padding: 0 0.55rem;
      height: 2rem;
      min-width: 2rem;
      background: var(--surface2);
      color: var(--text);
      border: none;
      border-radius: 4px;
      cursor: pointer;
      font-size: 1.05rem;
      line-height: 1;
      transition: background 0.15s;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .appearance-btn:hover {
      background: var(--border);
    }

    /* ── Popup panel ─────────────────────────────────────────────── */
    .appearance-menu {
      position: absolute;
      top: calc(100% + 6px);
      right: 0;
      z-index: 9999;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      box-shadow: 0 10px 28px rgba(0,0,0,0.5);
      padding: 0.75rem 0.85rem 0.85rem;
      min-width: 220px;
      max-height: 80vh;
      overflow-y: auto;
    }

    /* ── Section label ───────────────────────────────────────────── */
    .appearance-section-label {
      font-size: 0.7rem;
      font-weight: 700;
      letter-spacing: 0.07em;
      text-transform: uppercase;
      color: var(--text-muted);
      margin-bottom: 0.5rem;
    }

    /* ── Divider ─────────────────────────────────────────────────── */
    .appearance-divider {
      height: 1px;
      background: var(--border);
      margin: 0.65rem 0;
    }

    /* ── PDF page-bg swatches ────────────────────────────────────── */
    .appearance-bg-row {
      display: flex;
      gap: 0.5rem;
      align-items: center;
    }
    .appearance-bg-swatch {
      width: 2rem;
      height: 2rem;
      border-radius: 5px;
      border: 2px solid transparent;
      cursor: pointer;
      padding: 0;
      transition: border-color 0.15s, transform 0.1s;
      outline: none;
      box-shadow: 0 1px 4px rgba(0,0,0,0.35);
    }
    .appearance-bg-swatch:hover {
      transform: scale(1.1);
      border-color: var(--text-muted);
    }
    .appearance-bg-swatch--active {
      border-color: var(--accent) !important;
      box-shadow: 0 0 0 2px var(--accent);
    }
    .appearance-bg-swatch:focus-visible {
      border-color: var(--accent);
      box-shadow: 0 0 0 3px var(--accent);
    }

    /* ── Theme list ──────────────────────────────────────────────── */
    .appearance-theme-list {
      display: flex;
      flex-direction: column;
      gap: 0.15rem;
    }
    .appearance-theme-item {
      display: flex;
      align-items: center;
      gap: 0.55rem;
      width: 100%;
      padding: 0.35rem 0.4rem;
      background: none;
      border: none;
      border-radius: 5px;
      color: var(--text);
      font-size: 0.85rem;
      text-align: left;
      cursor: pointer;
      font-family: inherit;
      transition: background 0.1s;
    }
    .appearance-theme-item:hover {
      background: var(--surface2);
    }
    .appearance-theme-chip {
      width: 1.1rem;
      height: 1.1rem;
      border-radius: 3px;
      border: 1.5px solid;
      flex-shrink: 0;
    }
    .appearance-theme-label {
      flex: 1;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .appearance-theme-check {
      font-size: 0.8rem;
      color: var(--accent);
      opacity: 0;
      flex-shrink: 0;
      transition: opacity 0.1s;
    }
    .appearance-theme-item--active .appearance-theme-label {
      color: var(--accent);
      font-weight: 600;
    }
    .appearance-theme-item--active .appearance-theme-check {
      opacity: 1;
    }
    .appearance-theme-item:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 1px;
    }
  `;
  document.head.appendChild(style);
}
