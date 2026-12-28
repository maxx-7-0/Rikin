export type ThemeMode = "system" | "light" | "dark";
export type DensityMode = "comfortable" | "compact";
export type AccentPreset = "cobalt" | "emerald" | "slate" | "amber" | "crimson";

export interface DisplayPreferences {
  theme: ThemeMode;
  density: DensityMode;
  accent: AccentPreset;
  usePersonalAccentOverride: boolean;
  keyboardShortcutsEnabled: boolean;
}

const STORAGE_KEY = "rikin:display-prefs";
const PREFS_EVENT = "rikin:display-prefs-changed";

export const DEFAULT_DISPLAY_PREFERENCES: DisplayPreferences = {
  theme: "system",
  density: "comfortable",
  accent: "cobalt",
  usePersonalAccentOverride: false,
  keyboardShortcutsEnabled: true,
};

const VALID_THEMES = new Set<ThemeMode>(["system", "light", "dark"]);
const VALID_DENSITIES = new Set<DensityMode>(["comfortable", "compact"]);
const VALID_ACCENTS = new Set<AccentPreset>(["cobalt", "emerald", "slate", "amber", "crimson"]);

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
    navigator.platform ||
    navigator.userAgent ||
    "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

export function getShortcutLabels(): {
  searchKbd: string;
  searchLabel: string;
  intakeKbd: string;
  intakeLabel: string;
  sendLabel: string;
} {
  const mac = isMacPlatform();
  return {
    searchKbd: mac ? "⌘K" : "Ctrl+K",
    searchLabel: mac ? "Cmd + K" : "Ctrl + K",
    intakeKbd: mac ? "⌥⇧N" : "Alt+Shift+N",
    intakeLabel: "Alt + Shift + N",
    sendLabel: mac ? "Cmd + Enter" : "Ctrl + Enter",
  };
}

export const ACCENT_OPTIONS: Array<{
  id: AccentPreset;
  label: string;
  swatch: string;
  description: string;
}> = [
  { id: "cobalt", label: "Swiss Cobalt", swatch: "#2563EB", description: "Default operational blue" },
  { id: "emerald", label: "Field Emerald", swatch: "#059669", description: "High-visibility dispatch green" },
  { id: "slate", label: "Slate Ink", swatch: "#334155", description: "Monochrome architectural slate" },
  { id: "amber", label: "Signal Amber", swatch: "#D97706", description: "Industrial safety amber" },
  { id: "crimson", label: "Service Crimson", swatch: "#DC2626", description: "Classic high-contrast red" },
];

export function loadDisplayPreferences(): DisplayPreferences {
  if (typeof window === "undefined") return { ...DEFAULT_DISPLAY_PREFERENCES };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_DISPLAY_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<DisplayPreferences>;
    return {
      theme: parsed.theme && VALID_THEMES.has(parsed.theme) ? parsed.theme : "system",
      density: parsed.density && VALID_DENSITIES.has(parsed.density) ? parsed.density : "comfortable",
      accent: parsed.accent && VALID_ACCENTS.has(parsed.accent) ? parsed.accent : "cobalt",
      usePersonalAccentOverride:
        typeof parsed.usePersonalAccentOverride === "boolean" ? parsed.usePersonalAccentOverride : false,
      keyboardShortcutsEnabled:
        typeof parsed.keyboardShortcutsEnabled === "boolean" ? parsed.keyboardShortcutsEnabled : true,
    };
  } catch {
    return { ...DEFAULT_DISPLAY_PREFERENCES };
  }
}

export function resolveEffectiveTheme(theme: ThemeMode): "light" | "dark" {
  if (theme === "light" || theme === "dark") return theme;
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

export function applyDisplayPreferences(prefs: DisplayPreferences): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const resolved = resolveEffectiveTheme(prefs.theme);

  root.dataset.themeMode = prefs.theme;
  root.dataset.theme = resolved;
  root.classList.toggle("dark", resolved === "dark");
  root.dataset.density = prefs.density;
  root.dataset.accent = prefs.usePersonalAccentOverride ? prefs.accent : "cobalt";
  root.dataset.accentOverride = prefs.usePersonalAccentOverride ? "on" : "off";

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute("content", resolved === "dark" ? "#0B1120" : "#0F172A");
  }
}

export function saveDisplayPreferences(next: Partial<DisplayPreferences>): DisplayPreferences {
  const current = loadDisplayPreferences();
  const merged: DisplayPreferences = {
    theme: next.theme && VALID_THEMES.has(next.theme) ? next.theme : current.theme,
    density: next.density && VALID_DENSITIES.has(next.density) ? next.density : current.density,
    accent: next.accent && VALID_ACCENTS.has(next.accent) ? next.accent : current.accent,
    usePersonalAccentOverride:
      typeof next.usePersonalAccentOverride === "boolean"
        ? next.usePersonalAccentOverride
        : current.usePersonalAccentOverride,
    keyboardShortcutsEnabled:
      typeof next.keyboardShortcutsEnabled === "boolean"
        ? next.keyboardShortcutsEnabled
        : current.keyboardShortcutsEnabled,
  };
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
    } catch {
      // ignore storage quota failures
    }
    applyDisplayPreferences(merged);
    window.dispatchEvent(new CustomEvent(PREFS_EVENT, { detail: merged }));
  }
  return merged;
}

export function toggleLightDarkTheme(): DisplayPreferences {
  const current = loadDisplayPreferences();
  const resolved = resolveEffectiveTheme(current.theme);
  return saveDisplayPreferences({ theme: resolved === "dark" ? "light" : "dark" });
}

export function subscribeDisplayPreferences(cb: (prefs: DisplayPreferences) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onPrefs = () => cb(loadDisplayPreferences());
  const media = window.matchMedia?.("(prefers-color-scheme: dark)");
  const onMedia = () => {
    const current = loadDisplayPreferences();
    if (current.theme === "system") {
      applyDisplayPreferences(current);
      cb(current);
    }
  };
  window.addEventListener(PREFS_EVENT, onPrefs);
  window.addEventListener("storage", onPrefs);
  media?.addEventListener?.("change", onMedia);
  return () => {
    window.removeEventListener(PREFS_EVENT, onPrefs);
    window.removeEventListener("storage", onPrefs);
    media?.removeEventListener?.("change", onMedia);
  };
}

let initialized = false;
export function initDisplayPreferences(): DisplayPreferences {
  const prefs = loadDisplayPreferences();
  applyDisplayPreferences(prefs);
  if (!initialized && typeof window !== "undefined") {
    initialized = true;
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener?.("change", () => {
      const latest = loadDisplayPreferences();
      if (latest.theme === "system") {
        applyDisplayPreferences(latest);
        window.dispatchEvent(new CustomEvent(PREFS_EVENT, { detail: latest }));
      }
    });
  }
  return prefs;
}
