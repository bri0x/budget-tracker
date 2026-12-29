// 30-Shader Foundry Theme Engine for Triad Budget Tracker.
// Consumes vendor/themes.json, defaults to "warmind", persists to localStorage.foundry_theme,
// and honors ?theme=<key>. Strictly decouples semantic status colors (--ok/--warn/--bad)
// so WCAG AA contrast holds on both dark shaders and light shaders (e.g. Chatterwhite).

export const DEFAULT_SHADER = "warmind";
export const STORAGE_KEY = "foundry_theme";

function hexLuminance(hex) {
  const clean = String(hex || "#08090C").replace("#", "");
  if (clean.length !== 6) return 0;
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

export function isLightTheme(theme) {
  return hexLuminance(theme?.ground) > 0.55;
}

/** Own-property lookup only, so "__proto__", "constructor", "toString" etc. are never treated as shaders. */
export function hasShader(themes, key) {
  return Boolean(themes) && typeof themes === "object" && typeof key === "string" && Object.hasOwn(themes, key);
}

export function applyShader(key, themes) {
  const chosenKey = hasShader(themes, key) ? key : DEFAULT_SHADER;
  const t = hasShader(themes, chosenKey) ? themes[chosenKey] : null;
  if (!t) return DEFAULT_SHADER;

  const root = document.documentElement;
  const light = isLightTheme(t);
  root.setAttribute("data-theme", chosenKey);
  root.setAttribute("data-theme-mode", light ? "light" : "dark");

  const vars = {
    "--ground": t.ground,
    "--plate": t.plate,
    "--plate2": t.plate2,
    "--line": t.line,
    "--line2": t.line2,
    "--ink": t.ink,
    "--muted": t.muted,
    "--accent": t.accent,
    "--accent2": t.accent2,
    "--secondary": t.secondary,
    "--gold": t.gold,
    "--alert": t.alert,
    "--alert2": t.alert2,
    // Strictly decoupled semantic status palette (WCAG AA >= 4.5:1 on both dark & light plates)
    "--ok": light ? "#0E7A55" : "#2EE6A6",
    "--ok2": light ? "#0B6647" : "#8CFFD6",
    "--warn": light ? "#9A5B00" : "#F5C76B",
    "--bad": light ? "#B81D32" : "#E04F5F",
    "--bad2": light ? "#9E1428" : "#FF8E99",
    "--accent-ink": hexLuminance(t.accent) > 0.55 ? "#090A0D" : "#FFFFFF",
    "--masthead-bg": light ? "#FFFFFF" : "#0B0D12",
    "--grid-line": light ? "rgba(15, 23, 42, 0.045)" : "rgba(255, 255, 255, 0.025)"
  };

  for (const [k, v] of Object.entries(vars)) {
    root.style.setProperty(k, v);
  }

  try {
    localStorage.setItem(STORAGE_KEY, chosenKey);
  } catch { /* ignore storage restrictions */ }

  return chosenKey;
}

export async function loadShaders(url = "./vendor/themes.json?v=2.0.1") {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`Failed to load shaders: ${res.status}`);
  return res.json();
}

export function resolveInitialShader(themes) {
  const params = new URLSearchParams(window.location.search);
  const fromUrl = params.get("theme");
  if (fromUrl && hasShader(themes, fromUrl)) return fromUrl;
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && hasShader(themes, saved)) return saved;
  } catch { /* ignore */ }
  return DEFAULT_SHADER;
}
