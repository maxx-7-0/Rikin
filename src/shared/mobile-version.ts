export function parseRikinNativeAndroidVersion(userAgent: string | null | undefined): string | null {
  const ua = (userAgent || "").trim();
  if (!ua) return null;
  const match = ua.match(/RikinNativeAndroid\/([0-9]+(?:\.[0-9]+)*(?:[-+][0-9A-Za-z._-]+)?)/i);
  return match?.[1] ? match[1] : null;
}

function parseVersionCore(version: string): number[] {
  const core = version.trim().replace(/^v/i, "").split(/[-+]/)[0] || "";
  if (!core) return [];
  return core.split(".").map((part) => {
    const n = Number.parseInt(part, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  });
}

/**
 * Compares two semantic version strings (e.g. "1.2.0" vs "1.0.5").
 * Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareSemver(a: string | null | undefined, b: string | null | undefined): number {
  const partsA = parseVersionCore(a || "");
  const partsB = parseVersionCore(b || "");
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const va = partsA[i] ?? 0;
    const vb = partsB[i] ?? 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export function isValidMobileVersionString(version: string): boolean {
  const trimmed = version.trim();
  if (!trimmed || trimmed.length > 40) return false;
  return /^[0-9]+(?:\.[0-9]+){0,3}(?:[-+][0-9A-Za-z._-]+)?$/.test(trimmed);
}
