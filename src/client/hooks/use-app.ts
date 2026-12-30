import { calendarDate, weekRange } from "../calendar";
import { useState, useCallback, useEffect, useMemo, useRef } from "preact/hooks";
import { api, AUTH_EXPIRED_EVENT, getAuthToken, OfflineError } from "../api";
import { clearCachedSession } from "../offline-auth";
import { loadCachedCustomization, saveCachedCustomization } from "../offline-customization";
import {
  announceOfflineSyncResult,
  applyOutboxToJob,
  applyOutboxToJobs,
  enqueueOfflineMutation,
  enqueueOfflinePhotoMutation,
  flushOutboxWithBackoff,
  isOfflineOutboxSupported,
  isOfflineStorageEnabled,
  listOfflineMutations,
  OFFLINE_SYNC_COMPLETE_EVENT,
  recordLocalMutationId,
  selectOfflinePrefetchIds,
  selectSchedulePrefetchIds,
  subscribeOfflineOutbox,
  type FlushOutboxResult,
  type QueuedMutation,
} from "../offline";
import type { PermissionKey } from "../../shared/permissions";
import {
  canRoleEditField,
  resolveCoreFieldMeta,
  type CustomFieldDefinition,
  type CustomizationBootstrap,
  type EntityType,
  type TagMatchMode,
} from "../../shared/field-rules";
import type {
  Job, Customer, Technician, ServiceType, Material, Invoice, Stats, PaginatedState,
  CustomerLookup, TechnicianLookup, Priority, PhotoCategory, WorkspaceSettings,
  AuthStatusState, PaymentMethod, QuoteRecord, EntityTagBadge,
} from "../types";
import type { AppContextValue } from "../context";

const EMPTY_CUSTOMIZATION: CustomizationBootstrap = {
  coreOverrides: [],
  customFields: [],
  tags: [],
  roles: [],
  updatedAt: "",
};

const DEFAULT_AUTH: AuthStatusState = {
  rbacEnabled: false,
  envAdminConfigured: false,
  needsAdminSetup: true,
  authenticated: false,
  user: null,
};

const DEFAULT_WORKSPACE: WorkspaceSettings = {
  company_name: "Rikin",
  company_tagline: "Field Service Operations",
  support_phone: "",
  support_email: "",
  default_tax_rate: 8.25,
  default_payment_terms_days: 14,
  currency_symbol: "$",
  job_prefix: "JOB",
  invoice_prefix: "INV",
  quote_prefix: "QUO",
  brand_accent_color: "",
  browser_title_suffix: "",
  logo_light_url: null,
  logo_dark_url: null,
  favicon_url: null,
  app_icon_180_url: null,
  app_icon_192_url: null,
  app_icon_512_url: null,
  accounting_enabled: false,
};

