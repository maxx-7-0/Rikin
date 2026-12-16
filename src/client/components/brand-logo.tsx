import { useEffect, useState } from "preact/hooks";
import { CalendarClock } from "lucide-preact";
import {
  loadDisplayPreferences,
  resolveEffectiveTheme,
  subscribeDisplayPreferences,
} from "../preferences";
import type { WorkspaceSettings } from "../types";

export type BrandLogoVariant = "sidebar" | "collapsed" | "login" | "document" | "portal";

export const DEFAULT_PLATFORM_LOGO = "/assets/aistudio/1797393625025_5df67f48.jpg";

export function resolveBrandLogoSrc(
  branding: Partial<WorkspaceSettings> | null | undefined,
  options: {
    theme?: "light" | "dark";
    variant?: BrandLogoVariant;
    forceLightSurface?: boolean;
  } = {},
): string | null {
  const variant = options.variant || "sidebar";
  if (branding) {
    if (variant === "collapsed") {
      const customCollapsed =
        branding.favicon_url ||
        branding.app_icon_192_url ||
        (options.theme === "dark"
          ? branding.logo_dark_url || branding.logo_light_url
          : branding.logo_light_url || branding.logo_dark_url);
      if (customCollapsed) return customCollapsed;
    } else {
      const useDark = options.theme === "dark" && !options.forceLightSurface;
      const customLogo = useDark
        ? branding.logo_dark_url || branding.logo_light_url
        : branding.logo_light_url || branding.logo_dark_url;
      if (customLogo) return customLogo;
    }
  }
  // Default platform logo until changed by admin in settings
  return DEFAULT_PLATFORM_LOGO;
}

export function BrandLogo({
  branding,
  variant = "sidebar",
  forceLightSurface = false,
  themeOverride,
  iconSize = 16,
  className = "",
}: {
  branding?: Partial<WorkspaceSettings> | null;
  variant?: BrandLogoVariant;
  forceLightSurface?: boolean;
  themeOverride?: "light" | "dark";
  iconSize?: number;
  className?: string;
}) {
  const [activeTheme, setActiveTheme] = useState<"light" | "dark">(() =>
    themeOverride || resolveEffectiveTheme(loadDisplayPreferences().theme),
  );
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    if (themeOverride) {
      setActiveTheme(themeOverride);
      return;
    }
    return subscribeDisplayPreferences((next) => {
      setActiveTheme(resolveEffectiveTheme(next.theme));
    });
  }, [themeOverride]);

  const src = resolveBrandLogoSrc(branding, {
    theme: themeOverride || activeTheme,
    variant,
    forceLightSurface,
  });

  useEffect(() => {
    setImgFailed(false);
  }, [src]);

  const companyName = branding?.company_name || "Rikin";

  if (!src || imgFailed) {
    if (variant === "login") {
      return (
        <div class={`login-logo ${className}`.trim()}>
          <CalendarClock size={22} />
        </div>
      );
    }
    if (variant === "document") {
      return null;
    }
    return (
      <div class={`sidebar-brand-icon ${className}`.trim()}>
        <CalendarClock size={iconSize} />
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={`${companyName} logo`}
      referrerPolicy="no-referrer"
      class={`brand-logo-img brand-logo-${variant} ${className}`.trim()}
      onError={() => setImgFailed(true)}
    />
  );
}
