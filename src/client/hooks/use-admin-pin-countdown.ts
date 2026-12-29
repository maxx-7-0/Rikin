import { useEffect, useRef, useState } from "preact/hooks";

export interface AdminPinCountdownState {
  active: boolean;
  remainingMs: number;
  minutesLabel: string;
  badgeLabel: string;
  sidebarLabel: string;
  tooltip: string;
  expired: boolean;
}

export function formatAdminPinCountdown(
  adminUnlocked: boolean,
  expiresAt: string | null | undefined,
  nowMs = Date.now(),
): AdminPinCountdownState {
  if (!adminUnlocked) {
    return {
      active: false,
      remainingMs: 0,
      minutesLabel: "",
      badgeLabel: "Admin PIN Locked",
      sidebarLabel: "Unlock Admin PIN",
      tooltip: "Verify Admin PIN to unlock sensitive settings for 20 minutes",
      expired: false,
    };
  }

  const parsedMs = expiresAt ? Date.parse(expiresAt) : NaN;
  if (!Number.isFinite(parsedMs)) {
    return {
      active: true,
      remainingMs: 0,
      minutesLabel: "",
      badgeLabel: "Admin Unlocked",
      sidebarLabel: "Admin Unlocked · Lock",
      tooltip: "Admin settings unlocked (sliding 20-min window). Click to lock now.",
      expired: false,
    };
  }

  const remainingMs = parsedMs - nowMs;
  if (remainingMs <= 0) {
    return {
      active: false,
      remainingMs: 0,
      minutesLabel: "0m",
      badgeLabel: "Admin PIN Expired",
      sidebarLabel: "Unlock Admin PIN",
      tooltip: "Admin PIN session expired. Verify again to unlock.",
      expired: true,
    };
  }

  const minutesLabel = remainingMs < 60_000 ? "<1m" : `${Math.ceil(remainingMs / 60_000)}m`;
  let untilText = "";
  try {
    untilText = new Date(parsedMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  } catch {
    untilText = expiresAt || "";
  }

  return {
    active: true,
    remainingMs,
    minutesLabel,
    badgeLabel: `Admin Unlocked (${minutesLabel})`,
    sidebarLabel: `Admin Unlocked (${minutesLabel}) · Lock`,
    tooltip: `Admin settings unlocked until ${untilText} (sliding 20-min window). Click to lock now.`,
    expired: false,
  };
}

/**
 * Computes a live Admin Step-Up PIN countdown that updates every 30 seconds
 * AND immediately on `visibilitychange` and `focus` so sleeping devices never show stale minutes.
 */
export function useAdminPinCountdown(
  adminUnlocked: boolean,
  expiresAt: string | null | undefined,
  onExpired?: () => void,
): AdminPinCountdownState {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const expiredNotifiedForRef = useRef<string | null>(null);

  useEffect(() => {
    setNowMs(Date.now());
    if (!adminUnlocked || !expiresAt) {
      expiredNotifiedForRef.current = null;
      return;
    }

    const syncNow = () => {
      setNowMs(Date.now());
    };

    const intervalId = window.setInterval(syncNow, 30_000);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") syncNow();
    };
    window.addEventListener("focus", syncNow);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("focus", syncNow);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [adminUnlocked, expiresAt]);

  const state = formatAdminPinCountdown(adminUnlocked, expiresAt, nowMs);

  useEffect(() => {
    if (adminUnlocked && expiresAt && state.expired && expiredNotifiedForRef.current !== expiresAt) {
      expiredNotifiedForRef.current = expiresAt;
      onExpired?.();
    }
  }, [adminUnlocked, expiresAt, state.expired, onExpired]);

  return state;
}