export function useAppState(
  isAgent: boolean,
  navigate: (to: string) => void,
  authStatus: AuthStatusState = DEFAULT_AUTH,
  openAuthModal: () => void = () => {},
  openAdminPinModal: () => void = () => {},
): AppContextValue {
  const canAccessApi = isAgent || (authStatus.authenticated && !authStatus.user?.mustChangePassword);
  const [stats, setStats] = useState<Stats>({ jobs: 0, customers: 0, technicians: 0, service_types: 0, today_jobs: 0, upcoming_jobs: 0, completed_jobs: 0, revenue: 0, invoices_outstanding: 0, invoices_overdue: 0 });
  const [workspace, setWorkspace] = useState<WorkspaceSettings>(DEFAULT_WORKSPACE);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [liveDataLoaded, setLiveDataLoaded] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);

  // Customization (core overrides, custom fields, active Admin tags)
  const [customization, setCustomization] = useState<CustomizationBootstrap>(EMPTY_CUSTOMIZATION);

  // Jobs
  const [jobs, setJobs] = useState<Job[]>([]);
  const [jobsPag, setJobsPag] = useState<PaginatedState>({ page: 1, limit: 50, total: 0 });
  const [jobsSearch, setJobsSearch] = useState("");
  const [jobsStatusFilter, setJobsStatusFilter] = useState("");
  const [jobsSlaFilter, setJobsSlaFilter] = useState("");
  const [jobsTagFilter, setJobsTagFilter] = useState<string[]>([]);
  const [jobsTagMatch, setJobsTagMatch] = useState<TagMatchMode>("any");
  const [selectedJob, setSelectedJob] = useState<Job | null>(null);

  // Customers
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [customersPag, setCustomersPag] = useState<PaginatedState>({ page: 1, limit: 50, total: 0 });
  const [customersSearch, setCustomersSearch] = useState("");
  const [customersKindFilter, setCustomersKindFilterState] = useState<"customer" | "billing_payer">("customer");
  const [customersTagFilter, setCustomersTagFilter] = useState<string[]>([]);
  const [customersTagMatch, setCustomersTagMatch] = useState<TagMatchMode>("any");
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [selectedCustomerJobs, setSelectedCustomerJobs] = useState<Job[]>([]);

  // Technicians, Service Types, Materials
  const [technicians, setTechnicians] = useState<Technician[]>([]);
  const [serviceTypes, setServiceTypes] = useState<ServiceType[]>([]);
  const [materials, setMaterials] = useState<Material[]>([]);

  // Invoices
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [invoicesPag, setInvoicesPag] = useState<PaginatedState>({ page: 1, limit: 50, total: 0 });
  const [invoicesStatusFilter, setInvoicesStatusFilter] = useState("");
  const [invoicesBillToFilter, setInvoicesBillToFilterState] = useState<"customer" | "payer" | "all">("customer");
  const [selectedInvoice, setSelectedInvoice] = useState<Invoice | null>(null);

  const setCustomersKindFilter = useCallback((k: "customer" | "billing_payer") => {
    setCustomersKindFilterState(k);
    setCustomersPag((p) => ({ ...p, page: 1 }));
  }, []);

  const setInvoicesBillToFilter = useCallback((v: "customer" | "payer" | "all") => {
    setInvoicesBillToFilterState(v);
    setInvoicesPag((p) => ({ ...p, page: 1 }));
  }, []);

  // Schedule
  const [monday, sunday] = weekRange();
  const [scheduleStart, setScheduleStart] = useState(monday);
  const [scheduleEnd, setScheduleEnd] = useState(sunday);
  const [scheduleJobs, setScheduleJobs] = useState<Job[]>([]);

  // Lookups
  const [customerLookup, setCustomerLookup] = useState<CustomerLookup[]>([]);
  const [technicianLookup, setTechnicianLookup] = useState<TechnicianLookup[]>([]);

  // Offline mutation outbox overlay state
  const [outboxMutations, setOutboxMutations] = useState<QueuedMutation[]>([]);
  const prefetchedJobIdsRef = useRef<Set<string>>(new Set());
  const selectedJobIdRef = useRef<string | null>(null);
  selectedJobIdRef.current = selectedJob?.id ?? null;

  const fieldAssetsPrefetchedRef = useRef(false);

  const prefetchJobPackets = useCallback((ids: string[]) => {
    if (!navigator.onLine || ids.length === 0) return;
    void isOfflineStorageEnabled()
      .then((enabled) => {
        if (!enabled) return;
        const tasks: Array<Promise<unknown>> = [];
        if (!fieldAssetsPrefetchedRef.current) {
          fieldAssetsPrefetchedRef.current = true;
          for (const path of [
            "/api/pricebook",
            "/api/quotes",
            "/api/parts-boxes",
            "/api/part-units",
            "/api/inventory/locations",
          ]) {
            tasks.push(api("GET", path).catch(() => undefined));
          }
        }
        const fresh = ids.filter((id) => !prefetchedJobIdsRef.current.has(id));
        for (const id of fresh) prefetchedJobIdsRef.current.add(id);
        for (const id of fresh) {
          tasks.push(
            api<{ job: Job }>("GET", `/api/jobs/${id}`).catch(() => {
              prefetchedJobIdsRef.current.delete(id);
            }),
          );
        }
        if (tasks.length === 0) return;
        return Promise.allSettled(tasks);
      })
      .catch(() => undefined);
  }, []);

  // ── Fetch helpers ──

  const fetchStats = useCallback(async () => {
    const data = await api<Stats>("GET", "/api/stats");
    setStats(data);
  }, []);

  const fetchWorkspace = useCallback(async () => {
    const data = await api<WorkspaceSettings>("GET", "/api/settings/workspace");
    if (data && data.company_name) setWorkspace(data);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void api<Partial<WorkspaceSettings>>("GET", "/api/branding/public")
      .then((pub) => {
        if (!cancelled && pub && pub.company_name) {
          setWorkspace((prev) => ({ ...prev, ...pub }));
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const normalizeBootstrap = useCallback((raw: CustomizationBootstrap): CustomizationBootstrap => {
    const rawFields = Array.isArray(raw.customFields) ? raw.customFields : [];
    const activeFields = rawFields.filter((f) => f && f.is_active === true);
    const archivedFromMain = rawFields.filter((f) => f && f.is_active === false);
    const archivedExplicit = Array.isArray(raw.archivedCustomFields)
      ? raw.archivedCustomFields.filter((f) => f && f.is_active === false)
      : [];
    const archivedMap = new Map<string, CustomFieldDefinition>();
    for (const f of [...archivedFromMain, ...archivedExplicit]) {
      archivedMap.set(f.id, f);
    }
    return {
      ...raw,
      coreOverrides: Array.isArray(raw.coreOverrides) ? raw.coreOverrides : [],
      customFields: activeFields,
      archivedCustomFields: Array.from(archivedMap.values()),
      tags: Array.isArray(raw.tags) ? raw.tags.filter((t) => t && t.is_active === true) : [],
    };
  }, []);

  const fetchCustomization = useCallback(async () => {
    try {
      const data = await api<CustomizationBootstrap>("GET", "/api/customization/bootstrap");
      if (data && Array.isArray(data.tags)) {
        const normalized = normalizeBootstrap(data);
        setCustomization(normalized);
        void saveCachedCustomization(normalized);
      }
    } catch {
      const cached = await loadCachedCustomization();
      if (cached) setCustomization(normalizeBootstrap(cached));
    }
  }, [normalizeBootstrap]);

  const fetchJobs = useCallback(
    async (
      pag: PaginatedState,
      search: string,
      status: string,
      tagIds: string[] = [],
      tagMatch: TagMatchMode = "any",
      sla: string = "",
    ) => {
      const params = new URLSearchParams({ page: String(pag.page), limit: String(pag.limit) });
      if (search) params.set("search", search);
      if (status) params.set("status", status);
      if (sla) params.set("sla", sla);
      if (tagIds.length > 0) {
        params.set("tag_ids", tagIds.join(","));
        params.set("tag_match", tagMatch);
      }
      const data = await api<{ jobs: Job[]; total: number }>("GET", `/api/jobs?${params}`);
      setJobs(data.jobs);
      setJobsPag((prev) => ({ ...prev, total: data.total }));
      if (pag.page === 1 && !search && !status && !sla && tagIds.length === 0 && navigator.onLine) {
        const today = calendarDate(new Date());
        prefetchJobPackets(selectOfflinePrefetchIds([], data.jobs, today, 30));
      }
    },
    [prefetchJobPackets],
  );

  const fetchCustomers = useCallback(
    async (
      pag: PaginatedState,
      search: string,
      tagIds: string[] = [],
      tagMatch: TagMatchMode = "any",
      customerKind: "customer" | "billing_payer" = "customer",
    ) => {
      const params = new URLSearchParams({ page: String(pag.page), limit: String(pag.limit) });
      if (search) params.set("search", search);
      if (customerKind) params.set("customer_kind", customerKind);
      if (tagIds.length > 0) {
        params.set("tag_ids", tagIds.join(","));
        params.set("tag_match", tagMatch);
      }
      const data = await api<{ customers: Customer[]; total: number }>("GET", `/api/customers?${params}`);
      setCustomers(data.customers);
      setCustomersPag((prev) => ({ ...prev, total: data.total }));
    },
    [],
  );

  const fetchTechnicians = useCallback(async () => {
    const data = await api<{ technicians: Technician[] }>("GET", "/api/technicians");
    setTechnicians(data.technicians);
  }, []);

  const fetchServiceTypes = useCallback(async () => {
    const data = await api<{ service_types: ServiceType[] }>("GET", "/api/service-types");
    setServiceTypes(data.service_types);
  }, []);

  const fetchMaterials = useCallback(async () => {
    const data = await api<{ materials: Material[] }>("GET", "/api/materials");
    setMaterials(data.materials);
  }, []);

  const fetchInvoices = useCallback(
    async (pag: PaginatedState, status: string, billTo: "customer" | "payer" | "all" = "customer") => {
      const params = new URLSearchParams({ page: String(pag.page), limit: String(pag.limit) });
      if (status) params.set("status", status);
      if (billTo) params.set("bill_to_type", billTo);
      const data = await api<{ invoices: Invoice[]; total: number }>("GET", `/api/invoices?${params}`);
      setInvoices(data.invoices);
      setInvoicesPag((prev) => ({ ...prev, total: data.total }));
    },
    [],
  );

  const fetchSchedule = useCallback(async (start: string, end: string) => {
    try {
      const data = await api<{ jobs: Job[] }>("GET", `/api/schedule?start=${start}&end=${end}`);
      setScheduleJobs(data.jobs);
      setScheduleError(null);
      const today = calendarDate(new Date());
      if (today >= start && today <= end && navigator.onLine) {
        prefetchJobPackets(selectSchedulePrefetchIds(data.jobs, today, 20));
      }
    } catch (err) {
      setScheduleError((err as Error).message);
      throw err;
    }
  }, []);

  const fetchLookups = useCallback(async () => {
    const [c, t] = await Promise.allSettled([
      api<{ customers: CustomerLookup[] }>("GET", "/api/customers/all"),
      api<{ technicians: TechnicianLookup[] }>("GET", "/api/technicians/all"),
    ]);
    if (c.status === "fulfilled") setCustomerLookup(c.value.customers);
    if (t.status === "fulfilled") setTechnicianLookup(t.value.technicians);
    if (c.status === "rejected" && t.status === "rejected") throw t.reason;
  }, []);

  const refreshTechnicians = useCallback(async () => {
    await Promise.allSettled([fetchTechnicians(), fetchLookups(), fetchStats()]);
  }, [fetchTechnicians, fetchLookups, fetchStats]);

  const jobsQueryRef = useRef({
    pag: jobsPag,
    search: jobsSearch,
    status: jobsStatusFilter,
    sla: jobsSlaFilter,
    tagIds: jobsTagFilter,
    tagMatch: jobsTagMatch,
  });
  jobsQueryRef.current = {
    pag: jobsPag,
    search: jobsSearch,
    status: jobsStatusFilter,
    sla: jobsSlaFilter,
    tagIds: jobsTagFilter,
    tagMatch: jobsTagMatch,
  };
  const customersQueryRef = useRef({
    pag: customersPag,
    search: customersSearch,
    tagIds: customersTagFilter,
    tagMatch: customersTagMatch,
    kind: customersKindFilter,
  });
  customersQueryRef.current = {
    pag: customersPag,
    search: customersSearch,
    tagIds: customersTagFilter,
    tagMatch: customersTagMatch,
    kind: customersKindFilter,
  };
  const invoicesQueryRef = useRef({ pag: invoicesPag, status: invoicesStatusFilter, billTo: invoicesBillToFilter });
  invoicesQueryRef.current = { pag: invoicesPag, status: invoicesStatusFilter, billTo: invoicesBillToFilter };
  const scheduleRangeRef = useRef({ start: scheduleStart, end: scheduleEnd });
  scheduleRangeRef.current = { start: scheduleStart, end: scheduleEnd };

  // Hydrate cached customization immediately for fast offline-first render
  useEffect(() => {
    if (!canAccessApi) return;
    void loadCachedCustomization().then((cached) => {
      if (cached) {
        const normalized = normalizeBootstrap(cached);
        setCustomization((prev) =>
          prev.tags.length === 0 && prev.customFields.length === 0 && prev.coreOverrides.length === 0
            ? normalized
            : prev,
        );
      }
    });
  }, [canAccessApi, normalizeBootstrap]);

  // Reset payer filters back to pure customer mode whenever the master toggle is OFF
  useEffect(() => {
    if (!workspace.warranty_billing_enabled) {
      setCustomersKindFilterState((prev) => (prev === "customer" ? prev : "customer"));
      setInvoicesBillToFilterState((prev) => (prev === "customer" ? prev : "customer"));
    }
  }, [workspace.warranty_billing_enabled]);

  const loadAll = useCallback(async (showSpinner: boolean): Promise<boolean> => {
    if (!canAccessApi) {
      setLoading(false);
      return false;
    }
    if (showSpinner) setLoading(true);
    try {
      const [scheduleResult, ...liveResults] = await Promise.allSettled([
        fetchSchedule(scheduleRangeRef.current.start, scheduleRangeRef.current.end),
        fetchStats(),
        fetchJobs(
          jobsQueryRef.current.pag,
          jobsQueryRef.current.search,
          jobsQueryRef.current.status,
          jobsQueryRef.current.tagIds,
          jobsQueryRef.current.tagMatch,
          jobsQueryRef.current.sla,
        ),
        fetchCustomers(
          customersQueryRef.current.pag,
          customersQueryRef.current.search,
          customersQueryRef.current.tagIds,
          customersQueryRef.current.tagMatch,
          customersQueryRef.current.kind,
        ),
        fetchTechnicians(),
        fetchServiceTypes(),
        fetchMaterials(),
        fetchInvoices(
          invoicesQueryRef.current.pag,
          invoicesQueryRef.current.status,
          invoicesQueryRef.current.billTo,
        ),
        fetchLookups(),
        fetchWorkspace().catch(() => undefined),
        fetchCustomization().catch(() => undefined),
      ]);
      const anyLiveSucceeded = liveResults.some((r) => r.status === "fulfilled");
      if (anyLiveSucceeded) {
        setLiveDataLoaded(true);
        setError(null);
      }
      const unexpectedError = [scheduleResult, ...liveResults].find(
        (r): r is PromiseRejectedResult =>
          r.status === "rejected" &&
          !(r.reason instanceof OfflineError) &&
          navigator.onLine &&
          !(r.reason && typeof r.reason === "object" && "status" in r.reason && (r.reason as { status: number }).status === 403),
      );
      if (unexpectedError) {
        setError((unexpectedError.reason as Error).message);
      }
      return anyLiveSucceeded;
    } finally {
      if (showSpinner) setLoading(false);
    }
  }, [canAccessApi, fetchSchedule, fetchStats, fetchJobs, fetchCustomers, fetchTechnicians, fetchServiceTypes, fetchMaterials, fetchInvoices, fetchLookups, fetchWorkspace, fetchCustomization]);

  const retryLoad = useCallback(async (): Promise<boolean> => {
    return loadAll(false);
  }, [loadAll]);

  // ── Initial load & reconnect ──

  const didMountJobs = useRef(false);
  const didMountCustomers = useRef(false);
  const didMountInvoices = useRef(false);
  const didMountSchedule = useRef(false);

  const refreshAfterSync = useCallback(async () => {
    await loadAll(false);
    const openId = selectedJobIdRef.current;
    if (openId) {
      const detail = await api<{ job: Job }>("GET", `/api/jobs/${openId}`).catch(() => null);
      if (detail) setSelectedJob(detail.job);
    }
  }, [loadAll]);

  const flushAndRefresh = useCallback(async () => {
    if (!canAccessApi || !isOfflineOutboxSupported() || !navigator.onLine) return false;
    try {
      const res = await flushOutboxWithBackoff({
        getToken: getAuthToken,
        onAuthExpired: async () => {
          await clearCachedSession();
          if (typeof window !== "undefined") {
            window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
          }
        },
      });
      announceOfflineSyncResult(res);
      if (res.synced > 0) {
        await refreshAfterSync();
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }, [canAccessApi, refreshAfterSync]);

  useEffect(() => {
    if (!canAccessApi) return;
    let active = true;
    const reloadOutbox = () => {
      void listOfflineMutations()
        .then((items) => {
          if (active) setOutboxMutations(items);
        })
        .catch(() => {
          if (active) setOutboxMutations([]);
        });
    };
    const onSyncComplete = (ev: Event) => {
      if (!active) return;
      const detail = (ev as CustomEvent<FlushOutboxResult>).detail;
      if (detail && detail.synced > 0) {
        void refreshAfterSync();
      }
    };
    const unsub = subscribeOfflineOutbox(reloadOutbox);
    reloadOutbox();
    void loadAll(true).then(() => {
      if (navigator.onLine) void flushAndRefresh();
    });
    const onOnline = () => {
      void flushAndRefresh().then((didRefresh) => {
        if (!didRefresh) void loadAll(false);
      });
    };
    window.addEventListener("online", onOnline);
    window.addEventListener(OFFLINE_SYNC_COMPLETE_EVENT, onSyncComplete);
    return () => {
      active = false;
      unsub();
      window.removeEventListener("online", onOnline);
      window.removeEventListener(OFFLINE_SYNC_COMPLETE_EVENT, onSyncComplete);
    };
  }, [canAccessApi, authStatus.user?.userId, loadAll, flushAndRefresh, refreshAfterSync]);

  useEffect(() => {
    if (!canAccessApi) return;
    if (!didMountJobs.current) { didMountJobs.current = true; return; }
    fetchJobs(jobsPag, jobsSearch, jobsStatusFilter, jobsTagFilter, jobsTagMatch, jobsSlaFilter).catch((err) => setError((err as Error).message));
  }, [canAccessApi, jobsPag.page, jobsSearch, jobsStatusFilter, jobsSlaFilter, jobsTagFilter, jobsTagMatch]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!canAccessApi) return;
    if (!didMountCustomers.current) { didMountCustomers.current = true; return; }
    fetchCustomers(customersPag, customersSearch, customersTagFilter, customersTagMatch, customersKindFilter).catch((err) => setError((err as Error).message));
  }, [canAccessApi, customersPag.page, customersSearch, customersTagFilter, customersTagMatch, customersKindFilter]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!canAccessApi) return;
    if (!didMountInvoices.current) { didMountInvoices.current = true; return; }
    fetchInvoices(invoicesPag, invoicesStatusFilter, invoicesBillToFilter).catch((err) => setError((err as Error).message));
  }, [canAccessApi, invoicesPag.page, invoicesStatusFilter, invoicesBillToFilter]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!canAccessApi) return;
    if (!didMountSchedule.current) { didMountSchedule.current = true; return; }
    fetchSchedule(scheduleStart, scheduleEnd).catch((err) => setError((err as Error).message));
  }, [canAccessApi, scheduleStart, scheduleEnd]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Jobs CRUD ──

  const setJobsPage = useCallback((page: number) => setJobsPag((p) => ({ ...p, page })), []);

  const addJob = useCallback(async (data: {
    customer_id: string; asset_id?: string | null; technician_id?: string | null; helper_technician_ids?: string[];
    service_type_id?: string | null; template_id?: string | null;
    scheduled_date: string; scheduled_time?: string; duration?: number; price?: number;
    address?: string; lat?: number | null; lng?: number | null; place_id?: string;
    notes?: string; dispatch_notes?: string | null; priority?: Priority; is_recurring?: number; recurrence_interval?: string;
    attachment_id?: string | null;
    billing_mode?: string;
    payer_id?: string | null;
    warranty_claim_number?: string;
    approval_number?: string;
    dispatch_source?: string;
    custom_fields?: Record<string, unknown>;
    tag_ids?: string[];
  }) => {
    const job = await api<Job>("POST", "/api/jobs", data);
    try {
      await Promise.all([
        fetchJobs(jobsPag, jobsSearch, jobsStatusFilter, jobsTagFilter, jobsTagMatch, jobsSlaFilter),
        fetchStats(),
        fetchSchedule(scheduleStart, scheduleEnd),
      ]);
    } catch {
      setError(`Job ${job.identifier} was created, but some lists could not refresh. Reload to update them.`);
    }
    return job;
  }, [jobsPag, jobsSearch, jobsStatusFilter, jobsSlaFilter, jobsTagFilter, jobsTagMatch, scheduleStart, scheduleEnd, fetchJobs, fetchStats, fetchSchedule]);

  const refreshJobs = useCallback(async () => {
    await Promise.all([
      fetchJobs(jobsPag, jobsSearch, jobsStatusFilter, jobsTagFilter, jobsTagMatch, jobsSlaFilter),
      fetchStats(),
      fetchSchedule(scheduleStart, scheduleEnd),
    ]);
  }, [jobsPag, jobsSearch, jobsStatusFilter, jobsSlaFilter, jobsTagFilter, jobsTagMatch, scheduleStart, scheduleEnd, fetchJobs, fetchStats, fetchSchedule]);

  const effectiveJobs = useMemo(
    () => applyOutboxToJobs(jobs, outboxMutations, technicianLookup, customization.tags),
    [jobs, outboxMutations, technicianLookup, customization.tags],
  );

  const effectiveScheduleJobs = useMemo(
    () => applyOutboxToJobs(scheduleJobs, outboxMutations, technicianLookup, customization.tags),
    [scheduleJobs, outboxMutations, technicianLookup, customization.tags],
  );

  const effectiveSelectedJob = useMemo(
    () =>
      selectedJob
        ? applyOutboxToJob(selectedJob, outboxMutations, {
            technicians: technicianLookup,
            materials,
            tags: customization.tags,
          })
        : null,
    [selectedJob, outboxMutations, technicianLookup, materials, customization.tags],
  );

  const enqueueIfOffline = useCallback(
    async (
      input: {
        method: "POST" | "PUT" | "PATCH" | "DELETE";
        url: string;
        body?: unknown;
        entityKey: string;
        label: string;
      },
      onlineWrite: () => Promise<void>,
      onlineRefresh: () => Promise<void>,
    ) => {
      if (!navigator.onLine && isOfflineOutboxSupported()) {
        await enqueueOfflineMutation(input);
        return;
      }
      try {
        await onlineWrite();
      } catch (err) {
        if (err instanceof OfflineError && err.kind === "write" && isOfflineOutboxSupported()) {
          await enqueueOfflineMutation(input);
          return;
        }
        throw err;
      }
      // Write already succeeded on the server; never re-enqueue if a follow-up GET fails.
      await onlineRefresh().catch(() => undefined);
    },
    [],
  );

  const updateJob = useCallback(async (id: string, data: Partial<Job>) => {
    const queueableKeys = new Set([
      "status",
      "technician_id",
      "en_route_at",
      "started_at",
      "completed_at",
      "completion_notes",
      "custom_fields",
    ]);
    const canQueue = Object.keys(data).every((k) => queueableKeys.has(k));
    const refresh = async () => {
      await fetchJobs(jobsPag, jobsSearch, jobsStatusFilter, jobsTagFilter, jobsTagMatch, jobsSlaFilter);
      if (selectedJobIdRef.current === id) {
        const res = await api<{ job: Job }>("GET", `/api/jobs/${id}`);
        setSelectedJob(res.job);
      }
      await Promise.all([fetchStats(), fetchSchedule(scheduleStart, scheduleEnd)]);
    };
    if (!canQueue) {
      await api("PUT", `/api/jobs/${id}`, data);
      await refresh();
      return;
    }
    const baseJob =
      (selectedJob && selectedJob.id === id ? selectedJob : null) ||
      jobs.find((j) => j.id === id) ||
      scheduleJobs.find((j) => j.id === id) ||
      null;
    const queuedPayload: Record<string, unknown> = {
      ...data,
      ...(baseJob?.updated_at ? { base_updated_at: baseJob.updated_at } : {}),
      ...(baseJob && "notes" in data ? { base_notes: baseJob.notes ?? "" } : {}),
      ...(baseJob && "completion_notes" in data ? { base_completion_notes: baseJob.completion_notes ?? "" } : {}),
      offline_edited_at: new Date().toISOString(),
    };
    const label = data.status
      ? `Set job status to ${data.status.replaceAll("_", " ")}`
      : "custom_fields" in data
        ? "Save custom fields"
        : "completion_notes" in data
          ? "Save completion notes"
          : "technician_id" in data
            ? "Update assigned technician"
            : "Update job";
    await enqueueIfOffline(
      { method: "PUT", url: `/api/jobs/${id}`, body: queuedPayload, entityKey: `job:${id}`, label },
      () => api("PUT", `/api/jobs/${id}`, data).then(() => undefined),
      refresh,
    );
  }, [enqueueIfOffline, jobs, scheduleJobs, jobsPag, jobsSearch, jobsStatusFilter, jobsSlaFilter, jobsTagFilter, jobsTagMatch, selectedJob, scheduleStart, scheduleEnd, fetchJobs, fetchStats, fetchSchedule]);

  const deleteJob = useCallback(async (id: string) => {
    await api("DELETE", `/api/jobs/${id}`);
    if (selectedJob && selectedJob.id === id) { setSelectedJob(null); navigate("/jobs"); }
    await fetchJobs(jobsPag, jobsSearch, jobsStatusFilter, jobsTagFilter, jobsTagMatch, jobsSlaFilter);
    await Promise.all([fetchStats(), fetchSchedule(scheduleStart, scheduleEnd)]);
  }, [jobsPag, jobsSearch, jobsStatusFilter, jobsSlaFilter, jobsTagFilter, jobsTagMatch, selectedJob, scheduleStart, scheduleEnd, navigate, fetchJobs, fetchStats, fetchSchedule]);

  const selectJob = useCallback(async (id: string | null) => {
    if (id === null) { setSelectedJob(null); return; }
    setSelectedJob(null);
    const res = await api<{ job: Job }>("GET", `/api/jobs/${id}`);
    setSelectedJob(res.job);
  }, []);

  const addJobNote = useCallback(async (jobId: string, content: string) => {
    const clientMutationId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `note-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const occurredAt = new Date().toISOString();
    recordLocalMutationId(clientMutationId);
    const body = { content, client_mutation_id: clientMutationId, occurred_at: occurredAt };
    await enqueueIfOffline(
      { method: "POST", url: `/api/tickets/${jobId}/notes`, body, entityKey: `job:${jobId}`, label: "Add job note" },
      () => api("POST", `/api/tickets/${jobId}/notes`, body).then(() => undefined),
      async () => {
        const res = await api<{ job: Job }>("GET", `/api/jobs/${jobId}`);
        setSelectedJob(res.job);
      },
    );
  }, [enqueueIfOffline]);

  const deleteJobNote = useCallback(async (noteId: string) => {
    await api("DELETE", `/api/notes/${noteId}`);
    if (selectedJob) {
      const res = await api<{ job: Job }>("GET", `/api/jobs/${selectedJob.id}`);
      setSelectedJob(res.job);
    }
  }, [selectedJob]);

  // ── Checklist ──

  const addChecklistItem = useCallback(async (jobId: string, label: string) => {
    await enqueueIfOffline(
      { method: "POST", url: `/api/jobs/${jobId}/checklist`, body: { label }, entityKey: `job:${jobId}`, label: `Add checklist item: ${label}` },
      () => api("POST", `/api/jobs/${jobId}/checklist`, { label }).then(() => undefined),
      async () => {
        const res = await api<{ job: Job }>("GET", `/api/jobs/${jobId}`);
        setSelectedJob(res.job);
      },
    );
  }, [enqueueIfOffline]);

  const toggleChecklistItem = useCallback(async (itemId: string) => {
    if (itemId.startsWith("offline-")) return;
    const job = effectiveSelectedJob;
    const item = job?.checklist?.find((it) => it.id === itemId);
    const nextChecked = item ? (item.checked ? 0 : 1) : undefined;
    const body = nextChecked !== undefined ? { checked: nextChecked } : undefined;
    await enqueueIfOffline(
      {
        method: "PUT",
        url: `/api/checklist/${itemId}`,
        ...(body ? { body } : {}),
        entityKey: job ? `job:${job.id}` : `checklist:${itemId}`,
        label: item ? `${nextChecked ? "Check" : "Uncheck"} "${item.label}"` : "Toggle checklist item",
      },
      () => api("PUT", `/api/checklist/${itemId}`, body).then(() => undefined),
      async () => {
        if (selectedJob) {
          const res = await api<{ job: Job }>("GET", `/api/jobs/${selectedJob.id}`);
          setSelectedJob(res.job);
        }
      },
    );
  }, [enqueueIfOffline, effectiveSelectedJob, selectedJob]);

  const deleteChecklistItem = useCallback(async (itemId: string) => {
    await api("DELETE", `/api/checklist/${itemId}`);
    if (selectedJob) {
      const res = await api<{ job: Job }>("GET", `/api/jobs/${selectedJob.id}`);
      setSelectedJob(res.job);
    }
  }, [selectedJob]);

  // ── Job Materials ──

  const addJobMaterial = useCallback(async (jobId: string, materialId: string, quantity: number) => {
    const matName = materials.find((m) => m.id === materialId)?.name || "material";
    await enqueueIfOffline(
      {
        method: "POST",
        url: `/api/jobs/${jobId}/materials`,
        body: { material_id: materialId, quantity },
        entityKey: `job:${jobId}`,
        label: `Add ${quantity} x ${matName}`,
      },
      () => api("POST", `/api/jobs/${jobId}/materials`, { material_id: materialId, quantity }).then(() => undefined),
      async () => {
        const res = await api<{ job: Job }>("GET", `/api/jobs/${jobId}`);
        setSelectedJob(res.job);
      },
    );
  }, [enqueueIfOffline, materials]);

  const deleteJobMaterial = useCallback(async (id: string) => {
    await api("DELETE", `/api/job-materials/${id}`);
    if (selectedJob) {
      const res = await api<{ job: Job }>("GET", `/api/jobs/${selectedJob.id}`);
      setSelectedJob(res.job);
    }
  }, [selectedJob]);

  // ── Job Photos (Offline-First Queue) ──

  const addJobPhoto = useCallback(async (
    jobId: string,
    payload: {
      data_url: string;
      blob?: Blob;
      mime_type?: string;
      category: PhotoCategory;
      caption?: string;
      asset_id?: string | null;
      width?: number;
      height?: number;
    },
  ) => {
    const clientMutationId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `photo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const occurredAt = new Date().toISOString();
    recordLocalMutationId(clientMutationId);

    const refreshIfSelected = async () => {
      if (selectedJobIdRef.current === jobId) {
        const res = await api<{ job: Job }>("GET", `/api/jobs/${jobId}`);
        setSelectedJob(res.job);
      }
    };

    const queueBinaryPhoto = async (blob: Blob) => {
      await enqueueOfflinePhotoMutation({
        url: `/api/tickets/${jobId}/photos`,
        blob,
        photoMeta: {
          category: payload.category,
          caption: payload.caption || "",
          asset_id: payload.asset_id || null,
          width: payload.width,
          height: payload.height,
          mime_type: payload.mime_type || blob.type || "image/jpeg",
          preview_data_url: payload.data_url,
          occurred_at: occurredAt,
        },
        entityKey: `job:${jobId}`,
        label: `Upload ${payload.category.replace("_", " ")} photo`,
        idempotencyKey: clientMutationId,
      });
    };

    if (payload.blob) {
      if (!navigator.onLine && isOfflineOutboxSupported()) {
        await queueBinaryPhoto(payload.blob);
        return;
      }
      try {
        const form = new FormData();
        const mime = payload.mime_type || payload.blob.type || "image/jpeg";
        const ext = mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : "jpg";
        form.append("file", payload.blob, `photo-${Date.now()}.${ext}`);
        form.append("category", payload.category);
        if (payload.caption) form.append("caption", payload.caption);
        if (payload.asset_id) form.append("asset_id", payload.asset_id);
        if (payload.width) form.append("width", String(payload.width));
        if (payload.height) form.append("height", String(payload.height));
        form.append("client_mutation_id", clientMutationId);
        form.append("occurred_at", occurredAt);

        const token = getAuthToken();
        const headers: Record<string, string> = {};
        if (token) headers.Authorization = `Bearer ${token}`;

        const res = await fetch(`/api/tickets/${jobId}/photos`, {
          method: "POST",
          credentials: "include",
          headers,
          body: form,
        });
        if (res.status === 401) {
          window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
          throw new Error("Session expired. Please sign in again.");
        }
        if (!res.ok) {
          const errBody = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
          throw new Error((errBody as { error?: string }).error || `Photo upload failed (${res.status})`);
        }
        await refreshIfSelected().catch(() => undefined);
        return;
      } catch (err) {
        const isNetwork = err instanceof TypeError || err instanceof OfflineError || !navigator.onLine;
        if (isNetwork && isOfflineOutboxSupported()) {
          await queueBinaryPhoto(payload.blob);
          return;
        }
        throw err;
      }
    }

    const jsonBody = {
      ...payload,
      client_mutation_id: clientMutationId,
      occurred_at: occurredAt,
    };
    await enqueueIfOffline(
      {
        method: "POST",
        url: `/api/tickets/${jobId}/photos`,
        body: jsonBody,
        entityKey: `job:${jobId}`,
        label: `Upload ${payload.category.replace("_", " ")} photo`,
      },
      () => api("POST", `/api/tickets/${jobId}/photos`, jsonBody).then(() => undefined),
      refreshIfSelected,
    );
  }, [enqueueIfOffline]);

  const deleteJobPhoto = useCallback(async (photoId: string) => {
    if (photoId.startsWith("offline-")) return;
    await api("DELETE", `/api/photos/${photoId}`);
    if (selectedJob) {
      const res = await api<{ job: Job }>("GET", `/api/jobs/${selectedJob.id}`);
      setSelectedJob(res.job);
    }
  }, [selectedJob]);

  // ── Customer Signature Capture (Offline-First Queue) ──

  const saveJobSignature = useCallback(async (
    jobId: string,
    payload: { signer_name: string; signature_data: string; signed_at?: string },
  ) => {
    const clientMutationId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `sig-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const occurredAt = payload.signed_at || new Date().toISOString();
    recordLocalMutationId(clientMutationId);
    const body = {
      ...payload,
      signed_at: occurredAt,
      client_mutation_id: clientMutationId,
      occurred_at: occurredAt,
    };
    await enqueueIfOffline(
      {
        method: "POST",
        url: `/api/tickets/${jobId}/signatures`,
        body,
        entityKey: `job:${jobId}`,
        label: `Customer signature (${payload.signer_name})`,
      },
      () => api("POST", `/api/tickets/${jobId}/signatures`, body).then(() => undefined),
      async () => {
        if (selectedJobIdRef.current === jobId) {
          const res = await api<{ job: Job }>("GET", `/api/jobs/${jobId}`);
          setSelectedJob(res.job);
        }
      },
    );
  }, [enqueueIfOffline]);

  const clearJobSignature = useCallback(async (jobId: string) => {
    await api("DELETE", `/api/jobs/${jobId}/signature`);
    if (selectedJobIdRef.current === jobId) {
      const res = await api<{ job: Job }>("GET", `/api/jobs/${jobId}`);
      setSelectedJob(res.job);
    }
  }, []);

  // ── Serialized Box / P-xxxx Unit Usage & Quoting (Offline-First Queue) ──

  const confirmPartsBoxTechOffline = useCallback(
    async (
      boxId: string,
      payload: { items: Array<{ item_id: string; qty_used: number; qty_unused: number }>; notes?: string },
      jobId?: string | null,
    ): Promise<boolean> => {
      let queued = false;
      const entityKey = jobId ? `job:${jobId}` : `box:${boxId}`;
      const runQueue = async () => {
        await enqueueOfflineMutation({
          method: "POST",
          url: `/api/parts-boxes/${boxId}/tech-confirm`,
          body: payload,
          entityKey,
          label: "Confirm Parts Box used/unused units",
        });
        queued = true;
      };
      if (!navigator.onLine && isOfflineOutboxSupported()) {
        await runQueue();
        return true;
      }
      try {
        await api("POST", `/api/parts-boxes/${boxId}/tech-confirm`, payload);
        if (selectedJobIdRef.current && (selectedJobIdRef.current === jobId || !jobId)) {
          const res = await api<{ job: Job }>("GET", `/api/jobs/${selectedJobIdRef.current}`).catch(() => null);
          if (res?.job) setSelectedJob(res.job);
        }
        await fetchMaterials().catch(() => undefined);
      } catch (err) {
        if (err instanceof OfflineError && err.kind === "write" && isOfflineOutboxSupported()) {
          await runQueue();
          return true;
        }
        throw err;
      }
      return queued;
    },
    [fetchMaterials],
  );

  const usePartUnitOffline = useCallback(
    async (
      unitId: string,
      payload: { job_id: string; asset_id?: string | null; material_id?: string; unit_code?: string },
    ): Promise<boolean> => {
      const runQueue = async () => {
        await enqueueOfflineMutation({
          method: "POST",
          url: `/api/part-units/${unitId}/use`,
          body: payload,
          entityKey: `job:${payload.job_id}`,
          label: `Use unit ${payload.unit_code || unitId}`,
        });
      };
      if (!navigator.onLine && isOfflineOutboxSupported()) {
        await runQueue();
        return true;
      }
      try {
        await api("POST", `/api/part-units/${unitId}/use`, {
          job_id: payload.job_id,
          asset_id: payload.asset_id ?? null,
        });
        if (selectedJobIdRef.current === payload.job_id) {
          const res = await api<{ job: Job }>("GET", `/api/jobs/${payload.job_id}`).catch(() => null);
          if (res?.job) setSelectedJob(res.job);
        }
        await fetchMaterials().catch(() => undefined);
      } catch (err) {
        if (err instanceof OfflineError && err.kind === "write" && isOfflineOutboxSupported()) {
          await runQueue();
          return true;
        }
        throw err;
      }
      return false;
    },
    [fetchMaterials],
  );

  const saveQuoteOffline = useCallback(
    async (input: {
      quoteId?: string;
      payload: {
        customer_id: string;
        job_id?: string | null;
        asset_id?: string | null;
        title: string;
        tax_rate: number;
        notes?: string;
        options: unknown[];
      };
    }): Promise<{ offlineQueued: boolean; quote?: QuoteRecord; portal_url?: string }> => {
      const isEdit = Boolean(input.quoteId);
      const method = isEdit ? "PUT" : "POST";
      const url = isEdit ? `/api/quotes/${input.quoteId}` : "/api/quotes";
      const queueWrite = async () => {
        await enqueueOfflineMutation({
          method,
          url,
          body: input.payload,
          entityKey: isEdit ? `quote:${input.quoteId}` : `quote:new:${Date.now()}`,
          label: `${isEdit ? "Update" : "Create"} estimate: ${input.payload.title}`,
        });
        return { offlineQueued: true };
      };
      if (!navigator.onLine && isOfflineOutboxSupported()) {
        return queueWrite();
      }
      try {
        const res = await api<{ quote: QuoteRecord; portal_url: string }>(method, url, input.payload);
        return { offlineQueued: false, quote: res.quote, portal_url: res.portal_url };
      } catch (err) {
        if (err instanceof OfflineError && err.kind === "write" && isOfflineOutboxSupported()) {
          return queueWrite();
        }
        throw err;
      }
    },
    [],
  );

  // ── Invoice from job ──

  const createInvoiceFromJob = useCallback(async (jobId: string) => {
    await api("POST", `/api/jobs/${jobId}/invoice`);
    await fetchInvoices(invoicesPag, invoicesStatusFilter, invoicesBillToFilter);
    await fetchStats();
    navigate("/invoices");
  }, [invoicesPag, invoicesStatusFilter, invoicesBillToFilter, navigate, fetchInvoices, fetchStats]);

  // ── Customers CRUD ──

  const setCustomersPage = useCallback((page: number) => setCustomersPag((p) => ({ ...p, page })), []);

  const addCustomer = useCallback(async (data: Partial<Customer> & { tag_ids?: string[] }) => {
    const created = await api<Customer>("POST", "/api/customers", data);
    await fetchCustomers(customersPag, customersSearch, customersTagFilter, customersTagMatch, customersKindFilter);
    await Promise.all([fetchStats(), fetchLookups()]);
    return created;
  }, [customersPag, customersSearch, customersTagFilter, customersTagMatch, customersKindFilter, fetchCustomers, fetchStats, fetchLookups]);

  const updateCustomer = useCallback(async (id: string, data: Partial<Customer>) => {
    await api("PUT", `/api/customers/${id}`, data);
    await fetchCustomers(customersPag, customersSearch, customersTagFilter, customersTagMatch, customersKindFilter);
    await fetchLookups();
    if (selectedCustomer && selectedCustomer.id === id) {
      const res = await api<{ customer: Customer; jobs: Job[] }>("GET", `/api/customers/${id}`);
      setSelectedCustomer(res.customer);
      setSelectedCustomerJobs(res.jobs);
    }
    if (selectedJobIdRef.current && selectedJob?.customer_id === id) {
      const jobRes = await api<{ job: Job }>("GET", `/api/jobs/${selectedJobIdRef.current}`);
      setSelectedJob(jobRes.job);
    }
    await Promise.all([
      fetchJobs(jobsPag, jobsSearch, jobsStatusFilter, jobsTagFilter, jobsTagMatch),
      fetchSchedule(scheduleStart, scheduleEnd),
    ]).catch(() => undefined);
  }, [customersPag, customersSearch, customersTagFilter, customersTagMatch, customersKindFilter, selectedCustomer, selectedJob?.customer_id, jobsPag, jobsSearch, jobsStatusFilter, jobsTagFilter, jobsTagMatch, scheduleStart, scheduleEnd, fetchCustomers, fetchLookups, fetchJobs, fetchSchedule]);

  const deleteCustomer = useCallback(async (id: string) => {
    await api("DELETE", `/api/customers/${id}`);
    if (selectedCustomer && selectedCustomer.id === id) {
      setSelectedCustomer(null);
      setSelectedCustomerJobs([]);
      navigate("/customers");
    }
    await fetchCustomers(customersPag, customersSearch, customersTagFilter, customersTagMatch, customersKindFilter);
    await Promise.all([fetchStats(), fetchLookups()]);
  }, [customersPag, customersSearch, customersTagFilter, customersTagMatch, customersKindFilter, selectedCustomer, navigate, fetchCustomers, fetchStats, fetchLookups]);

  const selectCustomer = useCallback(async (id: string | null) => {
    if (id === null) { setSelectedCustomer(null); setSelectedCustomerJobs([]); return; }
    const res = await api<{ customer: Customer; jobs: Job[] }>("GET", `/api/customers/${id}`);
    setSelectedCustomer(res.customer);
    setSelectedCustomerJobs(res.jobs);
  }, []);

  // ── Technicians CRUD ──

  const addTechnician = useCallback(async (data: Partial<Technician>) => {
    await api("POST", "/api/technicians", data);
    await fetchTechnicians();
    await Promise.all([fetchStats(), fetchLookups()]);
  }, [fetchTechnicians, fetchStats, fetchLookups]);

  const updateTechnician = useCallback(async (id: string, data: Partial<Technician>) => {
    await api("PUT", `/api/technicians/${id}`, data);
    await fetchTechnicians();
    await fetchLookups();
  }, [fetchTechnicians, fetchLookups]);

  const deleteTechnician = useCallback(async (id: string) => {
    await api("DELETE", `/api/technicians/${id}`);
    await fetchTechnicians();
    await Promise.all([fetchStats(), fetchLookups()]);
  }, [fetchTechnicians, fetchStats, fetchLookups]);

  // ── Service Types CRUD ──

  const addServiceType = useCallback(async (data: Partial<ServiceType>) => {
    await api("POST", "/api/service-types", data);
    await fetchServiceTypes();
    await fetchStats();
  }, [fetchServiceTypes, fetchStats]);

  const updateServiceType = useCallback(async (id: string, data: Partial<ServiceType>) => {
    await api("PUT", `/api/service-types/${id}`, data);
    await fetchServiceTypes();
  }, [fetchServiceTypes]);

  const deleteServiceType = useCallback(async (id: string) => {
    await api("DELETE", `/api/service-types/${id}`);
    await fetchServiceTypes();
    await fetchStats();
  }, [fetchServiceTypes, fetchStats]);

  const addServiceTypeChecklistItem = useCallback(async (serviceTypeId: string, label: string) => {
    await api("POST", `/api/service-types/${serviceTypeId}/checklist`, { label });
    await fetchServiceTypes();
  }, [fetchServiceTypes]);

  const deleteServiceTypeChecklistItem = useCallback(async (serviceTypeId: string, itemId: string) => {
    await api("DELETE", `/api/service-types/${serviceTypeId}/checklist/${itemId}`);
    await fetchServiceTypes();
  }, [fetchServiceTypes]);

  // ── Materials CRUD ──

  const addMaterial = useCallback(async (data: Partial<Material> & { tag_ids?: string[] }) => {
    await api("POST", "/api/materials", data);
    await fetchMaterials();
  }, [fetchMaterials]);

  const updateMaterial = useCallback(async (id: string, data: Partial<Material>) => {
    await api("PUT", `/api/materials/${id}`, data);
    await fetchMaterials();
  }, [fetchMaterials]);

  const deleteMaterial = useCallback(async (id: string) => {
    await api("DELETE", `/api/materials/${id}`);
    await fetchMaterials();
  }, [fetchMaterials]);

  // ── Invoices CRUD ──

  const setInvoicesPage = useCallback((page: number) => setInvoicesPag((p) => ({ ...p, page })), []);

  const addInvoice = useCallback(async (data: { customer_id: string; job_id?: string | null; tax_rate?: number; notes?: string; due_date?: string; lines?: { description: string; quantity: number; unit_price: number }[] }) => {
    const created = await api<Invoice>("POST", "/api/invoices", { ...data, lines: data.lines ?? [] });
    await fetchInvoices(invoicesPag, invoicesStatusFilter, invoicesBillToFilter);
    await fetchStats();
    return created || null;
  }, [invoicesPag, invoicesStatusFilter, invoicesBillToFilter, fetchInvoices, fetchStats]);

  const updateInvoice = useCallback(async (id: string, data: Partial<Invoice>) => {
    await api("PUT", `/api/invoices/${id}`, data);
    await fetchInvoices(invoicesPag, invoicesStatusFilter, invoicesBillToFilter);
    if (selectedInvoice && selectedInvoice.id === id) {
      const res = await api<{ invoice: Invoice }>("GET", `/api/invoices/${id}`);
      setSelectedInvoice(res.invoice);
    }
    await fetchStats();
  }, [invoicesPag, invoicesStatusFilter, invoicesBillToFilter, selectedInvoice, fetchInvoices, fetchStats]);

  const deleteInvoice = useCallback(async (id: string, options?: { unlinkUsedParts?: boolean; skipApi?: boolean }) => {
    if (!options?.skipApi) {
      const qs = options?.unlinkUsedParts ? "?unlink_used_parts=true" : "";
      await api("DELETE", `/api/invoices/${id}${qs}`);
    }
    if (selectedInvoice && selectedInvoice.id === id) { setSelectedInvoice(null); navigate("/invoices"); }
    await fetchInvoices(invoicesPag, invoicesStatusFilter, invoicesBillToFilter);
    await fetchStats();
  }, [invoicesPag, invoicesStatusFilter, invoicesBillToFilter, selectedInvoice, navigate, fetchInvoices, fetchStats]);

  const selectInvoice = useCallback(async (id: string | null) => {
    if (id === null) { setSelectedInvoice(null); return; }
    const res = await api<{ invoice: Invoice }>("GET", `/api/invoices/${id}`);
    setSelectedInvoice(res.invoice);
  }, []);

  const addInvoicePayment = useCallback(async (
    invoiceId: string,
    payload: { amount: number; method: PaymentMethod; reference?: string; notes?: string; paid_date?: string },
  ) => {
    await api("POST", `/api/invoices/${invoiceId}/payments`, payload);
    await fetchInvoices(invoicesPag, invoicesStatusFilter, invoicesBillToFilter);
    if (selectedInvoice && selectedInvoice.id === invoiceId) {
      const res = await api<{ invoice: Invoice }>("GET", `/api/invoices/${invoiceId}`);
      setSelectedInvoice(res.invoice);
    }
    await fetchStats();
  }, [invoicesPag, invoicesStatusFilter, invoicesBillToFilter, selectedInvoice, fetchInvoices, fetchStats]);

  const deleteInvoicePayment = useCallback(async (invoiceId: string, paymentId: string) => {
    await api("DELETE", `/api/invoice-payments/${paymentId}`);
    await fetchInvoices(invoicesPag, invoicesStatusFilter, invoicesBillToFilter);
    if (selectedInvoice && selectedInvoice.id === invoiceId) {
      const res = await api<{ invoice: Invoice }>("GET", `/api/invoices/${invoiceId}`);
      setSelectedInvoice(res.invoice);
    }
    await fetchStats();
  }, [invoicesPag, invoicesStatusFilter, invoicesBillToFilter, selectedInvoice, fetchInvoices, fetchStats]);

  // ── Schedule ──

  const setScheduleRange = useCallback((start: string, end: string) => {
    setScheduleStart(start);
    setScheduleEnd(end);
  }, []);

  const hasPermission = useCallback(
    (key: PermissionKey): boolean => {
      if (isAgent) return true;
      return authStatus.user?.effectivePermissions?.[key] === true;
    },
    [isAgent, authStatus.user?.effectivePermissions],
  );

  const canAdminDelete = hasPermission("action.jobs.delete");

  const fieldPermissionBypass = isAgent || !authStatus.rbacEnabled;

  const getCoreFieldMeta = useCallback(
    (entityType: EntityType, fieldKey: string) =>
      resolveCoreFieldMeta(entityType, fieldKey, customization.coreOverrides, {
        roleId: authStatus.user?.roleId,
        isSystemAdmin: authStatus.user?.isSystemAdmin,
        bypass: fieldPermissionBypass,
        roles: customization.roles,
      }),
    [customization.coreOverrides, customization.roles, authStatus.user?.roleId, authStatus.user?.isSystemAdmin, fieldPermissionBypass],
  );

  const canEditCoreField = useCallback(
    (entityType: EntityType, fieldKey: string) => getCoreFieldMeta(entityType, fieldKey).can_edit,
    [getCoreFieldMeta],
  );

  const canEditCustomField = useCallback(
    (entityType: EntityType, fieldKey: string) => {
      const def = customization.customFields.find(
        (f) => f.entity_type === entityType && f.field_key === fieldKey && f.is_active,
      );
      if (!def) return true;
      return canRoleEditField({
        editableRoleIds: def.editable_role_ids,
        roleId: authStatus.user?.roleId,
        isSystemAdmin: authStatus.user?.isSystemAdmin,
        bypass: fieldPermissionBypass,
      });
    },
    [customization.customFields, authStatus.user?.roleId, authStatus.user?.isSystemAdmin, fieldPermissionBypass],
  );

  const getCustomFields = useCallback(
    (entityType: EntityType) =>
      customization.customFields
        .filter((f) => f.entity_type === entityType && f.is_active === true)
        .sort((a, b) => a.sort_order - b.sort_order),
    [customization.customFields],
  );

  const getArchivedCustomFields = useCallback(
    (entityType: EntityType) =>
      (customization.archivedCustomFields || [])
        .filter((f) => f.entity_type === entityType && f.is_active === false)
        .sort((a, b) => a.sort_order - b.sort_order),
    [customization.archivedCustomFields],
  );

  const getAllowedTags = useCallback(
    (entityType: EntityType) =>
      customization.tags
        .filter((t) => t.is_active && t.allowed_entities.includes(entityType))
        .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name)),
    [customization.tags],
  );

  const syncEntityAfterTagMutation = useCallback(
    async (entityType: EntityType, entityId: string) => {
      if (entityType === "job") {
        if (selectedJobIdRef.current === entityId) {
          const res = await api<{ job: Job }>("GET", `/api/jobs/${entityId}`).catch(() => null);
          if (res?.job) setSelectedJob(res.job);
        }
        await fetchJobs(
          jobsQueryRef.current.pag,
          jobsQueryRef.current.search,
          jobsQueryRef.current.status,
          jobsQueryRef.current.tagIds,
          jobsQueryRef.current.tagMatch,
          jobsQueryRef.current.sla,
        ).catch(() => undefined);
      } else if (entityType === "customer") {
        if (selectedCustomer && selectedCustomer.id === entityId) {
          const res = await api<{ customer: Customer; jobs: Job[] }>("GET", `/api/customers/${entityId}`).catch(() => null);
          if (res) {
            setSelectedCustomer(res.customer);
            setSelectedCustomerJobs(res.jobs);
          }
        }
        await fetchCustomers(
          customersQueryRef.current.pag,
          customersQueryRef.current.search,
          customersQueryRef.current.tagIds,
          customersQueryRef.current.tagMatch,
        ).catch(() => undefined);
      } else if (entityType === "inventory") {
        await fetchMaterials().catch(() => undefined);
      }
    },
    [fetchJobs, fetchCustomers, fetchMaterials, selectedCustomer],
  );

  const assignEntityTag = useCallback(
    async (
      entityType: EntityType,
      entityId: string,
      tag: EntityTagBadge,
    ): Promise<{ tags: EntityTagBadge[]; offlineQueued: boolean }> => {
      const url = `/api/entities/${entityType}/${entityId}/tags`;
      const queueWrite = async () => {
        await enqueueOfflineMutation({
          method: "POST",
          url,
          body: { tag_id: tag.id },
          entityKey: `${entityType}:${entityId}`,
          label: `Assign tag "${tag.name}"`,
        });
        return { tags: [tag], offlineQueued: true };
      };
      if (!navigator.onLine && isOfflineOutboxSupported()) {
        return queueWrite();
      }
      try {
        const res = await api<{ tags: EntityTagBadge[] }>("POST", url, { tag_id: tag.id });
        await syncEntityAfterTagMutation(entityType, entityId);
        return { tags: res.tags || [], offlineQueued: false };
      } catch (err) {
        if (err instanceof OfflineError && err.kind === "write" && isOfflineOutboxSupported()) {
          return queueWrite();
        }
        throw err;
      }
    },
    [syncEntityAfterTagMutation],
  );

  const removeEntityTag = useCallback(
    async (
      entityType: EntityType,
      entityId: string,
      tagId: string,
    ): Promise<{ tags?: EntityTagBadge[]; offlineQueued: boolean }> => {
      const url = `/api/entities/${entityType}/${entityId}/tags/${encodeURIComponent(tagId)}`;
      const queueWrite = async () => {
        await enqueueOfflineMutation({
          method: "DELETE",
          url,
          entityKey: `${entityType}:${entityId}`,
          label: "Remove tag",
        });
        return { offlineQueued: true };
      };
      if (!navigator.onLine && isOfflineOutboxSupported()) {
        return queueWrite();
      }
      try {
        const res = await api<{ tags?: EntityTagBadge[] }>("DELETE", url);
        await syncEntityAfterTagMutation(entityType, entityId);
        return { tags: res.tags, offlineQueued: false };
      } catch (err) {
        if (err instanceof OfflineError && err.kind === "write" && isOfflineOutboxSupported()) {
          return queueWrite();
        }
        throw err;
      }
    },
    [syncEntityAfterTagMutation],
  );

  return {
    navigate, isAgent, stats, workspace, refreshWorkspace: fetchWorkspace,
    authStatus, hasPermission, canAdminDelete, openAuthModal, openAdminPinModal,
    customization, refreshCustomization: fetchCustomization,
    getCoreFieldMeta, canEditCoreField, canEditCustomField, getCustomFields, getArchivedCustomFields, getAllowedTags, assignEntityTag, removeEntityTag,
    jobs: effectiveJobs, jobsPag, setJobsPage, jobsSearch, setJobsSearch, jobsStatusFilter, setJobsStatusFilter,
    jobsSlaFilter, setJobsSlaFilter,
    jobsTagFilter, setJobsTagFilter, jobsTagMatch, setJobsTagMatch, refreshJobs,
    addJob, updateJob, deleteJob,
    selectedJob: effectiveSelectedJob, selectJob, addJobNote, deleteJobNote,
    addChecklistItem, toggleChecklistItem, deleteChecklistItem,
    addJobMaterial, deleteJobMaterial, addJobPhoto, deleteJobPhoto,
    saveJobSignature, clearJobSignature, createInvoiceFromJob,
    customers, customersPag, setCustomersPage, customersSearch, setCustomersSearch,
    customersKindFilter, setCustomersKindFilter,
    customersTagFilter, setCustomersTagFilter, customersTagMatch, setCustomersTagMatch,
    addCustomer, updateCustomer, deleteCustomer,
    selectedCustomer, selectedCustomerJobs, selectCustomer,
    technicians, refreshTechnicians, addTechnician, updateTechnician, deleteTechnician,
    serviceTypes, addServiceType, updateServiceType, deleteServiceType,
    addServiceTypeChecklistItem, deleteServiceTypeChecklistItem,
    materials, refreshMaterials: fetchMaterials, addMaterial, updateMaterial, deleteMaterial,
    invoices, invoicesPag, setInvoicesPage, invoicesStatusFilter, setInvoicesStatusFilter,
    invoicesBillToFilter, setInvoicesBillToFilter,
    selectedInvoice, selectInvoice, addInvoice, updateInvoice, deleteInvoice,
    addInvoicePayment, deleteInvoicePayment,
    scheduleJobs: effectiveScheduleJobs, scheduleStart, scheduleEnd, setScheduleRange,
    customerLookup, technicianLookup,
    outboxMutations, flushOutbox: flushAndRefresh, confirmPartsBoxTechOffline, usePartUnitOffline, saveQuoteOffline,
    loading, liveDataLoaded, scheduleError, retryLoad, refresh: retryLoad, refreshAll: retryLoad, error, setError,
  };
}
