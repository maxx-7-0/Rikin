import { loadDisplayPreferences, resolveEffectiveTheme } from "./preferences";
import type { WorkspaceSettings } from "./types";

export const VIEW_PAGE_TITLES: Record<string, string> = {
  dashboard: "Dashboard",
  dispatch: "Dispatch Board",
  schedule: "Schedule",
  jobs: "Jobs",
  customers: "Customers",
  assets: "Equipment",
  invoices: "Invoices",
  quotes: "Estimates",
  pricebook: "Pricebook",
  "parts-queue": "Parts & POs",
  materials: "Inventory",
  technicians: "Team & Fleet",
  timesheets: "Timesheets",
  messages: "Messages",
  analytics: "Executive KPIs",
  users: "Users & Roles",
  settings: "Admin Settings",
  services: "Services",
  field: "Field HUD",
  login: "Sign In",
  portal: "Customer Portal",
};

export const BRAND_ACCENT_SWATCHES: Array<{ hex: string; name: string }> = [
  { hex: "#2563eb", name: "Swiss Cobalt" },
  { hex: "#059669", name: "Field Emerald" },
  { hex: "#0f766e", name: "Service Teal" },
  { hex: "#d97706", name: "Signal Amber" },
  { hex: "#dc2626", name: "Crimson" },
  { hex: "#4f46e5", name: "Indigo" },
  { hex: "#0f172a", name: "Midnight Slate" },
];

export function isValidHexColor(val: string | undefined | null): val is string {
  return typeof val === "string" && /^#[0-9a-fA-F]{6}$/.test(val.trim());
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = hex.replace("#", "");
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return (
    "#" +
    [clamp(r), clamp(g), clamp(b)]
      .map((n) => n.toString(16).padStart(2, "0"))
      .join("")
  );
}

function relativeLuminance({ r, g, b }: { r: number; g: number; b: number }): number {
  const linear = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

export function contrastRatioHex(hexA: string, hexB: string): number {
  const lA = relativeLuminance(hexToRgb(hexA));
  const lB = relativeLuminance(hexToRgb(hexB));
  const lighter = Math.max(lA, lB);
  const darker = Math.min(lA, lB);
  return (lighter + 0.05) / (darker + 0.05);
}

export function computeAccentPalette(hexColor: string, theme: "light" | "dark"): {
  accent: string;
  hover: string;
  tint: string;
  onAccent: string;
  ring: string;
  contrastRatio: number;
} {
  const rgb = hexToRgb(hexColor);
  const whiteContrast = contrastRatioHex(hexColor, "#ffffff");
  const darkContrast = contrastRatioHex(hexColor, "#0f172a");
  const onAccent = whiteContrast >= darkContrast ? "#ffffff" : "#0f172a";
  const contrastRatio = Math.max(whiteContrast, darkContrast);

  const hover =
    theme === "dark"
      ? rgbToHex(rgb.r + (255 - rgb.r) * 0.14, rgb.g + (255 - rgb.g) * 0.14, rgb.b + (255 - rgb.b) * 0.14)
      : rgbToHex(rgb.r * 0.85, rgb.g * 0.85, rgb.b * 0.85);

  const tint = `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${theme === "dark" ? 0.2 : 0.11})`;

  return {
    accent: hexColor.toLowerCase(),
    hover,
    tint,
    onAccent,
    ring: hexColor.toLowerCase(),
    contrastRatio,
  };
}

export function applyWorkspaceAccentColor(brandAccentColor?: string | null): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const prefs = loadDisplayPreferences();
  const themeAttr = root.dataset.theme;
  const theme: "light" | "dark" =
    themeAttr === "dark" || themeAttr === "light"
      ? themeAttr
      : resolveEffectiveTheme(prefs.theme);

  if (prefs.usePersonalAccentOverride) {
    root.dataset.accent = prefs.accent;
    root.style.removeProperty("--accent");
    root.style.removeProperty("--accent-hover");
    root.style.removeProperty("--accent-tint");
    root.style.removeProperty("--on-accent");
    root.style.removeProperty("--ring");
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute("content", theme === "dark" ? "#0B1120" : "#0F172A");
    }
    return;
  }

  root.dataset.accent = "cobalt";
  if (isValidHexColor(brandAccentColor)) {
    const palette = computeAccentPalette(brandAccentColor.trim(), theme);
    root.style.setProperty("--accent", palette.accent);
    root.style.setProperty("--accent-hover", palette.hover);
    root.style.setProperty("--accent-tint", palette.tint);
    root.style.setProperty("--on-accent", palette.onAccent);
    root.style.setProperty("--ring", palette.ring);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute("content", palette.accent);
  } else {
    root.style.removeProperty("--accent");
    root.style.removeProperty("--accent-hover");
    root.style.removeProperty("--accent-tint");
    root.style.removeProperty("--on-accent");
    root.style.removeProperty("--ring");
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute("content", theme === "dark" ? "#0B1120" : "#0F172A");
    }
  }
}

