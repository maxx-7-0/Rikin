import { useEffect, useMemo, useState } from "preact/hooks";
import { api } from "../api";
import { useApp } from "../context";
import { useConnectivity } from "../hooks/use-connectivity";
import { isOfflineReadUnavailable } from "../offline";
import { JobRow } from "./job-row";
import { CreateJob } from "./create-job";
import { OfflineUnavailable } from "./offline-unavailable";
import { Pagination } from "./pagination";
import { StatusBadge } from "./status-badge";
import { TagFilterBar } from "./tag-filter-bar";
import { EntityTagBadges } from "./entity-tags-picker";
import type { JobStatus, Priority, SavedJobFilterView } from "../types";
import { AlertTriangle, Bookmark, Check, Plus, Search, X } from "lucide-preact";

const STATUSES: { value: string; label: string }[] = [
  { value: "", label: "All" },
  { value: "scheduled", label: "Scheduled" },
  { value: "confirmed", label: "Confirmed" },
  { value: "en_route", label: "En Route" },
  { value: "in_progress", label: "In Progress" },
  { value: "parts_pending", label: "Parts Pending" },
  { value: "completed", label: "Completed" },
  { value: "cancelled", label: "Cancelled" },
];

export function JobList() {
  const {
    jobs, jobsPag, setJobsPage, jobsSearch, setJobsSearch,
    jobsStatusFilter, setJobsStatusFilter, jobsSlaFilter, setJobsSlaFilter,
    jobsTagFilter, setJobsTagFilter,
    jobsTagMatch, setJobsTagMatch, isAgent, liveDataLoaded,
    technicianLookup, hasPermission, canEditCoreField, getAllowedTags,
    refreshJobs, setError, navigate, workspace,
  } = useApp();
  const { readOnly } = useConnectivity();
  const [showCreate, setShowCreate] = useState(false);

  // Saved Filter Views
  const [savedViews, setSavedViews] = useState<SavedJobFilterView[]>([]);
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [showSaveView, setShowSaveView] = useState(false);
  const [newViewName, setNewViewName] = useState("");
  const [savingView, setSavingView] = useState(false);

  // Bulk Job Selection & Actions
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkTechId, setBulkTechId] = useState("");
  const [bulkStatus, setBulkStatus] = useState<JobStatus>("confirmed");
  const [bulkPriority, setBulkPriority] = useState<Priority>("high");
  const [bulkTagId, setBulkTagId] = useState("");
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkNotice, setBulkNotice] = useState<string | null>(null);

  const cur = workspace.currency_symbol || "$";
  const canAssignDispatch = hasPermission("action.jobs.assign_dispatch");
  const canEditJobs = hasPermission("action.jobs.create_edit");
  const canAssignTags = hasPermission("action.tags.assign");
  const canEditPriority = canEditCoreField("job", "priority");
  const jobTags = useMemo(() => getAllowedTags("job"), [getAllowedTags]);

  useEffect(() => {
    if (readOnly) return;
    let active = true;
    void api<{ views: SavedJobFilterView[] }>("GET", "/api/saved-views")
      .then((res) => {
        if (active) setSavedViews(res.views || []);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [readOnly]);

  const visibleSelectedIds = useMemo(
    () => selectedIds.filter((id) => jobs.some((j) => j.id === id)),
    [selectedIds, jobs],
  );
  const allOnPageSelected = jobs.length > 0 && visibleSelectedIds.length === jobs.length;

  const toggleSelectOne = (jobId: string) => {
    setSelectedIds((prev) => (prev.includes(jobId) ? prev.filter((id) => id !== jobId) : [...prev, jobId]));
  };

  const toggleSelectAllOnPage = () => {
    if (allOnPageSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(jobs.map((j) => j.id));
    }
  };

  const applySavedView = (view: SavedJobFilterView | null) => {
    setJobsPage(1);
    setSelectedIds([]);
    if (!view) {
      setActiveViewId(null);
      setJobsSearch("");
      setJobsStatusFilter("");
      setJobsSlaFilter("");
      setJobsTagFilter([]);
      setJobsTagMatch("any");
      return;
    }
    setActiveViewId(view.id);
    setJobsSearch(view.filters.search || "");
    setJobsStatusFilter(view.filters.status || "");
    setJobsSlaFilter(view.filters.sla || "");
    setJobsTagFilter(view.filters.tag_ids || []);
    setJobsTagMatch(view.filters.tag_match || "any");
  };

  const handleCreateSavedView = async (e: Event) => {
    e.preventDefault();
    if (!newViewName.trim() || savingView) return;
    setSavingView(true);
    try {
      const res = await api<{ view: SavedJobFilterView }>("POST", "/api/saved-views", {
        name: newViewName.trim(),
        filters: {
          search: jobsSearch || undefined,
          status: jobsStatusFilter || undefined,
          sla: jobsSlaFilter || undefined,
          tag_ids: jobsTagFilter.length > 0 ? jobsTagFilter : undefined,
          tag_match: jobsTagFilter.length > 0 ? jobsTagMatch : undefined,
        },
      });
      setSavedViews((prev) => [res.view, ...prev]);
      setActiveViewId(res.view.id);
      setNewViewName("");
      setShowSaveView(false);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingView(false);
    }
  };

  const handleDeleteSavedView = async (viewId: string) => {
    try {
      await api("DELETE", `/api/saved-views/${viewId}`);
      setSavedViews((prev) => prev.filter((v) => v.id !== viewId));
      if (activeViewId === viewId) setActiveViewId(null);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const runBulkAction = async (
    action: "assign_technician" | "set_status" | "set_priority" | "add_tag" | "remove_tag",
  ) => {
    if (visibleSelectedIds.length === 0 || bulkBusy || readOnly) return;
    setBulkBusy(true);
    setBulkNotice(null);
    try {
      const payload: Record<string, unknown> = {
        job_ids: visibleSelectedIds,
        action,
      };
      if (action === "assign_technician") payload.technician_id = bulkTechId || null;
      if (action === "set_status") payload.status = bulkStatus;
      if (action === "set_priority") payload.priority = bulkPriority;
      if (action === "add_tag" || action === "remove_tag") {
        if (!bulkTagId) {
          setError("Select a tag first.");
          return;
        }
        payload.tag_id = bulkTagId;
      }

      const res = await api<{ ok: boolean; updated_count: number; skipped_count: number }>(
        "POST",
        "/api/jobs/bulk",
        payload,
      );
      setSelectedIds([]);
      setBulkNotice(
        `Updated ${res.updated_count} job${res.updated_count === 1 ? "" : "s"}${
          res.skipped_count > 0 ? ` (${res.skipped_count} unchanged)` : ""
        }.`,
      );
      await refreshJobs();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBulkBusy(false);
    }
  };

  if (isOfflineReadUnavailable(liveDataLoaded || jobs.length > 0, readOnly)) {
    return (
      <div class="page">
        <div class="page-header">
          <h1>Jobs</h1>
        </div>
        <OfflineUnavailable
          title="Jobs"
          description="No saved jobs are on this device yet. Open the app once while connected to save your jobs for offline use."
        />
      </div>
    );
  }

  const hasFilters = Boolean(jobsSearch || jobsStatusFilter || jobsSlaFilter || jobsTagFilter.length > 0);

  return (
    <div class="page">
      <div class="page-header">
        <h1>Jobs</h1>
        <button class="btn btn-primary" disabled={readOnly} onClick={() => setShowCreate(true)}>
          <Plus size={16} /> New Job
        </button>
      </div>

      {/* Saved Filter Views */}
      <div class="saved-views-bar">
        <button
          type="button"
          class={`saved-view-chip${!activeViewId && !hasFilters ? " active" : ""}`}
          onClick={() => applySavedView(null)}
        >
          All Jobs
        </button>
        {savedViews.map((view) => (
          <div key={view.id} class={`saved-view-chip-wrap${activeViewId === view.id ? " active" : ""}`}>
            <button
              type="button"
              class={`saved-view-chip${activeViewId === view.id ? " active" : ""}`}
              onClick={() => applySavedView(view)}
            >
              <Bookmark size={12} />
              <span>{view.name}</span>
            </button>
            {!readOnly && (
              <button
                type="button"
                class="saved-view-del"
                title={`Delete "${view.name}"`}
                aria-label={`Delete view ${view.name}`}
                onClick={() => void handleDeleteSavedView(view.id)}
              >
                <X size={11} />
              </button>
            )}
          </div>
        ))}
        {!readOnly && !showSaveView && (
          <button
            type="button"
            class="saved-view-add-btn"
            onClick={() => setShowSaveView(true)}
            title="Save current search and filters as a quick view"
          >
            <Plus size={12} /> Save View
          </button>
        )}
        {showSaveView && (
          <form class="saved-view-form" onSubmit={(e) => void handleCreateSavedView(e)}>
            <input
              type="text"
              value={newViewName}
              maxLength={60}
              placeholder="View name (e.g. Overdue)"
              autoFocus
              onInput={(e) => setNewViewName((e.target as HTMLInputElement).value)}
            />
            <button type="submit" class="btn btn-sm btn-primary" disabled={savingView || !newViewName.trim()}>
              <Check size={12} /> Save
            </button>
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => {
                setShowSaveView(false);
                setNewViewName("");
              }}
            >
              Cancel
            </button>
          </form>
        )}
        {bulkNotice && (
          <span class="saved-views-notice">
            {bulkNotice}
            <button type="button" class="btn-icon" aria-label="Dismiss notice" onClick={() => setBulkNotice(null)}>
              <X size={12} />
            </button>
          </span>
        )}
      </div>

      <div class="toolbar">
        <div class="search-box">
          <Search size={14} class="search-icon" />
          <input
            type="text"
            placeholder="Search jobs..."
            value={jobsSearch}
            onInput={(e) => {
              setActiveViewId(null);
              setJobsSearch((e.target as HTMLInputElement).value);
            }}
          />
        </div>
        <div class="filter-group">
          {STATUSES.map((s) => (
            <button
              key={s.value}
              class={`filter-btn ${jobsStatusFilter === s.value ? "active" : ""}`}
              onClick={() => {
                setActiveViewId(null);
                setJobsPage(1);
                setJobsStatusFilter(s.value);
              }}
            >
              {s.label}
            </button>
          ))}
          <button
            type="button"
            class={`filter-btn ${jobsSlaFilter === "overdue" ? "active" : ""}`}
            onClick={() => {
              setActiveViewId(null);
              setJobsPage(1);
              setJobsSlaFilter(jobsSlaFilter === "overdue" ? "" : "overdue");
            }}
            title="Show open jobs whose scheduled window or parts hold exceeded SLA"
          >
            <AlertTriangle size={12} style={{ verticalAlign: "-1px", marginRight: 4 }} />
            Overdue SLA
          </button>
        </div>
      </div>

      <TagFilterBar
        entityType="job"
        selectedTagIds={jobsTagFilter}
        onChangeSelectedTagIds={(ids) => {
          setActiveViewId(null);
          setJobsPage(1);
          setJobsTagFilter(ids);
        }}
        matchMode={jobsTagMatch}
        onChangeMatchMode={(mode) => {
          setActiveViewId(null);
          setJobsTagMatch(mode);
        }}
      />

      {jobs.length === 0 ? (
        <div class="empty-state">
          <p>{hasFilters ? "No jobs match these filters." : "Schedule your first service visit."}</p>
          <button
            class="btn"
            onClick={() => {
              if (hasFilters) {
                applySavedView(null);
              } else {
                setShowCreate(true);
              }
            }}
          >
            {hasFilters ? "Clear filters" : "Create your first job"}
          </button>
        </div>
      ) : (
        <>
          <div class="table-scroll desktop-only-table">
            <table class="table">
              <thead>
                <tr>
                  <th class="col-checkbox">
                    <input
                      type="checkbox"
                      checked={allOnPageSelected}
                      onChange={toggleSelectAllOnPage}
                      aria-label="Select all jobs on page"
                    />
                  </th>
                  <th>ID</th>
                  <th>Date</th>
                  <th>Time</th>
                  <th>Customer</th>
                  <th>Service</th>
                  <th>Technician</th>
                  <th>Status</th>
                  <th class="text-right">Price</th>
                  {isAgent && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {jobs.map((job) => (
                  <JobRow
                    key={job.id}
                    job={job}
                    selected={visibleSelectedIds.includes(job.id)}
                    onToggleSelect={toggleSelectOne}
                  />
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={8}>This page · {jobs.length} jobs</td>
                  <td class="text-right tabular-nums">{cur}{jobs.reduce((total, job) => total + job.price, 0).toFixed(2)}</td>
                  {isAgent && <td />}
                </tr>
              </tfoot>
            </table>
          </div>

          <div class="mobile-card-list">
            {jobs.map((job) => {
              const isSelected = visibleSelectedIds.includes(job.id);
              const helpers = job.helper_technicians || [];
              return (
                <div
                  key={job.id}
                  class={`mobile-record-card${isSelected ? " is-selected-row" : ""}`}
                  onClick={() => navigate(`/jobs/${job.id}`)}
                >
                  <div class="mobile-record-top">
                    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                      <input
                        type="checkbox"
                        checked={isSelected}
                        aria-label={`Select ${job.identifier}`}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => toggleSelectOne(job.id)}
                      />
                      <span class="identifier">{job.identifier}</span>
                    </div>
                    <StatusBadge status={job.status} unassigned={!job.technician_id} />
                  </div>
                  <div class="mobile-record-title">{job.customer_name || "Customer"}</div>
                  <div class="mobile-record-meta">
                    <span>{job.scheduled_date} · {job.scheduled_time}</span>
                    {job.service_type_name && <span> · {job.service_type_name}</span>}
                    {job.sla_warning?.level === "overdue" && (
                      <span class="op-inline-cue is-overdue"> · Overdue SLA</span>
                    )}
                    {job.repeat_repair_job && (
                      <span class="op-inline-cue is-repeat"> · Repeat 30d</span>
                    )}
                  </div>
                  {job.tags && job.tags.length > 0 && (
                    <div style={{ marginTop: "6px" }}>
                      <EntityTagBadges tags={job.tags} />
                    </div>
                  )}
                  <div class="mobile-record-foot">
                    <span>
                      {job.technician_name || "Unassigned"}
                      {helpers.length > 0 ? ` (+${helpers.length})` : ""}
                    </span>
                    <strong class="tabular-nums">{cur}{job.price.toFixed(2)}</strong>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {visibleSelectedIds.length > 0 && !readOnly && (
        <div class="bulk-action-bar" role="region" aria-label="Bulk job actions">
          <div class="bulk-action-count tabular-nums">
            <strong>{visibleSelectedIds.length}</strong> job{visibleSelectedIds.length === 1 ? "" : "s"} selected
          </div>

          {canAssignDispatch && (
            <div class="bulk-action-group">
              <select
                aria-label="Bulk assign technician"
                value={bulkTechId}
                onChange={(e) => setBulkTechId((e.target as HTMLSelectElement).value)}
              >
                <option value="">Unassigned</option>
                {technicianLookup.map((t) => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
              <button
                type="button"
                class="btn btn-sm"
                disabled={bulkBusy}
                onClick={() => void runBulkAction("assign_technician")}
              >
                Assign
              </button>
            </div>
          )}

          {canEditJobs && (
            <>
              <div class="bulk-action-group">
                <select
                  aria-label="Bulk set status"
                  value={bulkStatus}
                  onChange={(e) => setBulkStatus((e.target as HTMLSelectElement).value as JobStatus)}
                >
                  <option value="scheduled">Scheduled</option>
                  <option value="confirmed">Confirmed</option>
                  <option value="en_route">En Route</option>
                  <option value="in_progress">In Progress</option>
                  <option value="parts_pending">Parts Pending</option>
                  <option value="completed">Completed</option>
                  <option value="cancelled">Cancelled</option>
                </select>
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={bulkBusy}
                  onClick={() => void runBulkAction("set_status")}
                >
                  Set Status
                </button>
              </div>

              <div class="bulk-action-group">
                <select
                  aria-label="Bulk set priority"
                  value={bulkPriority}
                  disabled={!canEditPriority}
                  title={!canEditPriority ? "Priority is read-only for your role" : undefined}
                  onChange={(e) => setBulkPriority((e.target as HTMLSelectElement).value as Priority)}
                >
                  <option value="low">Low</option>
                  <option value="normal">Normal</option>
                  <option value="high">High</option>
                  <option value="urgent">Urgent</option>
                </select>
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={bulkBusy || !canEditPriority}
                  title={!canEditPriority ? "Priority is read-only for your role" : undefined}
                  onClick={() => void runBulkAction("set_priority")}
                >
                  Set Priority
                </button>
              </div>
            </>
          )}

          {canAssignTags && jobTags.length > 0 && (
            <div class="bulk-action-group">
              <select
                aria-label="Bulk tag selector"
                value={bulkTagId}
                onChange={(e) => setBulkTagId((e.target as HTMLSelectElement).value)}
              >
                <option value="">Choose tag…</option>
                {jobTags.map((t) => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
              <button
                type="button"
                class="btn btn-sm"
                disabled={bulkBusy || !bulkTagId}
                onClick={() => void runBulkAction("add_tag")}
              >
                + Tag
              </button>
              <button
                type="button"
                class="btn btn-sm"
                disabled={bulkBusy || !bulkTagId}
                onClick={() => void runBulkAction("remove_tag")}
              >
                − Tag
              </button>
            </div>
          )}

          <button type="button" class="btn btn-sm" onClick={() => setSelectedIds([])}>
            Clear
          </button>
        </div>
      )}

      <Pagination pag={jobsPag} setPage={setJobsPage} />
      {showCreate && <CreateJob onClose={() => setShowCreate(false)} />}
    </div>
  );
}
