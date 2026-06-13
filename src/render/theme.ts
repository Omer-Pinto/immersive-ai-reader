/**
 * theme.ts — Selectable color schemes (Issue #13, refined in #22).
 *
 * Owns:
 *   - The canonical scheme table (CSS variable values per theme).
 *   - Persistence in localStorage under "reader-theme".
 *   - The theme-picker button + sub-menu (injected into the header).
 *   - applyTheme(): sets data-theme on <html> and updates the CSS variables.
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
 *   --accent2        secondary accent (green "add book" / narration primary)
 *   --accent2-hover  hover of accent2
 *   --selection-bg   text-layer ::selection background (rgba)
 *   --pdf-filter     CSS filter applied to PDF canvas (Issue #21)
 *                    "none" for light/paper themes; invert/hue-rotate for dark ones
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
    "--selection-bg": "rgba(80,140,240,0.45)",
    // Dark theme: invert the PDF canvas so white pages become dark, then
    // hue-rotate 180° to restore natural colours in images/charts.
    "--pdf-filter": "invert(1) hue-rotate(180deg)",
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
      "--accent2": "#16a34a",
      "--accent2-hover": "#15803d",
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
      "--selection-bg": "rgba(160,82,45,0.25)",
      // Warm paper: apply a soft warm tint to PDF pages so they blend with the UI.
      "--pdf-filter": "sepia(0.35) brightness(0.97)",
    },
  },

  "solarized-light": {
    label: "Solarized Light",
    vars: {
      "--bg": "#fdf6e3",
      "--surface": "#eee8d5",
      "--surface2": "#d3cbb8",
      "--border": "#c8c1a7",
      "--text": "#657b83",
      "--text-muted": "#839496",
      "--accent": "#268bd2",
      "--accent2": "#2aa198",
      "--accent2-hover": "#1d8a82",
      "--selection-bg": "rgba(38,139,210,0.25)",
      "--pdf-filter": "sepia(0.15) brightness(0.99)",
    },
  },

  // ── Dark ─────────────────────────────────────────────────────────
  "solarized-dark": {
    label: "Solarized Dark",
    vars: {
      "--bg": "#002b36",
      "--surface": "#073642",
      "--surface2": "#0d4a5a",
      "--border": "#105060",
      "--text": "#839496",
      "--text-muted": "#657b83",
      "--accent": "#268bd2",
      "--accent2": "#2aa198",
      "--accent2-hover": "#1d8a82",
      "--selection-bg": "rgba(38,139,210,0.35)",
      "--pdf-filter": "invert(1) hue-rotate(180deg) brightness(0.88)",
    },
  },

  "dracula": {
    label: "Dracula",
    vars: {
      "--bg": "#282a36",
      "--surface": "#21222c",
      "--surface2": "#343746",
      "--border": "#44475a",
      "--text": "#f8f8f2",
      "--text-muted": "#bd93f9",
      "--accent": "#bd93f9",
      "--accent2": "#50fa7b",
      "--accent2-hover": "#38d461",
      "--selection-bg": "rgba(189,147,249,0.3)",
      "--pdf-filter": "invert(1) hue-rotate(180deg) brightness(0.9)",
    },
  },

  "nord": {
    label: "Nord",
    vars: {
      "--bg": "#2e3440",
      "--surface": "#3b4252",
      "--surface2": "#434c5e",
      "--border": "#4c566a",
      "--text": "#eceff4",
      "--text-muted": "#88c0d0",
      "--accent": "#88c0d0",
      "--accent2": "#a3be8c",
      "--accent2-hover": "#8aaa75",
      "--selection-bg": "rgba(136,192,208,0.3)",
      "--pdf-filter": "invert(1) hue-rotate(180deg) brightness(0.88)",
    },
  },

  "gruvbox-dark": {
    label: "Gruvbox Dark",
    vars: {
      "--bg": "#282828",
      "--surface": "#3c3836",
      "--surface2": "#504945",
      "--border": "#665c54",
      "--text": "#ebdbb2",
      "--text-muted": "#a89984",
      "--accent": "#fabd2f",
      "--accent2": "#b8bb26",
      "--accent2-hover": "#98971a",
      "--selection-bg": "rgba(250,189,47,0.25)",
      "--pdf-filter": "invert(1) hue-rotate(180deg) brightness(0.87)",
    },
  },

  "tokyo-night": {
    label: "Tokyo Night",
    vars: {
      "--bg": "#1a1b26",
      "--surface": "#16161e",
      "--surface2": "#24283b",
      "--border": "#32344a",
      "--text": "#a9b1d6",
      "--text-muted": "#565f89",
      "--accent": "#7aa2f7",
      "--accent2": "#9ece6a",
      "--accent2-hover": "#84b84f",
      "--selection-bg": "rgba(122,162,247,0.25)",
      "--pdf-filter": "invert(1) hue-rotate(180deg) brightness(0.9)",
    },
  },

  "catppuccin-mocha": {
    label: "Catppuccin Mocha",
    vars: {
      "--bg": "#1e1e2e",
      "--surface": "#181825",
      "--surface2": "#313244",
      "--border": "#45475a",
      "--text": "#cdd6f4",
      "--text-muted": "#a6adc8",
      "--accent": "#89b4fa",
      "--accent2": "#a6e3a1",
      "--accent2-hover": "#8dcf89",
      "--selection-bg": "rgba(137,180,250,0.25)",
      "--pdf-filter": "invert(1) hue-rotate(180deg) brightness(0.9)",
    },
  },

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
      "--accent2": "#00ff88",
      "--accent2-hover": "#00cc6e",
      "--selection-bg": "rgba(255,255,0,0.4)",
      "--pdf-filter": "invert(1) hue-rotate(180deg)",
    },
  },
};

// ------------------------------------------------------------------
// Apply / persist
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
// Theme picker UI
// ------------------------------------------------------------------

/**
 * Inject the theme-picker button into `headerEl` and wire up the sub-menu.
 * The button is appended after the existing header children and before the
 * search bar (which uses margin-left:auto to push it right).
 */