function updateLinkTag(rel: string, href: string, extraAttrs: Record<string, string | null> = {}): void {
  if (typeof document === "undefined") return;
  let link = document.querySelector<HTMLLinkElement>(`link[rel="${rel}"]`);
  if (!link) {
    link = document.createElement("link");
    link.rel = rel;
    document.head.appendChild(link);
  }
  if (link.getAttribute("href") !== href) {
    link.setAttribute("href", href);
  }
  for (const [k, v] of Object.entries(extraAttrs)) {
    if (v === null) link.removeAttribute(k);
    else link.setAttribute(k, v);
  }
}

export function syncDocumentBranding(params: {
  workspace: Partial<WorkspaceSettings> | null | undefined;
  view?: string;
}): void {
  if (typeof document === "undefined") return;
  const ws = params.workspace;
  const companyName = (ws?.company_name || "Rikin").trim() || "Rikin";
  const titleSuffix = (ws?.browser_title_suffix || "").trim();
  const pageTitle = params.view ? VIEW_PAGE_TITLES[params.view] || "" : "";

  const parts = [pageTitle, companyName, titleSuffix].filter(Boolean);
  const fullTitle = parts.join(" · ");
  if (document.title !== fullTitle) {
    document.title = fullTitle;
  }

  const ogTitle = document.querySelector('meta[property="og:title"]');
  if (ogTitle) ogTitle.setAttribute("content", titleSuffix ? `${companyName} · ${titleSuffix}` : companyName);

  const appleTitle = document.querySelector('meta[name="apple-mobile-web-app-title"]');
  if (appleTitle) appleTitle.setAttribute("content", companyName.slice(0, 12));

  applyWorkspaceAccentColor(ws?.brand_accent_color);

  const faviconHref = ws?.favicon_url || "/assets/aistudio/1797393625025_5df67f48.jpg";
  updateLinkTag("icon", faviconHref, {
    type: ws?.favicon_url ? null : "image/jpeg",
  });

  const appleTouchHref = ws?.app_icon_180_url || "/assets/aistudio/1797393625025_5df67f48.jpg";
  updateLinkTag("apple-touch-icon", appleTouchHref);

  const manifestKey = encodeURIComponent(
    `${companyName}|${ws?.brand_accent_color || ""}|${ws?.app_icon_512_url || ""}`,
  );
  updateLinkTag("manifest", `/api/branding/manifest.webmanifest?k=${manifestKey}`);
}

export interface PreparedBrandUpload {
  mime_type: "image/png" | "image/svg+xml" | "image/webp";
  filename: string;
  data_base64: string;
  preview_url: string;
  byte_size: number;
  icon_180_base64?: string;
  icon_192_base64?: string;
  icon_512_base64?: string;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Could not read selected image file."));
    reader.readAsDataURL(file);
  });
}

function renderSquarePngIcon(img: HTMLImageElement, size: number): string {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas context unavailable");
  ctx.clearRect(0, 0, size, size);

  const pad = Math.round(size * 0.06);
  const avail = size - pad * 2;
  const natW = img.naturalWidth || size;
  const natH = img.naturalHeight || size;
  const scale = Math.min(avail / natW, avail / natH);
  const drawW = natW * scale;
  const drawH = natH * scale;
  const x = (size - drawW) / 2;
  const y = (size - drawH) / 2;
  ctx.drawImage(img, x, y, drawW, drawH);

  const dataUrl = canvas.toDataURL("image/png");
  return dataUrl.split(",")[1] || "";
}

function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("The selected image could not be decoded by the browser."));
    img.src = src;
  });
}

export async function prepareBrandImageUpload(
  file: File,
  slot: "logo_light" | "logo_dark" | "favicon",
): Promise<PreparedBrandUpload> {
  const maxBytes = 2 * 1024 * 1024;
  if (file.size <= 0 || file.size > maxBytes) {
    throw new Error("Image file must be under 2 MB.");
  }

  const nameLower = file.name.toLowerCase();
  let mime = (file.type || "").toLowerCase();
  if (!mime) {
    if (nameLower.endsWith(".svg")) mime = "image/svg+xml";
    else if (nameLower.endsWith(".png")) mime = "image/png";
    else if (nameLower.endsWith(".webp")) mime = "image/webp";
  }
  if (mime !== "image/png" && mime !== "image/svg+xml" && mime !== "image/webp") {
    throw new Error("Unsupported format. Please upload a PNG, SVG, or WebP file.");
  }

  const dataUrl = await readFileAsDataUrl(file);
  const commaIdx = dataUrl.indexOf(",");
  const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  if (!base64) {
    throw new Error("Empty image file.");
  }

  // Validate browser can actually decode the image before upload
  const loaded = await loadHtmlImage(dataUrl);

  const result: PreparedBrandUpload = {
    mime_type: mime,
    filename: file.name,
    data_base64: base64,
    preview_url: dataUrl,
    byte_size: file.size,
  };

  if (slot === "favicon") {
    result.icon_180_base64 = renderSquarePngIcon(loaded, 180);
    result.icon_192_base64 = renderSquarePngIcon(loaded, 192);
    result.icon_512_base64 = renderSquarePngIcon(loaded, 512);
  }

  return result;
}
