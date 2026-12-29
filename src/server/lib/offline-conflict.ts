/**
 * Shared pure helpers for predictable, non-destructive offline reconnect conflict handling.
 * - Preserves both online and offline notes by appending only the non-duplicate delta
 *   with a clean timestamp and author separator.
 * - Guards against duplicate appends on retried sync requests using separator + mutation tracking.
 * - Detects stale base_updated_at timestamps safely across SQLite datetime and ISO formats.
 */

export function parseTimestampUtcMs(value: string | null | undefined): number | null {
  if (!value || typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T");
  const withTz = /[zZ]|[+-]\d{2}:\d{2}$/.test(normalized) ? normalized : `${normalized}Z`;
  const ms = Date.parse(withTz);
  return Number.isFinite(ms) ? ms : null;
}

export function isTimestampNewer(
  serverUpdatedAt: string | null | undefined,
  baseUpdatedAt: string | null | undefined,
): boolean {
  const serverMs = parseTimestampUtcMs(serverUpdatedAt);
  const baseMs = parseTimestampUtcMs(baseUpdatedAt);
  if (serverMs === null || baseMs === null) return false;
  return serverMs > baseMs;
}

function formatConflictTimestamp(isoOrRaw?: string | null): string {
  const ms = parseTimestampUtcMs(isoOrRaw ?? undefined) ?? Date.now();
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function stripSharedLeadingPrefix(serverText: string, clientText: string): string {
  // Fast path: exact full-string prefix (server text was extended or untouched while client kept it)
  if (clientText.startsWith(serverText)) {
    return clientText.slice(serverText.length).trim();
  }

  // Paragraph-boundary / line-boundary prefix match so full-textarea edits do not duplicate earlier paragraphs
  const serverLines = serverText.split(/\r?\n/);
  const clientLines = clientText.split(/\r?\n/);
  let shared = 0;
  while (
    shared < serverLines.length &&
    shared < clientLines.length &&
    serverLines[shared].trimEnd() === clientLines[shared].trimEnd()
  ) {
    shared++;
  }
  if (shared > 0) {
    return clientLines.slice(shared).join("\n").trim();
  }
  return clientText.trim();
}

export function extractNewOfflineNoteDelta(
  serverNote: string,
  clientNote: string,
  baseNote?: string | null,
): string {
  const trimmedClient = (clientNote || "").trim();
  if (!trimmedClient) return "";
  const trimmedServer = (serverNote || "").trim();
  if (!trimmedServer) return trimmedClient;

  // If the server already contains the entire client note verbatim, nothing new to append
  if (trimmedServer.includes(trimmedClient)) return "";

  let delta = trimmedClient;
  const trimmedBase = typeof baseNote === "string" ? baseNote.trim() : "";
  if (trimmedBase && trimmedClient.startsWith(trimmedBase)) {
    delta = trimmedClient.slice(trimmedBase.length).trim();
  } else {
    delta = stripSharedLeadingPrefix(trimmedServer, trimmedClient);
  }

  if (!delta) return "";
  // Avoid duplicating content already appended/present in the live server text
  if (trimmedServer.includes(delta)) return "";
  return delta;
}

export interface MergeStaleOfflineNoteInput {
  serverNote: string | null | undefined;
  clientNote: string | null | undefined;
  baseNote?: string | null;
  authorName?: string | null;
  timestampIso?: string | null;
  mutationId?: string | null;
}

export interface MergeStaleOfflineNoteResult {
  merged: string;
  appended: boolean;
  duplicateSkipped: boolean;
  delta: string;
  separator: string;
}

export function mergeStaleOfflineNote(
  input: MergeStaleOfflineNoteInput,
): MergeStaleOfflineNoteResult {
  const serverText = (input.serverNote ?? "").trim();
  const clientText = (input.clientNote ?? "").trim();
  const author = (input.authorName || "Offline user").trim();
  const ts = formatConflictTimestamp(input.timestampIso);
  const shortMutationTag =
    input.mutationId && input.mutationId.trim().length > 0
      ? ` · ref:${input.mutationId.trim().slice(0, 8)}`
      : "";
  const separator = `--- [Offline edit by ${author} · ${ts}${shortMutationTag}] ---`;

  if (!clientText) {
    return { merged: serverText, appended: false, duplicateSkipped: true, delta: "", separator };
  }

  if (!serverText) {
    return { merged: clientText, appended: true, duplicateSkipped: false, delta: clientText, separator };
  }

  // Exact mutation ref guard: if a retry arrives carrying the same mutation reference, skip cleanly
  if (shortMutationTag && serverText.includes(`ref:${input.mutationId!.trim().slice(0, 8)}]`)) {
    return { merged: serverText, appended: false, duplicateSkipped: true, delta: "", separator };
  }

  const delta = extractNewOfflineNoteDelta(serverText, clientText, input.baseNote);
  if (!delta) {
    return { merged: serverText, appended: false, duplicateSkipped: true, delta: "", separator };
  }

  const block = `${separator}\n${delta}`;
  if (serverText.includes(block)) {
    return { merged: serverText, appended: false, duplicateSkipped: true, delta, separator };
  }

  return {
    merged: `${serverText}\n\n${block}`,
    appended: true,
    duplicateSkipped: false,
    delta,
    separator,
  };
}
