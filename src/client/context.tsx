import { createContext } from "preact";
import { useContext } from "preact/hooks";
import type { PermissionKey } from "../shared/permissions";
import type {
  Job, Customer, Technician, ServiceType, Material, Invoice, Stats, PaginatedState,
  CustomerLookup, TechnicianLookup, Priority, PhotoCategory, WorkspaceSettings,
  AuthStatusState, PaymentMethod, QuoteRecord,
  CustomizationBootstrap, EntityType, ResolvedCoreFieldMeta, CustomFieldDefinition,
  TagDefinition, EntityTagBadge, TagMatchMode,
} from "./types";
import type { QueuedMutation } from "./offline";

export interface AppContextValue {
  navigate: (to: string) => void;
  isAgent: boolean;
  stats: Stats;
  workspace: WorkspaceSettings;
  refreshWorkspace: () => Promise<void>;
  authStatus: AuthStatusState;
  hasPermission: (key: PermissionKey) => boolean;
  canAdminDelete: boolean;
  openAuthModal: () => void;
  openAdminPinModal: () => void;

  // Dynamic Fields & Admin Tags Customization
  customization: CustomizationBootstrap;
  refreshCustomization: () => Promise<void>;
  getCoreFieldMeta: (entityType: EntityType, fieldKey: string) => ResolvedCoreFieldMeta;
  canEditCoreField: (entityType: EntityType, fieldKey: string) => boolean;
  canEditCustomField: (entityType: EntityType, fieldKey: string) => boolean;
  getCustomFields: (entityType: EntityType) => CustomFieldDefinition[];
  getArchivedCustomFields: (entityType: EntityType) => CustomFieldDefinition[];
  getAllowedTags: (entityType: EntityType) => TagDefinition[];
  assignEntityTag: (entityType: EntityType, entityId: string, tag: EntityTagBadge) => Promise<{ tags: EntityTagBadge[]; offlineQueued: boolean }>;
  removeEntityTag: (entityType: EntityType, entityId: string, tagId: string) => Promise<{ tags?: EntityTagBadge[]; offlineQueued: boolean }>;

  // Jobs
  jobs: Job[];
  jobsPag: PaginatedState;
  setJobsPage: (page: number) => void;
  jobsSearch: string;
  setJobsSearch: (s: string) => void;
  jobsStatusFilter: string;
  setJobsStatusFilter: (s: string) => void;
  jobsSlaFilter: string;
  setJobsSlaFilter: (s: string) => void;
  jobsTagFilter: string[];
  setJobsTagFilter: (ids: string[]) => void;
  jobsTagMatch: TagMatchMode;
  setJobsTagMatch: (mode: TagMatchMode) => void;
  refreshJobs: () => Promise<void>;
  addJob: (data: {
    customer_id: string;
    asset_id?: string | null;
    technician_id?: string | null;
    helper_technician_ids?: string[];
    service_type_id?: string | null;
    template_id?: string | null;
    scheduled_date: string;
    scheduled_time?: string;
    duration?: number;
    price?: number;
    address?: string;
    lat?: number | null;
    lng?: number | null;
    place_id?: string;
    notes?: string;
    dispatch_notes?: string | null;
    priority?: Priority;
    is_recurring?: number;
    recurrence_interval?: string;
    attachment_id?: string | null;
    billing_mode?: string;
    payer_id?: string | null;
    warranty_claim_number?: string;
    approval_number?: string;
    dispatch_source?: string;
    custom_fields?: Record<string, unknown>;
    tag_ids?: string[];
  }) => Promise<Job>;
  updateJob: (id: string, data: Partial<Job>) => Promise<void>;
  deleteJob: (id: string) => Promise<void>;

  // Job detail
  selectedJob: Job | null;
  selectJob: (id: string | null) => Promise<void>;
  addJobNote: (jobId: string, content: string) => Promise<void>;
  deleteJobNote: (noteId: string) => Promise<void>;
  addChecklistItem: (jobId: string, label: string) => Promise<void>;
  toggleChecklistItem: (itemId: string) => Promise<void>;
  deleteChecklistItem: (itemId: string) => Promise<void>;
  addJobMaterial: (jobId: string, materialId: string, quantity: number) => Promise<void>;
  deleteJobMaterial: (id: string) => Promise<void>;
  addJobPhoto: (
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
  ) => Promise<void>;
  deleteJobPhoto: (photoId: string) => Promise<void>;
  saveJobSignature: (
    jobId: string,
    payload: { signer_name: string; signature_data: string; signed_at?: string },
  ) => Promise<void>;
  clearJobSignature: (jobId: string) => Promise<void>;
  createInvoiceFromJob: (jobId: string) => Promise<void>;

