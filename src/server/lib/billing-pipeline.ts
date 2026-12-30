import { get, getRawDatabase, query, run, runInTransactionSync } from "../db.js";
import { ensureSuiteMigrations, getWorkspaceSettings } from "../fsm-auth-webhooks.js";

type RawDb = ReturnType<typeof getRawDatabase>;

const UUID_DEFAULT_EXPR =
  "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random() % 4) + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

export type InvoiceLineSourceType =
  | "manual"
  | "labor"
  | "flat_rate"
  | "quote_line"
  | "used_part"
  | "fee"
  | "discount"
  | "prior_invoice_credit";

let billingSchemaDbRef: unknown = null;

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (cols.length === 0) return;
  if (!cols.some((c) => c.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/**
 * Idempotent additive schema migrations + one-time safe backfills for the unified
 * Estimate -> Parts Used -> Draft Invoice -> Issued/Paid -> Credits pipeline.
 */
export async function ensureBillingPipelineSchema(): Promise<void> {
  const db = getRawDatabase();
  if (billingSchemaDbRef === db) return;

  await ensureSuiteMigrations();

  // 1. Additive columns on `invoices`
  await ensureColumn("invoices", "source_quote_id", "TEXT");
  await ensureColumn("invoices", "source_option_id", "TEXT");
  await ensureColumn("invoices", "cancel_reason", "TEXT NOT NULL DEFAULT ''");
  await ensureColumn("invoices", "cancelled_at", "TEXT NOT NULL DEFAULT ''");

  // 2. Additive source-tracking & lock columns on `invoice_lines`
  await ensureColumn("invoice_lines", "source_type", "TEXT NOT NULL DEFAULT 'manual'");
  await ensureColumn("invoice_lines", "source_part_id", "TEXT");
  await ensureColumn("invoice_lines", "source_part_log_id", "TEXT");
  await ensureColumn("invoice_lines", "source_box_id", "TEXT");
  await ensureColumn("invoice_lines", "source_quote_id", "TEXT");
  await ensureColumn("invoice_lines", "source_invoice_id", "TEXT");
  await ensureColumn("invoice_lines", "is_locked_used_part", "INTEGER NOT NULL DEFAULT 0");
  await ensureColumn("invoice_lines", "is_taxable", "INTEGER NOT NULL DEFAULT 1");

  await run("CREATE INDEX IF NOT EXISTS idx_invoice_lines_source_inv ON invoice_lines(source_invoice_id)");
  await run("CREATE INDEX IF NOT EXISTS idx_invoice_lines_source_part ON invoice_lines(source_part_id)");
  await run("CREATE INDEX IF NOT EXISTS idx_invoice_lines_part_log ON invoice_lines(source_part_log_id)");

  // 3. Additive `approved_by` on `quotes`
  await ensureColumn("quotes", "approved_by", "TEXT NOT NULL DEFAULT ''");

  // 4. Customer Account Credit Pool tables
  await run(`
    CREATE TABLE IF NOT EXISTS customer_credits (
      id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
      customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      source_invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
      amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
      remaining_cents INTEGER NOT NULL CHECK(remaining_cents >= 0),
      reason TEXT NOT NULL DEFAULT '',
      created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_by_name TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  await run("CREATE INDEX IF NOT EXISTS idx_customer_credits_customer ON customer_credits(customer_id, created_at DESC)");
  await run("CREATE INDEX IF NOT EXISTS idx_customer_credits_source_inv ON customer_credits(source_invoice_id)");

  await run(`
    CREATE TABLE IF NOT EXISTS customer_credit_applications (
      id TEXT PRIMARY KEY NOT NULL DEFAULT ${UUID_DEFAULT_EXPR},
      credit_id TEXT NOT NULL REFERENCES customer_credits(id) ON DELETE CASCADE,
      invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      payment_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
      applied_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  await run("CREATE INDEX IF NOT EXISTS idx_credit_apps_credit ON customer_credit_applications(credit_id)");
  await run("CREATE INDEX IF NOT EXISTS idx_credit_apps_invoice ON customer_credit_applications(invoice_id)");

  // 5. Backfill `is_locked_used_part = 1` ONLY for invoice lines matching active used parts on the same job
  //    (never locks "Standard Service" or manual lines)
  const draftAndOpenLines = await query<{
    line_id: string;
    invoice_id: string;
    job_id: string;
    description: string;
    source_type: string;
    source_part_id: string | null;
    is_locked_used_part: number;
  }>(
    `SELECT il.id AS line_id, il.invoice_id, i.job_id, il.description, il.source_type,
            il.source_part_id, il.is_locked_used_part
     FROM invoice_lines il
     JOIN invoices i ON i.id = il.invoice_id
     WHERE i.job_id IS NOT NULL
       AND il.is_locked_used_part = 0
       AND il.source_type NOT IN ('prior_invoice_credit', 'fee', 'discount')`,
  );

  if (draftAndOpenLines.length > 0) {
    const jobIds = Array.from(new Set(draftAndOpenLines.map((l) => l.job_id)));
    for (const jId of jobIds) {
      const usedMats = await query<{
        jm_id: string;
        material_id: string;
        name: string;
        part_number: string;
      }>(
        `SELECT jm.id AS jm_id, jm.material_id, COALESCE(m.name, '') AS name, COALESCE(m.part_number, '') AS part_number
         FROM job_materials jm
         JOIN materials m ON m.id = jm.material_id
         WHERE jm.job_id = ? AND jm.quantity > 0`,
        [jId],
      );
      if (usedMats.length === 0) continue;

      const linesForJob = draftAndOpenLines.filter((l) => l.job_id === jId);
      for (const line of linesForJob) {
        const descLower = line.description.trim().toLowerCase();
        const match = usedMats.find(
          (um) =>
            (line.source_part_id && line.source_part_id === um.material_id) ||
            (um.name && descLower === um.name.trim().toLowerCase()) ||
            (um.part_number && descLower.includes(um.part_number.trim().toLowerCase())),
        );
        if (match) {
          await run(
            `UPDATE invoice_lines
             SET source_type = 'used_part',
                 source_part_id = COALESCE(source_part_id, ?),
                 source_part_log_id = COALESCE(source_part_log_id, ?),
                 is_locked_used_part = 1
             WHERE id = ?`,
            [match.material_id, match.jm_id, line.line_id],
          );
        }
      }
    }
  }

  // 6. Historical tax backfill (Part 6.4):
  //    If an existing invoice has total > SUM(line totals) while tax_amount == 0,
  //    derive exact subtotal, tax_amount, and tax_rate so Portal/PDF/Detail never show a hidden gap.
  const taxMismatchInvoices = await query<{
    id: string;
    subtotal: number;
    tax_rate: number;
    tax_amount: number;
    total: number;
    line_sum_cents: number;
    line_count: number;
  }>(
    `SELECT i.id, COALESCE(i.subtotal, 0) AS subtotal, COALESCE(i.tax_rate, 0) AS tax_rate,
            COALESCE(i.tax_amount, 0) AS tax_amount, COALESCE(i.total, 0) AS total,
            COALESCE(SUM(CAST(ROUND(il.total * 100) AS INTEGER)), 0) AS line_sum_cents,
            COUNT(il.id) AS line_count
     FROM invoices i
     LEFT JOIN invoice_lines il ON il.invoice_id = i.id
     GROUP BY i.id
     HAVING line_count > 0`,
  );

  for (const inv of taxMismatchInvoices) {
    const totalCents = Math.round(Number(inv.total || 0) * 100);
    const taxCents = Math.round(Number(inv.tax_amount || 0) * 100);
    const lineSumCents = Number(inv.line_sum_cents || 0);
    if (totalCents > lineSumCents && lineSumCents > 0 && taxCents === 0) {
      const derivedTaxCents = totalCents - lineSumCents;
      const derivedRate =
        Number(inv.tax_rate || 0) > 0
          ? Number(inv.tax_rate)
          : Math.round((derivedTaxCents / lineSumCents) * 10000) / 100;
      await run(
        `UPDATE invoices
         SET subtotal = ?, tax_amount = ?, tax_rate = ?
         WHERE id = ?`,
        [lineSumCents / 100, derivedTaxCents / 100, derivedRate, inv.id],
      );
    }
  }

  // 7. Quote status drift repair (Part 5.3):
  //    Ensure quotes with approved_option_id or converted_invoice_id have consistent status.
  await run(`
    UPDATE quotes
    SET status = 'converted', updated_at = datetime('now')
    WHERE COALESCE(converted_invoice_id, '') != ''
      AND status != 'converted'
      AND EXISTS (SELECT 1 FROM invoices i WHERE i.id = quotes.converted_invoice_id)
  `);
  await run(`
    UPDATE quotes
    SET status = 'approved',
        approved_at = CASE WHEN COALESCE(approved_at, '') = '' THEN COALESCE(updated_at, datetime('now')) ELSE approved_at END,
        updated_at = datetime('now')
    WHERE COALESCE(approved_option_id, '') != ''
      AND COALESCE(converted_invoice_id, '') = ''
      AND status IN ('draft', 'sent')
  `);

  billingSchemaDbRef = db;
}

/**
 * Safeguard #1 — Numeric Invoice Numbering Generator:
 * Parses the trailing integer suffix NUMERICALLY from all existing `invoices.identifier` rows
 * (never lexicographical string sorting), syncs `_meta.invoice_counter` upward if behind,
 * increments atomically inside a transaction, and formats with 4-digit zero-padding (`INV-0016`, `INV-0100`).
 */
export function nextPaddedInvoiceIdentifierSync(db: RawDb): string {
  const prefixRow = db.prepare("SELECT value FROM _meta WHERE key = 'invoice_prefix'").get() as
    | { value: string }
    | undefined;
  const prefix = (prefixRow?.value || "INV").trim() || "INV";

  const counterRow = db.prepare("SELECT value FROM _meta WHERE key = 'invoice_counter'").get() as
    | { value: string }
    | undefined;
  const parsedMeta = parseInt(counterRow?.value || "0", 10);
  const metaCounter = Number.isFinite(parsedMeta) && parsedMeta >= 0 ? parsedMeta : 0;

  const existingRows = db.prepare("SELECT identifier FROM invoices").all() as Array<{ identifier: string }>;
  let maxExistingNum = 0;
  for (const row of existingRows) {
    const match = String(row.identifier || "").match(/(\d+)$/);
    if (match) {
      const n = parseInt(match[1], 10);
      if (Number.isFinite(n) && n > maxExistingNum) {
        maxExistingNum = n;
      }
    }
  }

  let nextNum = Math.max(metaCounter, maxExistingNum) + 1;
  let candidate = `${prefix}-${String(nextNum).padStart(4, "0")}`;

  // Extra collision guard in case a pre-existing padded identifier matches
  const checkStmt = db.prepare("SELECT 1 FROM invoices WHERE identifier = ? LIMIT 1");
  while (checkStmt.get(candidate)) {
    nextNum += 1;
    candidate = `${prefix}-${String(nextNum).padStart(4, "0")}`;
  }

  db.prepare(
    "INSERT INTO _meta (key, value) VALUES ('invoice_counter', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(String(nextNum));

  return candidate;
}

export async function nextPaddedInvoiceIdentifier(): Promise<string> {
  await ensureBillingPipelineSchema();
  return runInTransactionSync((db) => nextPaddedInvoiceIdentifierSync(db));
}

export interface ComputedInvoiceTotals {
  subtotal_cents: number;
  taxable_subtotal_cents: number;
  tax_rate: number;
  tax_cents: number;
  total_cents: number;
}

/**
 * Pure cent-precision invoice math:
 * - `is_taxable = 1` lines (including pre-tax negative `prior_invoice_credit` lines) contribute to `taxable_subtotal_cents`.
 * - `tax_cents = Math.round(Math.max(0, taxable_subtotal_cents) * (tax_rate / 100))`.
 * - `subtotal_cents = SUM(line_total_cents)` across all lines.
 * - `total_cents = Math.max(0, subtotal_cents + tax_cents)`.
 */
export function computeInvoiceTotalsFromLines(
  lines: Array<{ total: number; is_taxable?: number | null }>,
  taxRate: number,
): ComputedInvoiceTotals {
  let subtotalCents = 0;
  let taxableSubtotalCents = 0;

  for (const line of lines) {
    const lineCents = Math.round(Number(line.total || 0) * 100);
    subtotalCents += lineCents;
    const taxable = line.is_taxable === undefined || line.is_taxable === null ? 1 : Number(line.is_taxable) ? 1 : 0;
    if (taxable) {
      taxableSubtotalCents += lineCents;
    }
  }

  const safeTaxRate = Number.isFinite(taxRate) ? Math.max(0, Math.min(30, taxRate)) : 0;
  const taxCents = Math.round(Math.max(0, taxableSubtotalCents) * (safeTaxRate / 100));
  const totalCents = Math.max(0, subtotalCents + taxCents);

  return {
    subtotal_cents: subtotalCents,
    taxable_subtotal_cents: taxableSubtotalCents,
    tax_rate: safeTaxRate,
    tax_cents: taxCents,
    total_cents: totalCents,
  };
}

/**
 * Recalculates and persists `subtotal`, `tax_amount`, and `total` on `invoices` from `invoice_lines`.
 * Safe to call inside or outside a transaction.
 */
export function recalculateInvoiceTotalsSync(db: RawDb, invoiceId: string): ComputedInvoiceTotals | null {
  const inv = db
    .prepare("SELECT id, tax_rate FROM invoices WHERE id = ?")
    .get(invoiceId) as { id: string; tax_rate: number } | undefined;
  if (!inv) return null;

  const lines = db
    .prepare("SELECT total, is_taxable FROM invoice_lines WHERE invoice_id = ?")
    .all(invoiceId) as Array<{ total: number; is_taxable: number }>;

  const totals = computeInvoiceTotalsFromLines(lines, Number(inv.tax_rate || 0));

  db.prepare(
    `UPDATE invoices
     SET subtotal = ?, tax_amount = ?, total = ?, updated_at = datetime('now')
     WHERE id = ?`,
    ).run(totals.subtotal_cents / 100, totals.tax_cents / 100, totals.total_cents / 100, invoiceId);

  return totals;
}

export async function recalculateInvoiceTotals(invoiceId: string): Promise<ComputedInvoiceTotals | null> {
  await ensureBillingPipelineSchema();
  return runInTransactionSync((db) => recalculateInvoiceTotalsSync(db, invoiceId));
}

/**
 * Safeguard #2 — Cross-Mechanism Double-Credit Guard:
 * Inside a single DB transaction, computes how many cents of a paid source invoice remain
 * uncredited by subtracting BOTH:
 *   (a) `prior_invoice_credit` invoice lines on any non-cancelled invoice referencing `source_invoice_id`
 *   (b) `customer_credits` memos referencing `source_invoice_id`
 */
export function getInvoiceUncreditedCentsSync(
  db: RawDb,
  sourceInvoiceId: string,
): {
  invoice_id: string;
  identifier: string;
  customer_id: string;
  job_id: string | null;
  status: string;
  is_demo: boolean;
  total_cents: number;
  paid_cents: number;
  credited_via_lines_cents: number;
  credited_via_memos_cents: number;
  already_credited_cents: number;
  remaining_uncredited_cents: number;
} | null {
  const inv = db
    .prepare(
      `SELECT i.id, i.identifier, i.customer_id, i.job_id, i.status, i.total,
              COALESCE(j.is_demo, 0) AS job_is_demo
       FROM invoices i
       LEFT JOIN jobs j ON j.id = i.job_id
       WHERE i.id = ?`,
    )
    .get(sourceInvoiceId) as
    | {
        id: string;
        identifier: string;
        customer_id: string;
        job_id: string | null;
        status: string;
        total: number;
        job_is_demo: number;
      }
    | undefined;
  if (!inv) return null;

  const totalCents = Math.max(0, Math.round(Number(inv.total || 0) * 100));

  const payRow = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN src.status = 'succeeded' THEN src.alloc_cents ELSE 0 END), 0) AS paid_cents,
         COUNT(*) AS total_cnt
       FROM (
         SELECT tp.id, tp.status, tpa.amount_cents AS alloc_cents
         FROM ticket_payment_allocations tpa
         JOIN ticket_payments tp ON tp.id = tpa.payment_id
         WHERE tpa.invoice_id = ?
         UNION ALL
         SELECT tp.id, tp.status, tp.amount_cents AS alloc_cents
         FROM ticket_payments tp
         WHERE tp.invoice_id = ?
           AND NOT EXISTS (SELECT 1 FROM ticket_payment_allocations a WHERE a.payment_id = tp.id)
       ) src`,
    )
    .get(sourceInvoiceId, sourceInvoiceId) as { paid_cents: number; total_cnt: number } | undefined;

  let paidCents = Math.max(0, Math.round(Number(payRow?.paid_cents || 0)));
  if (Number(payRow?.total_cnt || 0) === 0 && inv.status === "paid" && totalCents > 0) {
    paidCents = totalCents;
  }

  const lineCreditRow = db
    .prepare(
      `SELECT COALESCE(SUM(ABS(CAST(ROUND(il.total * 100) AS INTEGER))), 0) AS sum_cents
       FROM invoice_lines il
       JOIN invoices target_inv ON target_inv.id = il.invoice_id
       WHERE il.source_type = 'prior_invoice_credit'
         AND il.source_invoice_id = ?
         AND target_inv.status != 'cancelled'`,
    )
    .get(sourceInvoiceId) as { sum_cents: number } | undefined;

  const memoCreditRow = db
    .prepare(
      `SELECT COALESCE(SUM(amount_cents), 0) AS sum_cents
       FROM customer_credits
       WHERE source_invoice_id = ?`,
    )
    .get(sourceInvoiceId) as { sum_cents: number } | undefined;

  const creditedViaLinesCents = Math.max(0, Number(lineCreditRow?.sum_cents || 0));
  const creditedViaMemosCents = Math.max(0, Number(memoCreditRow?.sum_cents || 0));
  const alreadyCreditedCents = creditedViaLinesCents + creditedViaMemosCents;
  const remainingUncreditedCents = Math.max(0, paidCents - alreadyCreditedCents);

  return {
    invoice_id: inv.id,
    identifier: inv.identifier,
    customer_id: inv.customer_id,
    job_id: inv.job_id,
    status: inv.status,
    is_demo: Boolean(inv.job_is_demo),
    total_cents: totalCents,
    paid_cents: paidCents,
    credited_via_lines_cents: creditedViaLinesCents,
    credited_via_memos_cents: creditedViaMemosCents,
    already_credited_cents: alreadyCreditedCents,
    remaining_uncredited_cents: remainingUncreditedCents,
  };
}

export interface BilledPartRef {
  invoice_id: string;
  invoice_identifier: string;
  status: string;
  quantity: number;
  source_part_id: string | null;
  source_part_log_id: string | null;
  source_box_id: string | null;
}

/**
 * Inspects ALL non-cancelled invoices on a ticket (both issued AND other drafts)
 * for locked `used_part` lines so parts cannot be double-billed across active invoices.
 */
export function getAlreadyBilledPartRefsSync(
  db: RawDb,
  jobId: string,
  excludeInvoiceId?: string | null,
): {
  byLogId: Map<string, BilledPartRef>;
  byPartAndBox: Map<string, BilledPartRef>;
  byPartId: Map<string, { total_qty: number; primary: BilledPartRef }>;
} {
  const rows = db
    .prepare(
      `SELECT il.invoice_id, i.identifier AS invoice_identifier, i.status,
              il.quantity, il.source_part_id, il.source_part_log_id, il.source_box_id
       FROM invoice_lines il
       JOIN invoices i ON i.id = il.invoice_id
       WHERE i.job_id = ?
         AND i.status != 'cancelled'
         AND il.is_locked_used_part = 1
         AND (? IS NULL OR i.id != ?)
       ORDER BY CASE WHEN i.status != 'draft' THEN 0 ELSE 1 END ASC, i.created_at ASC, il.rowid ASC`,
    )
    .all(jobId, excludeInvoiceId ?? null, excludeInvoiceId ?? null) as unknown as BilledPartRef[];

  const byLogId = new Map<string, BilledPartRef>();
  const byPartAndBox = new Map<string, BilledPartRef>();
  const byPartId = new Map<string, { total_qty: number; primary: BilledPartRef }>();

  for (const r of rows) {
    if (r.source_part_log_id && !byLogId.has(r.source_part_log_id)) {
      byLogId.set(r.source_part_log_id, r);
    }
    if (r.source_part_id && r.source_box_id) {
      const key = `${r.source_part_id}::${r.source_box_id}`;
      if (!byPartAndBox.has(key)) byPartAndBox.set(key, r);
    }
    if (r.source_part_id) {
      const existing = byPartId.get(r.source_part_id);
      if (existing) {
        existing.total_qty = Math.round((existing.total_qty + Number(r.quantity || 0)) * 100) / 100;
      } else {
        byPartId.set(r.source_part_id, { total_qty: Number(r.quantity || 0), primary: r });
      }
    }
  }

  return { byLogId, byPartAndBox, byPartId };
}

export function findDuplicateBillingRef(
  refs: ReturnType<typeof getAlreadyBilledPartRefsSync>,
  line: {
    source_part_id?: string | null;
    source_part_log_id?: string | null;
    source_box_id?: string | null;
  },
): BilledPartRef | null {
  if (line.source_part_log_id) {
    const byLog = refs.byLogId.get(line.source_part_log_id);
    if (byLog) return byLog;
  }
  if (line.source_part_id && line.source_box_id) {
    const byBox = refs.byPartAndBox.get(`${line.source_part_id}::${line.source_box_id}`);
    if (byBox) return byBox;
  }
  if (line.source_part_id) {
    const byPart = refs.byPartId.get(line.source_part_id);
    if (byPart) return byPart.primary;
  }
  return null;
}

export interface DuplicateUsedPartInfo {
  line_id: string;
  description: string;
  billed_on_invoice_id: string;
  billed_on_invoice_identifier: string;
  duplicate_of_invoice_id: string;
  duplicate_of_invoice_identifier: string;
}

export interface UnbilledUsedPartInfo {
  line_id: string;
  description: string;
  source_part_id: string | null;
  source_part_log_id: string | null;
}

/**
 * Safeguard #3 — Cancel / Void & Safe Draft Delete Inspector:
 * Checks whether an invoice has succeeded payments or locked used_part rows, and classifies
 * locked used_parts into duplicates (already billed on another active invoice) vs unbilled parts.
 */
export async function inspectInvoiceSafetyGuards(invoiceId: string): Promise<{
  has_succeeded_payments: boolean;
  paid_cents: number;
  succeeded_payment_count: number;
  has_locked_used_parts: boolean;
  locked_used_parts_count: number;
  locked_part_descriptions: string[];
  duplicate_used_parts: DuplicateUsedPartInfo[];
  unbilled_used_parts: UnbilledUsedPartInfo[];
  all_locked_parts_are_duplicates: boolean;
}> {
  await ensureBillingPipelineSchema();
  return runInTransactionSync((db) => {
    const inv = db
      .prepare("SELECT id, job_id FROM invoices WHERE id = ?")
      .get(invoiceId) as { id: string; job_id: string | null } | undefined;

    const hasAllocTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ticket_payment_allocations'").get(),
    );

    const payRow = hasAllocTable
      ? (db
          .prepare(
            `SELECT COALESCE(SUM(src.alloc_cents), 0) AS paid_cents, COUNT(*) AS cnt
             FROM (
               SELECT tp.id, tpa.amount_cents AS alloc_cents
               FROM ticket_payment_allocations tpa
               JOIN ticket_payments tp ON tp.id = tpa.payment_id
               WHERE tpa.invoice_id = ? AND tp.status = 'succeeded'
               UNION ALL
               SELECT tp.id, tp.amount_cents AS alloc_cents
               FROM ticket_payments tp
               WHERE tp.invoice_id = ? AND tp.status = 'succeeded'
                 AND NOT EXISTS (SELECT 1 FROM ticket_payment_allocations a WHERE a.payment_id = tp.id)
             ) src`,
          )
          .get(invoiceId, invoiceId) as { paid_cents: number; cnt: number } | undefined)
      : (db
          .prepare(
            `SELECT COALESCE(SUM(amount_cents), 0) AS paid_cents, COUNT(*) AS cnt
             FROM ticket_payments
             WHERE invoice_id = ? AND status = 'succeeded'`,
          )
          .get(invoiceId) as { paid_cents: number; cnt: number } | undefined);

    const lockedRows = db
      .prepare(
        `SELECT id, description, source_part_id, source_part_log_id, source_box_id
         FROM invoice_lines
         WHERE invoice_id = ? AND is_locked_used_part = 1`,
      )
      .all(invoiceId) as Array<{
      id: string;
      description: string;
      source_part_id: string | null;
      source_part_log_id: string | null;
      source_box_id: string | null;
    }>;

    const duplicateUsedParts: DuplicateUsedPartInfo[] = [];
    const unbilledUsedParts: UnbilledUsedPartInfo[] = [];

    if (lockedRows.length > 0 && inv?.job_id) {
      const otherRefs = getAlreadyBilledPartRefsSync(db, inv.job_id, invoiceId);
      for (const row of lockedRows) {
        const dup = findDuplicateBillingRef(otherRefs, row);
        if (dup) {
          duplicateUsedParts.push({
            line_id: row.id,
            description: row.description,
            billed_on_invoice_id: dup.invoice_id,
            billed_on_invoice_identifier: dup.invoice_identifier,
            duplicate_of_invoice_id: dup.invoice_id,
            duplicate_of_invoice_identifier: dup.invoice_identifier,
          });
        } else {
          unbilledUsedParts.push({
            line_id: row.id,
            description: row.description,
            source_part_id: row.source_part_id,
            source_part_log_id: row.source_part_log_id,
          });
        }
      }
    } else {
      for (const row of lockedRows) {
        unbilledUsedParts.push({
          line_id: row.id,
          description: row.description,
          source_part_id: row.source_part_id,
          source_part_log_id: row.source_part_log_id,
        });
      }
    }

    const paidCents = Math.max(0, Number(payRow?.paid_cents || 0));
    const succeededCount = Number(payRow?.cnt || 0);
    return {
      has_succeeded_payments: paidCents > 0 || succeededCount > 0,
      paid_cents: paidCents,
      succeeded_payment_count: succeededCount,
      has_locked_used_parts: lockedRows.length > 0,
      locked_used_parts_count: lockedRows.length,
      locked_part_descriptions: lockedRows.map((r) => r.description),
      duplicate_used_parts: duplicateUsedParts,
      unbilled_used_parts: unbilledUsedParts,
      all_locked_parts_are_duplicates: lockedRows.length > 0 && unbilledUsedParts.length === 0,
    };
  });
}

export interface UsedPartSyncInput {
  jobId: string;
  materialId: string;
  description: string;
  quantity: number;
  unitPrice: number;
  unitCost?: number;
  partBillingMode?: "customer_billable" | "payer_billable" | "distributor_rma" | "no_charge" | null;
  sourcePartLogId?: string | null;
  sourceBoxId?: string | null;
  taxable?: boolean;
}

/**
 * Part 3 — Parts Used -> Draft Invoice Bidirectional Sync:
 * - Respects multi-payer `part_billing_mode`:
 *   - `distributor_rma` / `no_charge` -> bills $0.00 to both Customer and Payer (returns null).
 *   - `payer_billable` -> routes to the ticket's Draft Payer Invoice (`bill_to_type = 'payer'`) using
 *     the Payer Profile's parts pricing rule (`retail_pricebook` / `exact_distributor_cost` / `cost_plus_percent`)
 *     and tax treatment (`0%` for `tax_inclusive_payout` / `tax_exempt_resale`).
 *   - `customer_billable` -> routes strictly to a Customer Draft invoice (`bill_to_type = 'customer'`),
 *     never polluting a Draft Payer Invoice.
 * - If a matching `source_part_id` line already exists on that Draft (e.g., from Quote conversion),
 *   links and locks it (`source_type = 'used_part'`, `is_locked_used_part = 1`) WITHOUT duplicating it.
 * - If the ticket has NO open Draft invoice for the target `bill_to_type`, spawns a NEW Draft invoice
 *   (NEVER mutating any `sent`, `partial`, `overdue`, or `paid` invoice!).
 */
export async function syncUsedPartToDraftInvoice(input: UsedPartSyncInput): Promise<{
  invoice_id: string;
  invoice_identifier: string;
  action: "linked_existing_line" | "incremented_used_part" | "added_to_draft" | "created_draft" | "already_billed";
} | null> {
  await ensureBillingPipelineSchema();
  const qty = Math.max(0.01, Number(input.quantity || 1));
  const retailUnitPrice = Math.max(0, Math.round(Number(input.unitPrice || 0) * 100) / 100);
  const wholesaleUnitCost = Math.max(0, Math.round(Number(input.unitCost ?? 0) * 100) / 100);
  const ws = await getWorkspaceSettings();

  return runInTransactionSync((db) => {
    const jobCols = (db.prepare("PRAGMA table_info(jobs)").all() as Array<{ name: string }>).map((c) => c.name);
    const hasMultiPayerCols = jobCols.includes("billing_mode") && jobCols.includes("payer_id");

    const job = hasMultiPayerCols
      ? (db
          .prepare(
            `SELECT id, identifier, customer_id,
                    COALESCE(billing_mode, 'cod') AS billing_mode,
                    payer_id,
                    COALESCE(warranty_claim_number, '') AS warranty_claim_number,
                    COALESCE(approval_number, '') AS approval_number
             FROM jobs WHERE id = ?`,
          )
          .get(input.jobId) as
          | {
              id: string;
              identifier: string;
              customer_id: string;
              billing_mode: string;
              payer_id: string | null;
              warranty_claim_number: string;
              approval_number: string;
            }
          | undefined)
      : (db
          .prepare("SELECT id, identifier, customer_id FROM jobs WHERE id = ?")
          .get(input.jobId) as
          | {
              id: string;
              identifier: string;
              customer_id: string;
              billing_mode?: string;
              payer_id?: string | null;
              warranty_claim_number?: string;
              approval_number?: string;
            }
          | undefined);
    if (!job) return null;

    const jobBillingMode = String(job.billing_mode || "cod");

    // Resolve effective part_billing_mode from explicit input -> job_materials row -> job billing_mode default
    let effectivePartBillingMode: "customer_billable" | "payer_billable" | "distributor_rma" | "no_charge" =
      input.partBillingMode ||
      (jobBillingMode === "oem_warranty"
        ? "distributor_rma"
        : jobBillingMode === "recall"
          ? "no_charge"
          : jobBillingMode === "home_warranty" || jobBillingMode === "third_party_commercial"
            ? "payer_billable"
            : "customer_billable");

    if (!input.partBillingMode && input.sourcePartLogId) {
      const jmCols = (db.prepare("PRAGMA table_info(job_materials)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      if (jmCols.includes("part_billing_mode")) {
        const jmRow = db
          .prepare("SELECT part_billing_mode FROM job_materials WHERE id = ?")
          .get(input.sourcePartLogId) as { part_billing_mode?: string } | undefined;
        if (
          jmRow?.part_billing_mode === "customer_billable" ||
          jmRow?.part_billing_mode === "payer_billable" ||
          jmRow?.part_billing_mode === "distributor_rma" ||
          jmRow?.part_billing_mode === "no_charge"
        ) {
          effectivePartBillingMode = jmRow.part_billing_mode;
        }
      }
    }

    // OEM Distributor RMA and Recall/No-Charge parts bill $0.00 to both Customer and Payer
    if (effectivePartBillingMode === "distributor_rma" || effectivePartBillingMode === "no_charge") {
      return null;
    }

    // Determine target invoice type (customer vs payer), target customer_id, pricing, and tax rate
    let targetBillToType: "customer" | "payer" = "customer";
    let targetCustomerId = job.customer_id;
    let targetPayerId: string | null = null;
    let targetTaxRate = ws.default_tax_rate;
    let unitPrice = retailUnitPrice;
    let lineTaxable = input.taxable === false ? 0 : 1;

    const invCols = (db.prepare("PRAGMA table_info(invoices)").all() as Array<{ name: string }>).map((c) => c.name);
    const hasInvoiceBillTo = invCols.includes("bill_to_type");
    const invLineCols = (db.prepare("PRAGMA table_info(invoice_lines)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    const hasLineBillTo = invLineCols.includes("bill_to");

    if (effectivePartBillingMode === "payer_billable" && job.payer_id && hasInvoiceBillTo) {
      const payer = db
        .prepare(
          `SELECT id, name, linked_customer_id, parts_pricing_mode, cost_markup_percent, tax_treatment
           FROM billing_payers WHERE id = ?`,
        )
        .get(job.payer_id) as
        | {
            id: string;
            name: string;
            linked_customer_id: string | null;
            parts_pricing_mode: string;
            cost_markup_percent: number;
            tax_treatment: string;
          }
        | undefined;

      if (payer && payer.linked_customer_id) {
        targetBillToType = "payer";
        targetCustomerId = payer.linked_customer_id;
        targetPayerId = payer.id;

        // Resolve wholesale unit cost fallback from materials if not explicitly passed
        let resolvedCost = wholesaleUnitCost;
        if (resolvedCost <= 0) {
          const matRow = db
            .prepare("SELECT COALESCE(unit_cost, 0) AS unit_cost FROM materials WHERE id = ?")
            .get(input.materialId) as { unit_cost: number } | undefined;
          resolvedCost = Math.max(0, Math.round(Number(matRow?.unit_cost || 0) * 100) / 100);
        }

        if (payer.parts_pricing_mode === "exact_distributor_cost") {
          unitPrice = resolvedCost;
        } else if (payer.parts_pricing_mode === "cost_plus_percent") {
          const markup = Math.max(0, Number(payer.cost_markup_percent || 0));
          unitPrice = Math.round(resolvedCost * (1 + markup / 100) * 100) / 100;
        } else {
          unitPrice = retailUnitPrice > 0 ? retailUnitPrice : resolvedCost;
        }

        if (payer.tax_treatment === "tax_inclusive_payout" || payer.tax_treatment === "tax_exempt_resale") {
          targetTaxRate = 0;
          lineTaxable = 0;
        }
      }
    }

    // Part 2: Check ALL non-cancelled invoices on this ticket (issued AND drafts)
    // before attaching or locking a used_part so the exact same part log / box is never double-billed!
    const allBilled = getAlreadyBilledPartRefsSync(db, input.jobId);
    if (input.sourcePartLogId) {
      const existingByLog = allBilled.byLogId.get(input.sourcePartLogId);
      if (existingByLog) {
        if (existingByLog.status !== "draft") {
          return {
            invoice_id: existingByLog.invoice_id,
            invoice_identifier: existingByLog.invoice_identifier,
            action: "already_billed",
          };
        }
        // If it's already locked on a Draft with the exact same log id and same quantity, keep idempotent
        if (Math.abs(Number(existingByLog.quantity || 0) - qty) <= 0.001) {
          return {
            invoice_id: existingByLog.invoice_id,
            invoice_identifier: existingByLog.invoice_identifier,
            action: "already_billed",
          };
        }
      }
    }
    if (input.sourceBoxId) {
      const existingByBox = allBilled.byPartAndBox.get(`${input.materialId}::${input.sourceBoxId}`);
      if (existingByBox) {
        return {
          invoice_id: existingByBox.invoice_id,
          invoice_identifier: existingByBox.invoice_identifier,
          action: "already_billed",
        };
      }
    }
    // Also check if total billed quantity across issued/active invoices for this material already covers billable job_materials qty
    const jmColsCheck = (db.prepare("PRAGMA table_info(job_materials)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    const totalLoggedRow = jmColsCheck.includes("part_billing_mode")
      ? (db
          .prepare(
            `SELECT COALESCE(SUM(quantity), 0) AS logged_qty
             FROM job_materials
             WHERE job_id = ? AND material_id = ?
               AND COALESCE(part_billing_mode, 'customer_billable') IN ('customer_billable', 'payer_billable')`,
          )
          .get(input.jobId, input.materialId) as { logged_qty: number } | undefined)
      : (db
          .prepare("SELECT COALESCE(SUM(quantity), 0) AS logged_qty FROM job_materials WHERE job_id = ? AND material_id = ?")
          .get(input.jobId, input.materialId) as { logged_qty: number } | undefined);
    const billedForPart = allBilled.byPartId.get(input.materialId);
    if (
      billedForPart &&
      Number(totalLoggedRow?.logged_qty || 0) > 0 &&
      billedForPart.total_qty >= Number(totalLoggedRow?.logged_qty || 0) - 0.001
    ) {
      return {
        invoice_id: billedForPart.primary.invoice_id,
        invoice_identifier: billedForPart.primary.invoice_identifier,
        action: "already_billed",
      };
    }

    // Look for an open Draft invoice matching targetBillToType on this ticket
    const openDraft = hasInvoiceBillTo
      ? (db
          .prepare(
            `SELECT id, identifier, tax_rate FROM invoices
             WHERE job_id = ? AND status = 'draft' AND COALESCE(bill_to_type, 'customer') = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get(input.jobId, targetBillToType) as { id: string; identifier: string; tax_rate: number } | undefined)
      : (db
          .prepare(
            `SELECT id, identifier, tax_rate FROM invoices
             WHERE job_id = ? AND status = 'draft'
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get(input.jobId) as { id: string; identifier: string; tax_rate: number } | undefined);

    if (openDraft) {
      // 1. Check if a quote_line or manual line with the same `source_part_id` exists (link & lock, no duplicate!)
      const existingPartLine = db
        .prepare(
          `SELECT id, quantity, unit_price, source_type, is_locked_used_part, source_part_log_id, source_box_id
           FROM invoice_lines
           WHERE invoice_id = ?
             AND source_part_id = ?
             AND source_type IN ('quote_line', 'used_part', 'manual', 'flat_rate')
           ORDER BY is_locked_used_part DESC, rowid ASC
           LIMIT 1`,
        )
        .get(openDraft.id, input.materialId) as
        | {
            id: string;
            quantity: number;
            unit_price: number;
            source_type: string;
            is_locked_used_part: number;
            source_part_log_id: string | null;
            source_box_id: string | null;
          }
        | undefined;

      if (existingPartLine) {
        if (existingPartLine.is_locked_used_part === 0) {
          // Convert quote/manual line into locked used_part line without duplicating
          const nextQty = Math.max(Number(existingPartLine.quantity || 0), qty);
          const nextPrice = Number(existingPartLine.unit_price || 0) > 0 ? Number(existingPartLine.unit_price) : unitPrice;
          const nextTotal = Math.round(nextQty * nextPrice * 100) / 100;
          db.prepare(
            `UPDATE invoice_lines
             SET source_type = 'used_part',
                 is_locked_used_part = 1,
                 quantity = ?,
                 unit_price = ?,
                 total = ?,
                 source_part_log_id = COALESCE(source_part_log_id, ?),
                 source_box_id = COALESCE(source_box_id, ?)
             WHERE id = ?`,
          ).run(
            nextQty,
            nextPrice,
            nextTotal,
            input.sourcePartLogId ?? null,
            input.sourceBoxId ?? null,
            existingPartLine.id,
          );
          recalculateInvoiceTotalsSync(db, openDraft.id);
          return { invoice_id: openDraft.id, invoice_identifier: openDraft.identifier, action: "linked_existing_line" };
        }

        // Already a locked used_part line: if same log id, keep idempotent; else increment qty
        if (input.sourcePartLogId && existingPartLine.source_part_log_id === input.sourcePartLogId) {
          const nextTotal = Math.round(qty * Number(existingPartLine.unit_price || unitPrice) * 100) / 100;
          db.prepare("UPDATE invoice_lines SET quantity = ?, total = ? WHERE id = ?").run(
            qty,
            nextTotal,
            existingPartLine.id,
          );
          recalculateInvoiceTotalsSync(db, openDraft.id);
          return { invoice_id: openDraft.id, invoice_identifier: openDraft.identifier, action: "linked_existing_line" };
        }

        const nextQty = Math.round((Number(existingPartLine.quantity || 0) + qty) * 100) / 100;
        const nextPrice = Number(existingPartLine.unit_price || 0) > 0 ? Number(existingPartLine.unit_price) : unitPrice;
        const nextTotal = Math.round(nextQty * nextPrice * 100) / 100;
        db.prepare(
          `UPDATE invoice_lines
           SET quantity = ?, total = ?, source_box_id = COALESCE(source_box_id, ?)
           WHERE id = ?`,
        ).run(nextQty, nextTotal, input.sourceBoxId ?? null, existingPartLine.id);
        recalculateInvoiceTotalsSync(db, openDraft.id);
        return { invoice_id: openDraft.id, invoice_identifier: openDraft.identifier, action: "incremented_used_part" };
      }

      // Append new locked used_part line to existing open Draft
      const lineTotal = Math.round(qty * unitPrice * 100) / 100;
      if (hasLineBillTo) {
        db.prepare(
          `INSERT INTO invoice_lines
             (invoice_id, description, quantity, unit_price, total,
              source_type, source_part_id, source_part_log_id, source_box_id, is_locked_used_part, is_taxable, bill_to)
           VALUES (?, ?, ?, ?, ?, 'used_part', ?, ?, ?, 1, ?, ?)`,
        ).run(
          openDraft.id,
          input.description.trim() || "Used Part",
          qty,
          unitPrice,
          lineTotal,
          input.materialId,
          input.sourcePartLogId ?? null,
          input.sourceBoxId ?? null,
          lineTaxable,
          targetBillToType,
        );
      } else {
        db.prepare(
          `INSERT INTO invoice_lines
             (invoice_id, description, quantity, unit_price, total,
              source_type, source_part_id, source_part_log_id, source_box_id, is_locked_used_part, is_taxable)
           VALUES (?, ?, ?, ?, ?, 'used_part', ?, ?, ?, 1, ?)`,
        ).run(
          openDraft.id,
          input.description.trim() || "Used Part",
          qty,
          unitPrice,
          lineTotal,
          input.materialId,
          input.sourcePartLogId ?? null,
          input.sourceBoxId ?? null,
          lineTaxable,
        );
      }
      recalculateInvoiceTotalsSync(db, openDraft.id);
      return { invoice_id: openDraft.id, invoice_identifier: openDraft.identifier, action: "added_to_draft" };
    }

    // No open Draft invoice exists for targetBillToType -> spawn a NEW Draft invoice (never mutate issued/paid invoices)
    const identifier = nextPaddedInvoiceIdentifierSync(db);
    const dueDate = new Date(Date.now() + ws.default_payment_terms_days * 86400000).toISOString().split("T")[0];
    const lineTotal = Math.round(qty * unitPrice * 100) / 100;

    const created = hasInvoiceBillTo
      ? (db
          .prepare(
            `INSERT INTO invoices (
               identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date,
               bill_to_type, payer_id, claim_number, auth_number, auth_status
             )
             VALUES (?, ?, ?, 'draft', ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)
             RETURNING id, identifier`,
          )
          .get(
            identifier,
            targetCustomerId,
            job.id,
            lineTotal,
            targetTaxRate,
            lineTotal,
            targetBillToType === "payer"
              ? `Payer parts claim for ${job.identifier}`
              : `Parts used on ${job.identifier}`,
            dueDate,
            targetBillToType,
            targetPayerId,
            targetBillToType === "payer" ? String(job.warranty_claim_number || "") : "",
            targetBillToType === "payer" ? String(job.approval_number || "") : "",
            targetBillToType === "payer" ? "pending_estimate" : "none",
          ) as { id: string; identifier: string })
      : (db
          .prepare(
            `INSERT INTO invoices (identifier, customer_id, job_id, status, subtotal, tax_rate, tax_amount, total, notes, due_date)
             VALUES (?, ?, ?, 'draft', ?, ?, 0, ?, ?, ?)
             RETURNING id, identifier`,
          )
          .get(
            identifier,
            targetCustomerId,
            job.id,
            lineTotal,
            targetTaxRate,
            lineTotal,
            `Parts used on ${job.identifier}`,
            dueDate,
          ) as { id: string; identifier: string });

    if (hasLineBillTo) {
      db.prepare(
        `INSERT INTO invoice_lines
           (invoice_id, description, quantity, unit_price, total,
            source_type, source_part_id, source_part_log_id, source_box_id, is_locked_used_part, is_taxable, bill_to)
         VALUES (?, ?, ?, ?, ?, 'used_part', ?, ?, ?, 1, ?, ?)`,
      ).run(
        created.id,
        input.description.trim() || "Used Part",
        qty,
        unitPrice,
        lineTotal,
        input.materialId,
        input.sourcePartLogId ?? null,
        input.sourceBoxId ?? null,
        lineTaxable,
        targetBillToType,
      );
    } else {
      db.prepare(
        `INSERT INTO invoice_lines
           (invoice_id, description, quantity, unit_price, total,
            source_type, source_part_id, source_part_log_id, source_box_id, is_locked_used_part, is_taxable)
         VALUES (?, ?, ?, ?, ?, 'used_part', ?, ?, ?, 1, ?)`,
      ).run(
        created.id,
        input.description.trim() || "Used Part",
        qty,
        unitPrice,
        lineTotal,
        input.materialId,
        input.sourcePartLogId ?? null,
        input.sourceBoxId ?? null,
        lineTaxable,
      );
    }

    recalculateInvoiceTotalsSync(db, created.id);
    return { invoice_id: created.id, invoice_identifier: created.identifier, action: "created_draft" };
  });
}

/**
 * Part 3 — Reverse sync when a part is returned / marked unused:
 * - If the part is on a Draft invoice, decrements or deletes the line and recalculates totals.
 * - If the part is on an already-issued (`sent`/`partial`/`overdue`/`paid`) invoice, does NOT silently
 *   mutate the issued invoice; returns `{ blocked: true, invoice_identifier }` so the caller can
 *   prompt office review / credit memo handling.
 */
export async function unsyncUsedPartFromInvoice(input: {
  jobId: string;
  materialId?: string | null;
  sourcePartLogId?: string | null;
  quantity?: number;
  allowIssuedWarning?: boolean;
}): Promise<{
  ok: boolean;
  blocked?: boolean;
  invoice_id?: string;
  invoice_identifier?: string;
  message?: string;
}> {
  await ensureBillingPipelineSchema();
  const removeQty = Math.max(0.01, Number(input.quantity || 1));

  return runInTransactionSync((db) => {
    // 1. Check Draft invoice lines first
    const draftLine = db
      .prepare(
        `SELECT il.id, il.invoice_id, il.quantity, il.unit_price, i.identifier
         FROM invoice_lines il
         JOIN invoices i ON i.id = il.invoice_id
         WHERE i.job_id = ?
           AND i.status = 'draft'
           AND il.is_locked_used_part = 1
           AND (
             (? IS NOT NULL AND il.source_part_log_id = ?)
             OR (? IS NOT NULL AND il.source_part_id = ?)
           )
         ORDER BY i.created_at DESC, il.rowid DESC
         LIMIT 1`,
      )
      .get(
        input.jobId,
        input.sourcePartLogId ?? null,
        input.sourcePartLogId ?? null,
        input.materialId ?? null,
        input.materialId ?? null,
      ) as { id: string; invoice_id: string; quantity: number; unit_price: number; identifier: string } | undefined;

    if (draftLine) {
      const remainingQty = Math.round((Number(draftLine.quantity || 0) - removeQty) * 100) / 100;
      if (remainingQty <= 0.001) {
        db.prepare("DELETE FROM invoice_lines WHERE id = ?").run(draftLine.id);
      } else {
        const nextTotal = Math.round(remainingQty * Number(draftLine.unit_price || 0) * 100) / 100;
        db.prepare("UPDATE invoice_lines SET quantity = ?, total = ? WHERE id = ?").run(
          remainingQty,
          nextTotal,
          draftLine.id,
        );
      }
      recalculateInvoiceTotalsSync(db, draftLine.invoice_id);
      return { ok: true, invoice_id: draftLine.invoice_id, invoice_identifier: draftLine.identifier };
    }

    // 2. Check if the part is already billed on an issued invoice
    const issuedLine = db
      .prepare(
        `SELECT il.id, il.invoice_id, i.identifier, i.status
         FROM invoice_lines il
         JOIN invoices i ON i.id = il.invoice_id
         WHERE i.job_id = ?
           AND i.status NOT IN ('draft', 'cancelled')
           AND il.is_locked_used_part = 1
           AND (
             (? IS NOT NULL AND il.source_part_log_id = ?)
             OR (? IS NOT NULL AND il.source_part_id = ?)
           )
         ORDER BY i.created_at DESC
         LIMIT 1`,
      )
      .get(
        input.jobId,
        input.sourcePartLogId ?? null,
        input.sourcePartLogId ?? null,
        input.materialId ?? null,
        input.materialId ?? null,
      ) as { id: string; invoice_id: string; identifier: string; status: string } | undefined;

    if (issuedLine) {
      return {
        ok: Boolean(input.allowIssuedWarning),
        blocked: true,
        invoice_id: issuedLine.invoice_id,
        invoice_identifier: issuedLine.identifier,
        message: `This part is already billed on issued invoice ${issuedLine.identifier} (${issuedLine.status}). Office review is required to reopen or issue a credit memo.`,
      };
    }

    return { ok: true };
  });
}
