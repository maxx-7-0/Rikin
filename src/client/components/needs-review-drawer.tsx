import { useEffect, useMemo, useState } from "preact/hooks";
import { AlertTriangle, CheckCircle2, GitMerge, RefreshCw, Trash2 } from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import {
  discardOfflineMutation,
  flushOutboxWithBackoff,
  retryOfflineMutation,
  updateOfflineMutationPayload,
  type QueuedMutation,
} from "../offline";
import type { Job, TicketStatusHistoryEntry } from "../types";
import { PortalModal } from "./portal-modal";
import { OPEN_NEEDS_REVIEW_EVENT } from "./field-hud";

interface StatusConflictTicket {
  job: Job;
  conflicts: TicketStatusHistoryEntry[];
}

export function NeedsReviewDrawer() {
  const { jobs, scheduleJobs, selectedJob, outboxMutations, refreshAll, selectJob, setError } = useApp();
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [drawerNotice, setDrawerNotice] = useState<string | null>(null);
  const [statusConflictItems, setStatusConflictItems] = useState<StatusConflictTicket[]>([]);
  const [mergeChoices, setMergeChoices] = useState<Record<string, Record<string, "client" | "server">>>({});

  const fieldConflicts = useMemo(
    () => outboxMutations.filter((m) => m.status === "conflict"),
    [outboxMutations],
  );
  const failedMutations = useMemo(
    () => outboxMutations.filter((m) => m.status === "failed"),
    [outboxMutations],
  );

  const conflictJobIds = useMemo(() => {
    const ids = new Set<string>();
    for (const j of [...jobs, ...scheduleJobs, ...(selectedJob ? [selectedJob] : [])]) {
      if (j.has_sync_conflict === 1) ids.add(j.id);
    }
    return Array.from(ids);
  }, [jobs, scheduleJobs, selectedJob]);

  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(OPEN_NEEDS_REVIEW_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_NEEDS_REVIEW_EVENT, onOpen);
  }, []);

  useEffect(() => {
    if (!open || conflictJobIds.length === 0) {
      if (conflictJobIds.length === 0) setStatusConflictItems([]);
      return;
    }
    let cancelled = false;
    void Promise.all(
      conflictJobIds.map(async (jid) => {
        try {
          const res = await api<{ job: Job }>("GET", `/api/tickets/${jid}`);
          const conflicts = (res.job.status_history || []).filter((h) => h.sync_conflict === 1 && !h.resolved_at);
          return { job: res.job, conflicts };
        } catch {
          return null;
        }
      }),
    ).then((rows) => {
      if (cancelled) return;
      setStatusConflictItems(rows.filter((r): r is StatusConflictTicket => Boolean(r && r.conflicts.length > 0)));
    });
    return () => {
      cancelled = true;
    };
  }, [open, conflictJobIds]);

  const totalCount = fieldConflicts.length + failedMutations.length + conflictJobIds.length;

  const handleResolveFieldConflict = async (
    mutation: QueuedMutation,
    mode: "keep_mine" | "use_server" | "merge",
  ) => {
    setBusyId(`mut:${mutation.id}`);
    setDrawerError(null);
    setDrawerNotice(null);
    try {
      if (mode === "use_server") {
        await discardOfflineMutation(mutation.id);
        await refreshAll();
        setDrawerNotice("Kept server version and cleared local conflict.");
        return;
      }

      const latestTicket = mutation.conflictData?.latest_ticket || {};
      const latestVersion = Number(latestTicket.version || 1);
      const origBody =
        mutation.body && typeof mutation.body === "object"
          ? { ...(mutation.body as Record<string, unknown>) }
          : {};
      const fields = {
        ...((origBody.fields && typeof origBody.fields === "object"
          ? (origBody.fields as Record<string, unknown>)
          : origBody) as Record<string, unknown>),
      };

      if (mode === "merge") {
        const choices = mergeChoices[String(mutation.id)] || {};
        for (const diff of mutation.conflictData?.conflicting_fields || []) {
          const picked = choices[diff.field] || "client";
          if (picked === "server") {
            delete fields[diff.field];
          }
        }
      }

      const nextBody = {
        base_version: latestVersion,
        base_snapshot: latestTicket,
        fields,
        client_mutation_id: mutation.idempotencyKey,
      };
      await updateOfflineMutationPayload(mutation.id, nextBody);
      await flushOutboxWithBackoff();
      await refreshAll();
      setDrawerNotice("Conflict resolved and synced.");
    } catch (err) {
      const msg = (err as Error).message || "Could not resolve conflict";
      setDrawerError(msg);
      setError(msg);
    } finally {
      setBusyId(null);
    }
  };

  const handleResolveStatusConflict = async (
    ticketId: string,
    historyId: string,
    action: "apply_offline" | "keep_server",
  ) => {
    setBusyId(`st:${historyId}`);
    setDrawerError(null);
    setDrawerNotice(null);
    try {
      await api("POST", `/api/tickets/${ticketId}/conflicts/${historyId}/resolve`, { action });
      await refreshAll();
      if (selectedJob?.id === ticketId) {
        await selectJob(ticketId);
      }
      setStatusConflictItems((prev) =>
        prev
          .map((item) =>
            item.job.id === ticketId
              ? { ...item, conflicts: item.conflicts.filter((c) => c.id !== historyId) }
              : item,
          )
          .filter((item) => item.conflicts.length > 0),
      );
      setDrawerNotice(
        action === "apply_offline"
          ? "Applied offline status and released any held notifications/reviews."
          : "Kept current server status and cleared sync conflict.",
      );
    } catch (err) {
      const msg = (err as Error).message || "Could not resolve status conflict";
      setDrawerError(msg);
      setError(msg);
    } finally {
      setBusyId(null);
    }
  };

  if (totalCount === 0 && !open) return null;

  return (
    <>
      {totalCount > 0 && (
        <button
          type="button"
          class="needs-review-pill"
          onClick={() => {
            setDrawerError(null);
            setDrawerNotice(null);
            setOpen(true);
          }}
        >
          <AlertTriangle size={14} />
          <span>Needs Review ({totalCount})</span>
        </button>
      )}

      <PortalModal
        open={open}
        title="Sync Conflicts — Needs Review"
        subtitle="Review offline edits that collided with server changes. Choose Keep Mine, Use Server, or Merge."
        onClose={() => setOpen(false)}
        busy={busyId !== null}
        error={drawerError}
        size="lg"
        testId="needs-review-drawer-modal"
      >
        {drawerNotice && (
          <div class="settings-saved-banner" role="status" style={{ marginBottom: "12px" }}>
            <CheckCircle2 size={15} />
            <span>{drawerNotice}</span>
          </div>
        )}

        {totalCount === 0 ? (
          <div class="empty-state" style={{ padding: "20px 0" }}>
            <CheckCircle2 size={24} color="var(--success)" />
            <p>All sync conflicts have been resolved.</p>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
            {/* 1. Field-level 409 Conflicts */}
            {fieldConflicts.map((mut) => {
              const diffs = mut.conflictData?.conflicting_fields || [];
              const pickedMap = mergeChoices[String(mut.id)] || {};
              return (
                <div key={mut.id} class="field-sheet">
                  <div class="field-sheet-head">
                    <div>
                      <strong>{mut.label || "Ticket Field Conflict"}</strong>
                      <div class="text-muted" style={{ fontSize: "12px" }}>
                        {mut.lastError || "Another user edited the same field while you were offline."}
                      </div>
                    </div>
                    <span class="parts-status-tag tone-requested">409 Conflict</span>
                  </div>

                  {diffs.length > 0 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: "8px", margin: "10px 0" }}>
                      {diffs.map((d) => {
                        const picked = pickedMap[d.field] || "client";
                        return (
                          <div key={d.field} class="conflict-field-row">
                            <div class="text-bold" style={{ fontSize: "12px", marginBottom: "4px" }}>
                              Field: <code>{d.field}</code>
                            </div>
                            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", fontSize: "12px" }}>
                              <label class={`conflict-choice-box${picked === "client" ? " is-picked" : ""}`}>
                                <input
                                  type="radio"
                                  name={`merge-${mut.id}-${d.field}`}
                                  checked={picked === "client"}
                                  onChange={() =>
                                    setMergeChoices((prev) => ({
                                      ...prev,
                                      [String(mut.id)]: { ...(prev[String(mut.id)] || {}), [d.field]: "client" },
                                    }))
                                  }
                                />
                                <div>
                                  <strong>Yours:</strong> {String(d.client ?? "—")}
                                </div>
                              </label>
                              <label class={`conflict-choice-box${picked === "server" ? " is-picked" : ""}`}>
                                <input
                                  type="radio"
                                  name={`merge-${mut.id}-${d.field}`}
                                  checked={picked === "server"}
                                  onChange={() =>
                                    setMergeChoices((prev) => ({
                                      ...prev,
                                      [String(mut.id)]: { ...(prev[String(mut.id)] || {}), [d.field]: "server" },
                                    }))
                                  }
                                />
                                <div>
                                  <strong>Server:</strong> {String(d.server ?? "—")}
                                </div>
                              </label>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  <div class="action-btns" style={{ flexWrap: "wrap", marginTop: "8px" }}>
                    <button
                      type="button"
                      class="btn btn-sm btn-primary"
                      disabled={busyId !== null}
                      onClick={() => void handleResolveFieldConflict(mut, "keep_mine")}
                    >
                      Keep Mine
                    </button>
                    {diffs.length > 0 && (
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={busyId !== null}
                        onClick={() => void handleResolveFieldConflict(mut, "merge")}
                      >
                        <GitMerge size={13} /> Apply Selected Merge
                      </button>
                    )}
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={busyId !== null}
                      onClick={() => void handleResolveFieldConflict(mut, "use_server")}
                    >
                      Use Server
                    </button>
                  </div>
                </div>
              );
            })}

            {/* 2. Offline Ticket Status Sync Conflicts */}
            {statusConflictItems.map(({ job, conflicts }) =>
              conflicts.map((entry) => (
                <div key={entry.id} class="field-sheet">
                  <div class="field-sheet-head">
                    <div>
                      <strong>
                        {job.identifier} · {job.customer_name || "Customer"}
                      </strong>
                      <div class="text-muted" style={{ fontSize: "12px" }}>
                        Current server status: <strong>{job.status_label || job.status}</strong> · Offline attempted:{" "}
                        <strong>{entry.status_label || entry.status_key}</strong>
                      </div>
                      {entry.note && (
                        <div class="text-muted" style={{ fontSize: "12px", marginTop: "2px" }}>
                          Note: {entry.note}
                        </div>
                      )}
                    </div>
                    <span class="parts-status-tag tone-requested">Status Conflict</span>
                  </div>
                  <div class="action-btns" style={{ flexWrap: "wrap", marginTop: "10px" }}>
                    <button
                      type="button"
                      class="btn btn-sm btn-primary"
                      disabled={busyId !== null}
                      onClick={() => void handleResolveStatusConflict(job.id, entry.id, "apply_offline")}
                    >
                      Keep Offline ({entry.status_label || entry.status_key})
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={busyId !== null}
                      onClick={() => void handleResolveStatusConflict(job.id, entry.id, "keep_server")}
                    >
                      Use Server ({job.status_label || job.status})
                    </button>
                  </div>
                </div>
              )),
            )}

            {/* 3. Other failed offline mutations */}
            {failedMutations.map((mut) => (
              <div key={mut.id} class="field-sheet">
                <div class="field-sheet-head">
                  <div>
                    <strong>{mut.label || `${mut.method} ${mut.url}`}</strong>
                    <div class="text-danger" style={{ fontSize: "12px" }}>
                      {mut.lastError || "Sync failed"}
                    </div>
                  </div>
                  <div class="action-btns">
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={busyId !== null}
                      onClick={async () => {
                        setBusyId(`retry:${mut.id}`);
                        try {
                          await retryOfflineMutation(mut.id);
                          await flushOutboxWithBackoff();
                          await refreshAll();
                        } finally {
                          setBusyId(null);
                        }
                      }}
                    >
                      <RefreshCw size={13} /> Retry
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm btn-danger"
                      disabled={busyId !== null}
                      onClick={async () => {
                        setBusyId(`del:${mut.id}`);
                        try {
                          await discardOfflineMutation(mut.id);
                        } finally {
                          setBusyId(null);
                        }
                      }}
                    >
                      <Trash2 size={13} /> Discard
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </PortalModal>
    </>
  );
}