  // Customers
  customers: Customer[];
  customersPag: PaginatedState;
  setCustomersPage: (page: number) => void;
  customersSearch: string;
  setCustomersSearch: (s: string) => void;
  customersKindFilter: "customer" | "billing_payer";
  setCustomersKindFilter: (k: "customer" | "billing_payer") => void;
  customersTagFilter: string[];
  setCustomersTagFilter: (ids: string[]) => void;
  customersTagMatch: TagMatchMode;
  setCustomersTagMatch: (mode: TagMatchMode) => void;
  addCustomer: (data: Partial<Customer> & { tag_ids?: string[] }) => Promise<Customer>;
  updateCustomer: (id: string, data: Partial<Customer>) => Promise<void>;
  deleteCustomer: (id: string) => Promise<void>;
  selectedCustomer: Customer | null;
  selectedCustomerJobs: Job[];
  selectCustomer: (id: string | null) => Promise<void>;

  // Technicians
  technicians: Technician[];
  refreshTechnicians: () => Promise<void>;
  addTechnician: (data: Partial<Technician>) => Promise<void>;
  updateTechnician: (id: string, data: Partial<Technician>) => Promise<void>;
  deleteTechnician: (id: string) => Promise<void>;

  // Service Types
  serviceTypes: ServiceType[];
  addServiceType: (data: Partial<ServiceType>) => Promise<void>;
  updateServiceType: (id: string, data: Partial<ServiceType>) => Promise<void>;
  deleteServiceType: (id: string) => Promise<void>;
  addServiceTypeChecklistItem: (serviceTypeId: string, label: string) => Promise<void>;
  deleteServiceTypeChecklistItem: (serviceTypeId: string, itemId: string) => Promise<void>;

  // Materials
  materials: Material[];
  refreshMaterials: () => Promise<void>;
  addMaterial: (data: Partial<Material> & { tag_ids?: string[] }) => Promise<void>;
  updateMaterial: (id: string, data: Partial<Material>) => Promise<void>;
  deleteMaterial: (id: string) => Promise<void>;

  // Invoices
  invoices: Invoice[];
  invoicesPag: PaginatedState;
  setInvoicesPage: (page: number) => void;
  invoicesStatusFilter: string;
  setInvoicesStatusFilter: (s: string) => void;
  invoicesBillToFilter: "customer" | "payer" | "all";
  setInvoicesBillToFilter: (v: "customer" | "payer" | "all") => void;
  selectedInvoice: Invoice | null;
  selectInvoice: (id: string | null) => Promise<void>;
  addInvoice: (data: { customer_id: string; job_id?: string | null; tax_rate?: number; notes?: string; due_date?: string; lines?: { description: string; quantity: number; unit_price: number }[] }) => Promise<Invoice | null>;
  updateInvoice: (id: string, data: Partial<Invoice>) => Promise<void>;
  deleteInvoice: (id: string, options?: { unlinkUsedParts?: boolean; skipApi?: boolean }) => Promise<void>;
  addInvoicePayment: (
    invoiceId: string,
    payload: { amount: number; method: PaymentMethod; reference?: string; notes?: string; paid_date?: string },
  ) => Promise<void>;
  deleteInvoicePayment: (invoiceId: string, paymentId: string) => Promise<void>;

  // Schedule
  scheduleJobs: Job[];
  scheduleStart: string;
  scheduleEnd: string;
  setScheduleRange: (start: string, end: string) => void;

  // Lookups
  customerLookup: CustomerLookup[];
  technicianLookup: TechnicianLookup[];

  outboxMutations: QueuedMutation[];
  flushOutbox: () => Promise<boolean>;
  confirmPartsBoxTechOffline: (
    boxId: string,
    payload: { items: Array<{ item_id: string; qty_used: number; qty_unused: number }>; notes?: string },
    jobId?: string | null,
  ) => Promise<boolean>;
  usePartUnitOffline: (
    unitId: string,
    payload: { job_id: string; asset_id?: string | null; material_id?: string; unit_code?: string },
  ) => Promise<boolean>;
  saveQuoteOffline: (input: {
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
  }) => Promise<{ offlineQueued: boolean; quote?: QuoteRecord; portal_url?: string }>;

  loading: boolean;
  liveDataLoaded: boolean;
  scheduleError: string | null;
  retryLoad: () => Promise<boolean>;
  refresh: () => Promise<boolean>;
  refreshAll: () => Promise<boolean>;
  error: string | null;
  setError: (msg: string | null) => void;
}

export const AppContext = createContext<AppContextValue>(null!);

export function useApp() {
  return useContext(AppContext);
}