export function initTheme(headerEl: HTMLElement): void {
  if (headerEl.querySelector("#btn-theme")) return; // idempotent

  injectThemeStyles();

  // Apply the persisted theme immediately (before any paint).
  applyTheme(loadPersistedTheme());

  // Build the button + dropdown markup.
  const wrapper = document.createElement("div");
  wrapper.className = "theme-picker-wrap";
  wrapper.innerHTML = `
    <button id="btn-theme" class="theme-btn" aria-haspopup="listbox" aria-expanded="false" title="Choose color scheme">
      Themes
    </button>
    <ul id="theme-menu" class="theme-menu" role="listbox" aria-label="Color schemes" hidden>
      ${Object.entries(THEMES)
        .map(
          ([id, scheme]) =>
            `<li><button class="theme-menu-item" role="option" data-theme-id="${id}">${scheme.label}</button></li>`
        )
        .join("")}
    </ul>
  `;

  headerEl.appendChild(wrapper);

  const btn = wrapper.querySelector<HTMLButtonElement>("#btn-theme")!;
  const menu = wrapper.querySelector<HTMLElement>("#theme-menu")!;

  function openMenu(): void {
    menu.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    // Mark the current selection
    const current = document.documentElement.dataset["theme"] ?? DEFAULT_THEME;
    for (const item of menu.querySelectorAll<HTMLButtonElement>(".theme-menu-item")) {
      const selected = item.dataset["themeId"] === current;
      item.setAttribute("aria-selected", String(selected));
      item.classList.toggle("theme-menu-item--active", selected);
    }
  }

  function closeMenu(): void {
    menu.hidden = true;
    btn.setAttribute("aria-expanded", "false");
  }

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (menu.hidden) {
      openMenu();
    } else {
      closeMenu();
    }
  });

  menu.addEventListener("click", (e) => {
    const target = (e.target as HTMLElement).closest<HTMLButtonElement>(".theme-menu-item");
    if (!target) return;
    const themeId = target.dataset["themeId"];
    if (themeId) {
      applyTheme(themeId);
      closeMenu();
    }
  });

  // Close on outside click
  document.addEventListener("click", () => {
    if (!menu.hidden) closeMenu();
  });

  // Close on Escape
  document.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Escape" && !menu.hidden) closeMenu();
  });
}

// ------------------------------------------------------------------
// Styles for the picker UI itself
// ------------------------------------------------------------------

function injectThemeStyles(): void {
  if (document.getElementById("theme-picker-styles")) return;

  const style = document.createElement("style");
  style.id = "theme-picker-styles";
  style.textContent = `
    .theme-picker-wrap {
      position: relative;
      flex-shrink: 0;
    }
    #btn-theme {
      padding: 0.4rem 0.9rem;
      background: var(--surface2);
      color: var(--text);
      border: none;
      border-radius: 4px;
      cursor: pointer;
      font-size: 0.85rem;
      transition: background 0.15s;
    }
    #btn-theme:hover {
      background: var(--border);
    }
    #theme-menu {
      position: absolute;
      top: calc(100% + 4px);
      right: 0;
      z-index: 9999;
      list-style: none;
      margin: 0;
      padding: 0.3rem 0;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 6px;
      box-shadow: 0 8px 24px rgba(0,0,0,0.45);
      min-width: 190px;
      max-height: 70vh;
      overflow-y: auto;
    }
    .theme-menu-item {
      display: block;
      width: 100%;
      padding: 0.45rem 1rem;
      background: none;
      border: none;
      color: var(--text);
      font-size: 0.875rem;
      text-align: left;
      cursor: pointer;
      font-family: inherit;
      transition: background 0.1s;
    }
    .theme-menu-item:hover {
      background: var(--surface2);
    }
    .theme-menu-item--active {
      color: var(--accent);
      font-weight: 600;
    }
    .theme-menu-item--active::before {
      content: "✓ ";
    }
  `;
  document.head.appendChild(style);
}
