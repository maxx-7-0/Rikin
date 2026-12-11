import { useEffect, useState } from "preact/hooks";
import { api } from "../api";
import { StatusBadge } from "./status-badge";
import { OfflineUnavailable } from "./offline-unavailable";
import { calendarDate } from "../calendar";
import { useApp } from "../context";
import { useConnectivity } from "../hooks/use-connectivity";
import { isOfflineReadUnavailable } from "../offline";
import type { WarrantyAlert } from "../types";
import { Briefcase, Users, CalendarCheck, DollarSign, Clock, CheckCircle, FileText, AlertCircle, ShieldAlert } from "lucide-preact";

function formatWarrantyCountdown(days: number): string {
  if (days < 0) {
    const ago = Math.abs(days);
    return `Expired ${ago}d ago`;
  }
  if (days === 0) return "Expires today";
  return `Expires in ${days}d`;
}

export function Dashboard() {
  const { stats, navigate, jobs, scheduleJobs, liveDataLoaded, workspace } = useApp();
  const { readOnly } = useConnectivity();
  const offlineUnavailable = isOfflineReadUnavailable(liveDataLoaded, readOnly);
  const [warrantyAlerts, setWarrantyAlerts] = useState<WarrantyAlert[]>([]);

  useEffect(() => {
    if (offlineUnavailable || !liveDataLoaded) {
      setWarrantyAlerts([]);
      return;
    }
    let active = true;
    api<{ alerts: WarrantyAlert[] }>("GET", "/api/warranty-alerts?days=60")
      .then((res) => {
        if (active) setWarrantyAlerts(res.alerts || []);
      })
      .catch(() => {
        if (active) setWarrantyAlerts([]);
      });
    return () => {
      active = false;
    };
  }, [offlineUnavailable, liveDataLoaded]);

  const todayStr = calendarDate(new Date());
  const sourceJobs = liveDataLoaded ? jobs : scheduleJobs;
  const todayJobs = sourceJobs.filter((j) => j.scheduled_date === todayStr && j.status !== "cancelled");

  return (
    <div class="page">
      <div class="page-header">
        <h1>Dashboard</h1>
      </div>

      {offlineUnavailable ? (
        <OfflineUnavailable
          title="Dashboard"
          description="Totals, customer counts, and revenue stay off-device. Your saved schedule and job packets are still available."
        />
      ) : (
        <div class="stats-grid">
        <button class="stat-card" onClick={() => navigate("/jobs")}>
          <div class="stat-icon">
            <Briefcase size={20} />
          </div>
          <div class="stat-info">
            <div class="stat-value">{stats.jobs}</div>
            <div class="stat-label">Total Jobs</div>
          </div>
        </button>
        <button class="stat-card" onClick={() => navigate("/customers")}>
          <div class="stat-icon">
            <Users size={20} />
          </div>
          <div class="stat-info">
            <div class="stat-value">{stats.customers}</div>
            <div class="stat-label">Customers</div>
          </div>
        </button>
        <button class="stat-card" onClick={() => navigate("/schedule")}>
          <div class="stat-icon">
            <Clock size={20} />
          </div>
          <div class="stat-info">
            <div class="stat-value">{stats.today_jobs}</div>
            <div class="stat-label">Today's Jobs</div>
          </div>
        </button>
        <div class="stat-card">
          <div class="stat-icon">
            <CalendarCheck size={20} />
          </div>
          <div class="stat-info">
            <div class="stat-value">{stats.upcoming_jobs}</div>
            <div class="stat-label">Upcoming</div>
          </div>
        </div>
        <div class="stat-card">
          <div class="stat-icon">
            <CheckCircle size={20} />
          </div>
          <div class="stat-info">
            <div class="stat-value">{stats.completed_jobs}</div>
            <div class="stat-label">Completed</div>
          </div>
        </div>
        <div class="stat-card">
          <div class="stat-icon">
            <DollarSign size={20} />
          </div>
          <div class="stat-info">
            <div class="stat-value">
              {workspace.currency_symbol || "$"}
              {stats.revenue.toLocaleString()}
            </div>
            <div class="stat-label">Revenue</div>
          </div>
        </div>
        <button class="stat-card" onClick={() => navigate("/invoices")}>
          <div class="stat-icon">
            <FileText size={20} />
          </div>
          <div class="stat-info">
            <div class="stat-value">{stats.invoices_outstanding}</div>
            <div class="stat-label">Outstanding Invoices</div>
          </div>
        </button>
        {stats.invoices_overdue > 0 && (
          <button class="stat-card" onClick={() => navigate("/invoices")}>
            <div class="stat-icon">
              <AlertCircle size={20} />
            </div>
            <div class="stat-info">
              <div class="stat-value">{stats.invoices_overdue}</div>
              <div class="stat-label">Overdue</div>
            </div>
          </button>
        )}
      </div>
      )}

      {todayJobs.length > 0 && (
        <div class="section">
          <h2 class="section-title">Today's Schedule</h2>
          <div class="table-scroll">
            <table class="table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Job</th>
                  <th>Customer</th>
                  <th>Technician</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {todayJobs.map((job) => (
                  <tr key={job.id} class="table-row clickable" onClick={() => navigate(`/jobs/${job.id}`)}>
                    <td class="text-muted mono-num">{job.scheduled_time}</td>
                    <td><span class="identifier">{job.identifier}</span></td>
                    <td>{job.customer_name}</td>
                    <td>
                      {job.technician_name ? (
                        <span class="tech-inline">
                          <span class="tech-dot" style={{ background: job.technician_color || "var(--text-muted)" }} />
                          {job.technician_name}
                        </span>
                      ) : (
                        <span class="text-muted">Unassigned</span>
                      )}
                    </td>
                    <td>
                      <StatusBadge status={job.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {!offlineUnavailable && warrantyAlerts.length > 0 && (
        <section class="section warranty-alerts-section" aria-label="Expiring Equipment Warranties">
          <div class="warranty-alerts-head">
            <div class="warranty-alerts-title">
              <ShieldAlert size={16} />
              <h2 class="section-title" style={{ marginBottom: 0 }}>
                Expiring Equipment Warranties
              </h2>
            </div>
            <span class="text-muted tabular-nums" style={{ fontSize: "12.5px" }}>
              {warrantyAlerts.length} {warrantyAlerts.length === 1 ? "unit" : "units"} within 60 days
            </span>
          </div>

          <div class="warranty-alerts-list">
            {warrantyAlerts.map((alert) => (
              <div key={alert.id} class="warranty-alert-row">
                <div class="warranty-alert-main">
                  <div class="warranty-alert-name">
                    <strong>{alert.name}</strong>
                    {alert.serial_number && (
                      <span class="text-muted mono-num"> · SN {alert.serial_number}</span>
                    )}
                  </div>
                  <div class="warranty-alert-meta">
                    <span>{alert.customer_name}</span>
                    <span> · </span>
                    <span>{alert.site_name}</span>
                    <span> · </span>
                    <span class={`warranty-status-text ${alert.alert_state === "expired" ? "is-expired" : "is-expiring"} tabular-nums`}>
                      {formatWarrantyCountdown(alert.days_remaining)} ({alert.warranty_end})
                    </span>
                  </div>
                </div>
                <div class="warranty-alert-actions">
                  <button type="button" class="btn btn-sm" onClick={() => navigate(`/assets/${alert.id}`)}>
                    Equipment
                  </button>
                  <button type="button" class="btn btn-sm" onClick={() => navigate("/quotes")}>
                    Quotes
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
