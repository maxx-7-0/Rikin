import { parseUtcAwareTimestamp } from "./billing-format";
import type { Job, TicketTimerLog } from "../types";

export interface WrenchTimeMetrics {
  driveMins: number;
  wrenchMins: number;
  driveLive: boolean;
  wrenchLive: boolean;
  activeTimerLog: TicketTimerLog | null;
  isCompleted: boolean;
}

function toMs(raw?: string | null): number | null {
  const dt = parseUtcAwareTimestamp(raw);
  return dt ? dt.getTime() : null;
}

/**
 * Returns the currently running `'start'` timer session (no `ended_at` / `stopped_at`),
 * or `null` if no session is running. Never matches `'stop'`, `'pause'`, or `'log'` rows.
 */
export function findActiveTimerLog(
  logs?: TicketTimerLog[] | null,
  isCompleted = false,
): TicketTimerLog | null {
  if (isCompleted || !Array.isArray(logs) || logs.length === 0) return null;
  for (const lg of logs) {
    const action = String(lg.action || "start").toLowerCase();
    if (action !== "start") continue;
    const ended = String(lg.ended_at || lg.stopped_at || "").trim();
    if (!ended) return lg;
  }
  return null;
}

/**
 * Computes Drive Time & Wrench Time metrics using explicit UTC-aware timestamps.
 * Safeguard #1: Never double-counts `'stop'` or `'pause'` marker rows alongside
 * closed `'start'` session rows — only sums `'start'` sessions and standalone `'log'` rows.
 */
export function computeWrenchTimeMetrics(
  job: Pick<Job, "status" | "en_route_at" | "started_at" | "completed_at" | "drive_minutes" | "timer_logs"> | null | undefined,
  nowMs: number,
): WrenchTimeMetrics {
  if (!job) {
    return {
      driveMins: 0,
      wrenchMins: 0,
      driveLive: false,
      wrenchLive: false,
      activeTimerLog: null,
      isCompleted: false,
    };
  }

  const enRouteMs = toMs(job.en_route_at);
  const startMs = toMs(job.started_at);
  const doneMs = toMs(job.completed_at);
  const isCompleted = job.status === "completed" || doneMs != null;

  let driveMins = 0;
  let driveLive = false;
  if (enRouteMs != null) {
    const endDrive = startMs ?? (job.status === "en_route" ? nowMs : null);
    if (endDrive != null && endDrive >= enRouteMs) {
      driveMins = Math.round((endDrive - enRouteMs) / 60000);
      driveLive = startMs == null && job.status === "en_route";
    }
  } else if (job.drive_minutes) {
    driveMins = job.drive_minutes;
  }

  const logs = Array.isArray(job.timer_logs) ? job.timer_logs : [];
  const activeTimerLog = findActiveTimerLog(logs, isCompleted);

  let wrenchSeconds = 0;
  let wrenchLive = false;

  if (logs.length > 0) {
    for (const lg of logs) {
      const action = String(lg.action || "start").toLowerCase();
      // Safeguard #1: skip 'stop' and 'pause' marker rows so legacy stop rows are never double-counted
      if (action === "stop" || action === "pause") continue;

      if (action === "log") {
        const sec =
          lg.duration_seconds != null
            ? Number(lg.duration_seconds || 0)
            : Number(lg.duration_minutes || 0) * 60;
        if (Number.isFinite(sec) && sec > 0) wrenchSeconds += sec;
        continue;
      }

      // action === 'start'
      const endedStr = String(lg.ended_at || lg.stopped_at || "").trim();
      if (endedStr) {
        const storedSec =
          lg.duration_seconds != null
            ? Number(lg.duration_seconds || 0)
            : Number(lg.duration_minutes || 0) * 60;
        if (Number.isFinite(storedSec) && storedSec > 0) {
          wrenchSeconds += storedSec;
        } else {
          // Only fall back to timestamp diff when duration_seconds was not explicitly zeroed by an Admin override
          const hasLogOverride = logs.some(
            (other) =>
              String(other.action || "").toLowerCase() === "log" &&
              (Number(other.duration_seconds || 0) > 0 ||
                String(other.note || "").includes("Admin adjusted Wrench Time")),
          );
          if (!hasLogOverride) {
            const sMs = toMs(lg.started_at || lg.occurred_at);
            const eMs = toMs(endedStr);
            if (sMs != null && eMs != null && eMs > sMs) {
              wrenchSeconds += Math.round((eMs - sMs) / 1000);
            }
          }
        }
      } else {
        // Open 'start' row
        const sMs = toMs(lg.started_at || lg.occurred_at);
        if (sMs != null) {
          if (isCompleted) {
            // Completed job with an un-migrated open row: freeze at completed_at, never tick live
            if (doneMs != null && doneMs > sMs) {
              wrenchSeconds += Math.round((doneMs - sMs) / 1000);
            }
          } else if (nowMs >= sMs) {
            wrenchSeconds += Math.round((nowMs - sMs) / 1000);
            wrenchLive = true;
          }
        }
      }
    }
  } else if (startMs != null) {
    const endWrench = doneMs ?? (job.status === "in_progress" ? nowMs : null);
    if (endWrench != null && endWrench >= startMs) {
      wrenchSeconds = Math.round((endWrench - startMs) / 1000);
      wrenchLive = !isCompleted && doneMs == null && job.status === "in_progress";
    }
  }

  return {
    driveMins,
    wrenchMins: Math.max(0, Math.round(wrenchSeconds / 60)),
    driveLive,
    wrenchLive,
    activeTimerLog,
    isCompleted,
  };
}

export function formatWrenchDuration(totalMins: number): string {
  const safe = Math.max(0, Math.round(totalMins));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}
