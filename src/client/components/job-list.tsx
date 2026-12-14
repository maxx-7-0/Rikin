import { useState } from "preact/hooks";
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
import { Plus, Search } from "lucide-preact";

const STATUSES: { value: string; label: string }[] = [
  { value: "", label: "All" },
  { value: "scheduled", label: "Scheduled" },
  { value: "confirmed", label: "Confirmed" },
  { value: "in_progress", label: "In Progress" },
  { value: "completed", label: "Completed" },
  { value: "cancelled", label: "Cancelled" },
];

export function JobList() {
  const {
    jobs, jobsPag, setJobsPage, jobsSearch, setJobsSearch,
    jobsStatusFilter, setJobsStatusFilter, jobsTagFilter, setJobsTagFilter,
    jobsTagMatch, setJobsTagMatch, isAgent, liveDataLoaded,
    navigate, workspace,
  } = useApp();
  const { readOnly } = useConnectivity();
  const [showCreate, setShowCreate] = useState(false);

  const cur = workspace.currency_symbol || "$";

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

  return (
    <div class="page">
      <div class="page-header">
        <h1>Jobs</h1>
        <button class="btn btn-primary" disabled={readOnly} onClick={() => setShowCreate(true)}>
          <Plus size={16} /> New Job
        </button>
      </div>

      <div class="toolbar">
        <div class="search-box">
          <Search size={14} class="search-icon" />
          <input
            type="text"
            placeholder="Search jobs..."
            value={jobsSearch}
            onInput={(e) => setJobsSearch((e.target as HTMLInputElement).value)}
          />
        </div>
        <div class="filter-group">
          {STATUSES.map((s) => (
            <button
              key={s.value}
              class={`filter-btn ${jobsStatusFilter === s.value ? "active" : ""}`}
              onClick={() => setJobsStatusFilter(s.value)}
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>

      <TagFilterBar
        entityType="job"
        selectedTagIds={jobsTagFilter}
        onChangeSelectedTagIds={(ids) => {
          setJobsPage(1);
          setJobsTagFilter(ids);
        }}
        matchMode={jobsTagMatch}
        onChangeMatchMode={setJobsTagMatch}
      />

      {jobs.length === 0 ? (
        <div class="empty-state">
          <p>{jobsSearch || jobsStatusFilter || jobsTagFilter.length > 0 ? "No jobs match these filters." : "Schedule your first service visit."}</p>
          <button
            class="btn"
            onClick={() => {
              if (jobsSearch || jobsStatusFilter || jobsTagFilter.length > 0) {
                setJobsSearch("");
                setJobsStatusFilter("");
                setJobsTagFilter([]);
              } else {
                setShowCreate(true);
              }
            }}
          >
            {jobsSearch || jobsStatusFilter || jobsTagFilter.length > 0 ? "Clear filters" : "Create your first job"}
          </button>
        </div>
      ) : (
        <>
          <div class="table-scroll desktop-only-table">
            <table class="table">
              <thead>
                <tr>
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
                  <JobRow key={job.id} job={job} />
                ))}
              </tbody>
              <tfoot><tr><td colSpan={7}>This page · {jobs.length} jobs</td><td class="text-right tabular-nums">{cur}{jobs.reduce((total, job) => total + job.price, 0).toFixed(2)}</td>{isAgent && <td />}</tr></tfoot>
            </table>
          </div>

          <div class="mobile-card-list">
            {jobs.map((job) => (
              <div key={job.id} class="mobile-record-card" onClick={() => navigate(`/jobs/${job.id}`)}>
                <div class="mobile-record-top">
                  <span class="identifier">{job.identifier}</span>
                  <StatusBadge status={job.status} unassigned={!job.technician_id} />
                </div>
                <div class="mobile-record-title">{job.customer_name || "Customer"}</div>
                <div class="mobile-record-meta">
                  <span>{job.scheduled_date} · {job.scheduled_time}</span>
                  {job.service_type_name && <span> · {job.service_type_name}</span>}
                </div>
                {job.tags && job.tags.length > 0 && (
                  <div style={{ marginTop: "6px" }}>
                    <EntityTagBadges tags={job.tags} />
                  </div>
                )}
                <div class="mobile-record-foot">
                  <span>{job.technician_name || "Unassigned"}</span>
                  <strong class="tabular-nums">{cur}{job.price.toFixed(2)}</strong>
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      <Pagination pag={jobsPag} setPage={setJobsPage} />
      {showCreate && <CreateJob onClose={() => setShowCreate(false)} />}
    </div>
  );
}
