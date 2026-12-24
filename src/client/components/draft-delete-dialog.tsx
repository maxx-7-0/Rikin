import { useEffect, useState } from "preact/hooks";
import { AlertTriangle, Trash2 } from "lucide-preact";
import { api } from "../api";
import { PortalModal } from "./portal-modal";
import type { Invoice, InvoiceUsedPartSummary } from "../types";

export interface DraftDeleteDialogProps {
  open: boolean;
  invoice: Pick<
    Invoice,
    | "id"
    | "identifier"
    | "status"
    | "total"
    | "source_quote_id"
    | "source_quote_identifier"
    | "locked_used_parts_count"
    | "duplicate_used_parts"
    | "unbilled_used_parts"
    | "all_locked_parts_are_duplicates"
  > | null;
  onClose: () => void;
  onDeleted: (deletedId: string, result: { reverted_quote_id?: string | null; unlinked_used_parts?: number }) => void;
  onError?: (message: string) => void;
}

interface DeleteDraftResponse {
  ok: boolean;
  reverted_quote_id?: string | null;
  unlinked_used_parts?: number;
  duplicate_used_parts_skipped?: number;
}

export function DraftDeleteDialog({
  open,
  invoice,
  onClose,
  onDeleted,
  onError,
}: DraftDeleteDialogProps) {
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detail, setDetail] = useState<Invoice | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [needsUnlinkConfirm, setNeedsUnlinkConfirm] = useState(false);
  const [serverUnbilledParts, setServerUnbilledParts] = useState<InvoiceUsedPartSummary[]>([]);

  useEffect(() => {
    if (!open || !invoice) {
      setDetail(null);
      setLocalError(null);
      setNeedsUnlinkConfirm(false);
      setServerUnbilledParts([]);
      return;
    }

    // If the caller didn't pass full duplicate/unbilled part diagnostics (e.g. from Invoices List row),
    // fetch the enriched detail so we can present the exact confirmation state before deleting.
    if (
      invoice.duplicate_used_parts === undefined &&
      invoice.unbilled_used_parts === undefined
    ) {
      setLoadingDetail(true);
      api<{ invoice: Invoice }>("GET", `/api/invoices/${invoice.id}`)
        .then((res) => {
          if (res.invoice) setDetail(res.invoice);
        })
        .catch(() => {})
        .finally(() => setLoadingDetail(false));
    }
  }, [open, invoice?.id]);

  if (!open || !invoice) return null;

  const effective = detail || invoice;
  const duplicateParts = effective.duplicate_used_parts || [];
  const unbilledParts =
    serverUnbilledParts.length > 0
      ? serverUnbilledParts
      : effective.unbilled_used_parts || [];
  const hasDuplicatesOnly =
    duplicateParts.length > 0 && unbilledParts.length === 0 && !needsUnlinkConfirm;
  const hasUnbilledParts = unbilledParts.length > 0 || needsUnlinkConfirm;
  const duplicateInvoiceNames = Array.from(
    new Set(
      duplicateParts
        .map((p) => p.duplicate_of_invoice_identifier)
        .filter((v): v is string => Boolean(v)),
    ),
  );

  const runDelete = async (unlinkUsedParts: boolean) => {
    setDeleting(true);
    setLocalError(null);
    try {
      const qs = unlinkUsedParts ? "?unlink_used_parts=true" : "";
      const resp = await fetch(`/api/invoices/${invoice.id}${qs}`, {
        method: "DELETE",
        credentials: "same-origin",
      });
      const data = (await resp.json().catch(() => ({}))) as Partial<DeleteDraftResponse> & {
        error?: string;
        requires_confirmation?: boolean;
        requires_unlink_confirmation?: boolean;
        unbilled_used_parts?: InvoiceUsedPartSummary[];
      };

      if (resp.status === 409 && (data.requires_unlink_confirmation || data.requires_confirmation)) {
        setNeedsUnlinkConfirm(true);
        if (Array.isArray(data.unbilled_used_parts)) {
          setServerUnbilledParts(data.unbilled_used_parts);
        }
        setLocalError(null);
        return;
      }

      if (!resp.ok) {
        const msg = data.error || `Failed to delete ${invoice.identifier}.`;
        setLocalError(msg);
        onError?.(msg);
        return;
      }

      onDeleted(invoice.id, {
        reverted_quote_id: data.reverted_quote_id ?? null,
        unlinked_used_parts: data.unlinked_used_parts ?? 0,
      });
      onClose();
    } catch (err) {
      const msg = (err as Error).message || "Network error deleting draft invoice.";
      setLocalError(msg);
      onError?.(msg);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <PortalModal
      open={open}
      title={`Delete Draft ${invoice.identifier}`}
      size="sm"
      onClose={() => {
        if (!deleting) onClose();
      }}
    >
      <div class="form-stack">
        {loadingDetail ? (
          <p class="text-muted" style={{ margin: 0, fontSize: 13 }}>
            Checking draft line items and linked parts...
          </p>
        ) : (
          <>
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5 }}>
              Permanently delete <strong>{invoice.identifier}</strong>? This action only removes this
              unissued $0-paid Draft invoice and cannot be undone.
            </p>

            {effective.source_quote_id && (
              <div
                style={{
                  fontSize: 12,
                  padding: "8px 10px",
                  borderRadius: 6,
                  background: "var(--surface-2)",
                  color: "var(--text-muted)",
                }}
              >
                Linked estimate{" "}
                <strong>{effective.source_quote_identifier || "quote"}</strong> will be reverted from{" "}
                <strong>Converted</strong> back to <strong>Approved</strong> so it can be converted
                again later if needed.
              </div>
            )}

            {hasDuplicatesOnly && (
              <div class="inline-warning-banner" style={{ alignItems: "flex-start" }}>
                <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
                <div style={{ fontSize: 12, lineHeight: 1.45 }}>
                  <strong>
                    Duplicate part reference already billed on{" "}
                    {duplicateInvoiceNames.join(", ") || "another active invoice"}
                  </strong>
                  <div class="text-muted" style={{ marginTop: 3 }}>
                    Deleting this duplicate Draft will cleanly remove the duplicate reference without
                    modifying {duplicateInvoiceNames.join(", ") || "the billed invoice"} or parts
                    inventory.
                  </div>
                </div>
              </div>
            )}

            {hasUnbilledParts && (
              <div class="inline-warning-banner" style={{ alignItems: "flex-start" }}>
                <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
                <div style={{ fontSize: 12, lineHeight: 1.45 }}>
                  <strong>
                    {unbilledParts.length > 0
                      ? `${unbilledParts.length} logged used part${unbilledParts.length === 1 ? "" : "s"} not billed on any other invoice`
                      : "Logged used parts are attached to this Draft"}
                  </strong>
                  {unbilledParts.length > 0 && (
                    <ul style={{ margin: "4px 0 0", paddingLeft: 16 }}>
                      {unbilledParts.slice(0, 4).map((p) => (
                        <li key={p.line_id}>
                          {p.description}
                          {p.source_box_identifier ? ` (${p.source_box_identifier})` : ""}
                        </li>
                      ))}
                    </ul>
                  )}
                  <div class="text-muted" style={{ marginTop: 5 }}>
                    Choose to cancel and return/un-use the part in Parts Used first, or delete this
                    Draft and unlink the part back to unbilled Used status (flags an office review
                    note on the job).
                  </div>
                </div>
              </div>
            )}

            {localError && (
              <div class="inline-error-banner" style={{ fontSize: 12 }}>
                {localError}
              </div>
            )}

            <div class="modal-actions" style={{ flexWrap: "wrap" }}>
              <button
                type="button"
                class="btn"
                disabled={deleting}
                onClick={onClose}
              >
                {hasUnbilledParts ? "Cancel & Review Parts" : "Cancel"}
              </button>
              {hasUnbilledParts ? (
                <button
                  type="button"
                  class="btn btn-danger"
                  disabled={deleting}
                  onClick={() => void runDelete(true)}
                >
                  <Trash2 size={14} />{" "}
                  {deleting ? "Deleting..." : "Delete Draft & Unlink Parts"}
                </button>
              ) : (
                <button
                  type="button"
                  class="btn btn-danger"
                  disabled={deleting}
                  onClick={() => void runDelete(false)}
                >
                  <Trash2 size={14} /> {deleting ? "Deleting..." : "Delete Draft"}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </PortalModal>
  );
}
