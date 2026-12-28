import { get, query, run } from "../db.js";
import { getWorkspaceSettings, type WorkspaceSettings } from "../fsm-auth-webhooks.js";
import { ensureCustomizationSchema } from "../fsm-customization.js";
import { parseCustomFieldsJson } from "../../shared/field-rules.js";

let serviceReportSchemaReady = false;

/**
 * Idempotently adds the 6 gated Service Report tracking columns to `jobs`.
 * Existing tickets default safely to `service_report_published = 0` (Hidden).
 */
export async function ensureServiceReportSchema(): Promise<void> {
  if (serviceReportSchemaReady) return;
  try {
    const cols = await query<{ name: string }>("PRAGMA table_info(jobs)");
    const colNames = new Set(cols.map((c) => c.name));

    if (!colNames.has("service_report_published")) {
      await run("ALTER TABLE jobs ADD COLUMN service_report_published INTEGER NOT NULL DEFAULT 0");
    }
    if (!colNames.has("service_report_published_at")) {
      await run("ALTER TABLE jobs ADD COLUMN service_report_published_at TEXT");
    }
    if (!colNames.has("service_report_published_by_user_id")) {
      await run("ALTER TABLE jobs ADD COLUMN service_report_published_by_user_id TEXT");
    }
    if (!colNames.has("service_report_sent_at")) {
      await run("ALTER TABLE jobs ADD COLUMN service_report_sent_at TEXT");
    }
    if (!colNames.has("service_report_sent_by_user_id")) {
      await run("ALTER TABLE jobs ADD COLUMN service_report_sent_by_user_id TEXT");
    }
    if (!colNames.has("service_report_updated_since_publish")) {
      await run("ALTER TABLE jobs ADD COLUMN service_report_updated_since_publish INTEGER NOT NULL DEFAULT 0");
    }
    serviceReportSchemaReady = true;
  } catch (err) {
    console.error("Service Report schema migration error:", err);
  }
}

export function resetServiceReportSchemaFlagForTests(): void {
  serviceReportSchemaReady = false;
}

/**
 * When a ticket's notes, photos, or checklist items are edited after
 * `service_report_published = 1`, flag `service_report_updated_since_publish = 1`
 * without silently firing any customer email.
 */
export async function markServiceReportUpdatedIfPublished(jobId: string): Promise<void> {
  if (!jobId) return;
  await ensureServiceReportSchema();
  await run(
    `UPDATE jobs
     SET service_report_updated_since_publish = 1
     WHERE id = ? AND COALESCE(service_report_published, 0) = 1`,
    [jobId],
  );
}

export interface ServiceReportStatusInfo {
  ticket_id: string;
  service_report_published: boolean;
  service_report_published_at: string | null;
  service_report_published_by_user_id: string | null;
  service_report_published_by_name: string | null;
  service_report_sent_at: string | null;
  service_report_sent_by_user_id: string | null;
  service_report_sent_by_name: string | null;
  service_report_updated_since_publish: boolean;
}

export interface ServiceReportBundle {
  job: {
    id: string;
    identifier: string;
    status: string;
    scheduled_date: string;
    scheduled_time: string;
    duration: number;
    address: string;
    notes: string;
    completion_notes: string;
    en_route_at: string | null;
    started_at: string | null;
    completed_at: string | null;
    customer_id: string;
    customer_name: string;
    customer_email: string;
    customer_phone: string;
    customer_address: string;
    technician_name: string | null;
    service_type_name: string | null;
    asset_name: string | null;
    asset_manufacturer: string | null;
    asset_model: string | null;
    asset_serial_number: string | null;
    service_report_published: number;
    service_report_published_at: string | null;
    service_report_published_by_user_id: string | null;
    service_report_published_by_name: string | null;
    service_report_sent_at: string | null;
    service_report_sent_by_user_id: string | null;
    service_report_sent_by_name: string | null;
    service_report_updated_since_publish: number;
  };
  checklist: Array<{ id: string; label: string; checked: number }>;
  materials: Array<{
    id: string;
    quantity: number;
    material_name: string;
    material_unit: string;
    material_sku: string;
  }>;
  jobNotes: Array<{ id: string; content: string; created_at: string }>;
  photos: Array<{ id: string; category: string; caption: string; created_at: string }>;
  customFields: Array<{ field_key: string; label: string; value: string }>;
  signature: { signer_name: string; signed_at: string } | null;
  workspace: WorkspaceSettings;
}

export async function loadServiceReportBundle(jobId: string): Promise<ServiceReportBundle | null> {
  await ensureServiceReportSchema();
  await ensureCustomizationSchema();
  const job = await get<ServiceReportBundle["job"] & { custom_fields_json?: string }>(
    `SELECT j.id, j.identifier, j.status, j.scheduled_date, j.scheduled_time, j.duration,
            COALESCE(j.address, '') AS address,
            COALESCE(j.notes, '') AS notes,
            COALESCE(j.completion_notes, '') AS completion_notes,
            COALESCE(j.custom_fields, '{}') AS custom_fields_json,
            j.en_route_at, j.started_at, j.completed_at,
            j.customer_id,
            COALESCE(c.name, 'Customer') AS customer_name,
            COALESCE(c.email, '') AS customer_email,
            COALESCE(c.phone, '') AS customer_phone,
            TRIM(COALESCE(c.address, '') || CASE WHEN COALESCE(c.city, '') != '' THEN ', ' || c.city ELSE '' END || CASE WHEN COALESCE(c.state, '') != '' THEN ', ' || c.state ELSE '' END || CASE WHEN COALESCE(c.zip, '') != '' THEN ' ' || c.zip ELSE '' END) AS customer_address,
            t.name AS technician_name,
            st.name AS service_type_name,
            a.name AS asset_name,
            a.manufacturer AS asset_manufacturer,
            a.model AS asset_model,
            a.serial_number AS asset_serial_number,
            COALESCE(j.service_report_published, 0) AS service_report_published,
            j.service_report_published_at,
            j.service_report_published_by_user_id,
            COALESCE(u_pub.display_name, u_pub.username) AS service_report_published_by_name,
            j.service_report_sent_at,
            j.service_report_sent_by_user_id,
            COALESCE(u_sent.display_name, u_sent.username) AS service_report_sent_by_name,
            COALESCE(j.service_report_updated_since_publish, 0) AS service_report_updated_since_publish
     FROM jobs j
     LEFT JOIN customers c ON c.id = j.customer_id
     LEFT JOIN technicians t ON t.id = j.technician_id
     LEFT JOIN service_types st ON st.id = j.service_type_id
     LEFT JOIN assets a ON a.id = j.asset_id
     LEFT JOIN users u_pub ON u_pub.id = j.service_report_published_by_user_id
     LEFT JOIN users u_sent ON u_sent.id = j.service_report_sent_by_user_id
     WHERE j.id = ?`,
    [jobId],
  );
  if (!job) return null;

  const [checklist, materials, jobNotes, photos, signature, workspace, visibleFieldDefs] = await Promise.all([
    query<{ id: string; label: string; checked: number }>(
      "SELECT id, label, checked FROM job_checklist WHERE job_id = ? ORDER BY sort_order ASC, rowid ASC",
      [jobId],
    ),
    query<{ id: string; quantity: number; material_name: string; material_unit: string; material_sku: string }>(
      `SELECT jm.id, jm.quantity, COALESCE(m.name, 'Part') AS material_name,
              COALESCE(m.unit, 'ea') AS material_unit, COALESCE(m.sku, '') AS material_sku
       FROM job_materials jm
       LEFT JOIN materials m ON m.id = jm.material_id
       WHERE jm.job_id = ?
       ORDER BY jm.rowid ASC`,
      [jobId],
    ),
    query<{ id: string; content: string; created_at: string }>(
      "SELECT id, content, created_at FROM job_notes WHERE job_id = ? ORDER BY created_at ASC",
      [jobId],
    ),
    query<{ id: string; category: string; caption: string; created_at: string }>(
      "SELECT id, category, COALESCE(caption, '') AS caption, created_at FROM job_photos WHERE job_id = ? ORDER BY created_at ASC",
      [jobId],
    ),
    get<{ signer_name: string; signed_at: string }>(
      "SELECT signer_name, signed_at FROM job_signatures WHERE job_id = ?",
      [jobId],
    ),
    getWorkspaceSettings(),
    query<{ field_key: string; label: string }>(
      `SELECT field_key, display_label AS label
       FROM custom_field_definitions
       WHERE entity_type = 'job' AND is_active = 1 AND COALESCE(show_on_portal_pdf, 0) = 1
       ORDER BY sort_order ASC, display_label ASC`,
    ).catch(() => [] as Array<{ field_key: string; label: string }>),
  ]);

  const parsedCf = parseCustomFieldsJson(job.custom_fields_json || "{}");
  const customFields: Array<{ field_key: string; label: string; value: string }> = [];
  for (const def of visibleFieldDefs) {
    const raw = parsedCf[def.field_key];
    if (raw === undefined || raw === null || raw === "") continue;
    const formatted = typeof raw === "boolean" ? (raw ? "Yes" : "No") : String(raw).trim();
    if (formatted) {
      customFields.push({ field_key: def.field_key, label: def.label, value: formatted });
    }
  }

  return {
    job,
    checklist,
    materials,
    jobNotes,
    photos,
    customFields,
    signature: signature ?? null,
    workspace,
  };
}

// ── Standards-Compliant Zero-Dependency PDF 1.4 Builder ────────────

function pdfEscapeText(input: string): string {
  // Normalize smart quotes/dashes and restrict to printable WinAnsi ASCII range so built-in Helvetica renders reliably
  const ascii = String(input || "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2022/g, "*")
    .replace(/\u00B7/g, "|")
    .replace(/[^\x20-\x7E]/g, " ");
  return ascii.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function wrapText(text: string, maxChars: number): string[] {
  const paragraphs = String(text || "").replace(/\r\n/g, "\n").split("\n");
  const lines: string[] = [];
  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      lines.push("");
      continue;
    }
    const words = trimmed.split(/\s+/);
    let current = "";
    for (const word of words) {
      if (!current) {
        current = word;
      } else if (current.length + 1 + word.length <= maxChars) {
        current += ` ${word}`;
      } else {
        lines.push(current);
        current = word;
      }
      while (current.length > maxChars) {
        lines.push(current.slice(0, maxChars));
        current = current.slice(maxChars);
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

interface PdfLineOp {
  font: "F1" | "F2"; // F1 = Helvetica, F2 = Helvetica-Bold
  size: number;
  text: string;
  color?: [number, number, number];
  indent?: number;
  spaceAfter?: number;
  ruleBelow?: boolean;
}

/**
 * Generates a real multi-page-capable PDF 1.4 binary buffer for a ticket's Service Report.
 * Suitable for both direct `application/pdf` portal/staff downloads and SMTP email attachments.
 */
export function generateServiceReportPdf(bundle: ServiceReportBundle): Buffer {
  const { job, checklist, materials, jobNotes, photos, customFields = [], signature, workspace } = bundle;
  const company = workspace.company_name || "Rikin";
  const tagline = workspace.company_tagline || "Field Service Report";
  const supportLine = [workspace.support_phone, workspace.support_email].filter(Boolean).join(" | ");
  const addressLine = (workspace.company_address || "").trim();
  const credentialsLine = [
    workspace.company_license_number ? `License #${workspace.company_license_number}` : "",
    workspace.company_epa_number ? `EPA #${workspace.company_epa_number}` : "",
  ]
    .filter(Boolean)
    .join(" | ");

  const ops: PdfLineOp[] = [];

  // Header
  ops.push({ font: "F2", size: 18, text: company, color: [0.06, 0.09, 0.16], spaceAfter: 4 });
  ops.push({ font: "F1", size: 10, text: tagline, color: [0.35, 0.4, 0.48], spaceAfter: 2 });
  if (addressLine) {
    ops.push({ font: "F1", size: 9, text: addressLine, color: [0.42, 0.47, 0.55], spaceAfter: 2 });
  }
  if (supportLine) {
    ops.push({ font: "F1", size: 9, text: supportLine, color: [0.42, 0.47, 0.55], spaceAfter: credentialsLine ? 2 : 8 });
  }
  if (credentialsLine) {
    ops.push({ font: "F1", size: 8.5, text: credentialsLine, color: [0.35, 0.4, 0.48], spaceAfter: 8 });
  }
  ops.push({
    font: "F2",
    size: 13,
    text: `SERVICE REPORT - ${job.identifier} (${job.status.replaceAll("_", " ").toUpperCase()})`,
    color: [0.12, 0.25, 0.65],
    spaceAfter: 10,
    ruleBelow: true,
  });

  // Visit & Customer Summary
  const addr = job.address || job.customer_address || "On file";
  const summaryRows: Array<[string, string]> = [
    ["Customer:", job.customer_name || "Customer"],
    ["Service Address:", addr],
    ["Phone / Email:", [job.customer_phone, job.customer_email].filter(Boolean).join(" | ") || "N/A"],
    ["Service Date:", `${job.scheduled_date} at ${job.scheduled_time} (${job.duration} min)`],
    ["Technician:", job.technician_name || "Service Team"],
    ["Service Type:", job.service_type_name || "Service Visit"],
  ];
  const equipLabel = [job.asset_manufacturer, job.asset_name, job.asset_model].filter(Boolean).join(" ");
  if (equipLabel || job.asset_serial_number) {
    summaryRows.push([
      "Equipment:",
      [equipLabel, job.asset_serial_number ? `S/N: ${job.asset_serial_number}` : ""].filter(Boolean).join(" | "),
    ]);
  }
  for (const [label, val] of summaryRows) {
    const wrapped = wrapText(`${label} ${val}`, 86);
    wrapped.forEach((line, idx) => {
      ops.push({
        font: idx === 0 ? "F1" : "F1",
        size: 10,
        text: line,
        color: [0.1, 0.14, 0.22],
        indent: idx === 0 ? 0 : 12,
        spaceAfter: 3,
      });
    });
  }
  ops.push({ font: "F1", size: 6, text: "", spaceAfter: 6, ruleBelow: true });

  // Technician Findings & Resolution Notes
  ops.push({ font: "F2", size: 11, text: "Technician Summary & Resolution", color: [0.06, 0.09, 0.16], spaceAfter: 5 });
  const notesBody = [
    job.completion_notes?.trim() ? `Resolution: ${job.completion_notes.trim()}` : "",
    job.notes?.trim() ? `Service Notes: ${job.notes.trim()}` : "",
    ...jobNotes.map((n) => `Note: ${n.content.trim()}`),
  ].filter(Boolean);

  if (notesBody.length === 0) {
    ops.push({ font: "F1", size: 10, text: "Work performed as scheduled.", color: [0.35, 0.4, 0.48], spaceAfter: 8 });
  } else {
    for (const block of notesBody) {
      for (const line of wrapText(block, 84)) {
        ops.push({ font: "F1", size: 10, text: line, color: [0.12, 0.16, 0.24], indent: 6, spaceAfter: 3 });
      }
      ops.push({ font: "F1", size: 4, text: "", spaceAfter: 3 });
    }
  }

  // Checklist
  if (checklist.length > 0) {
    ops.push({ font: "F2", size: 11, text: `Service Checklist (${checklist.filter((c) => c.checked).length}/${checklist.length} Completed)`, color: [0.06, 0.09, 0.16], spaceAfter: 5 });
    for (const item of checklist) {
      const mark = item.checked ? "[X]" : "[ ]";
      for (const line of wrapText(`${mark} ${item.label}`, 82)) {
        ops.push({ font: "F1", size: 10, text: line, color: [0.12, 0.16, 0.24], indent: 8, spaceAfter: 3 });
      }
    }
    ops.push({ font: "F1", size: 6, text: "", spaceAfter: 6 });
  }

  // Materials / Parts Used
  if (materials.length > 0) {
    ops.push({ font: "F2", size: 11, text: "Parts & Materials Used", color: [0.06, 0.09, 0.16], spaceAfter: 5 });
    for (const m of materials) {
      const sku = m.material_sku ? ` (${m.material_sku})` : "";
      const line = `- ${m.quantity} ${m.material_unit} x ${m.material_name}${sku}`;
      for (const w of wrapText(line, 82)) {
        ops.push({ font: "F1", size: 10, text: w, color: [0.12, 0.16, 0.24], indent: 8, spaceAfter: 3 });
      }
    }
    ops.push({ font: "F1", size: 6, text: "", spaceAfter: 6 });
  }

  // Photo Documentation Summary
  if (photos.length > 0) {
    ops.push({ font: "F2", size: 11, text: `Photo Documentation (${photos.length} Photo${photos.length === 1 ? "" : "s"} On File)`, color: [0.06, 0.09, 0.16], spaceAfter: 5 });
    for (const p of photos.slice(0, 12)) {
      const label = p.category.replaceAll("_", " ").toUpperCase();
      const desc = p.caption ? `${label}: ${p.caption}` : `${label} photo captured`;
      for (const w of wrapText(`- ${desc}`, 82)) {
        ops.push({ font: "F1", size: 9.5, text: w, color: [0.22, 0.27, 0.35], indent: 8, spaceAfter: 2.5 });
      }
    }
    ops.push({ font: "F1", size: 6, text: "", spaceAfter: 6 });
  }

  // Customer-Visible Custom Fields (show_on_portal_pdf = 1)
  if (customFields.length > 0) {
    ops.push({ font: "F2", size: 11, text: "Additional Service Details", color: [0.06, 0.09, 0.16], spaceAfter: 5 });
    for (const cf of customFields) {
      for (const line of wrapText(`${cf.label}: ${cf.value}`, 84)) {
        ops.push({ font: "F1", size: 10, text: line, color: [0.12, 0.16, 0.24], indent: 6, spaceAfter: 3 });
      }
    }
    ops.push({ font: "F1", size: 6, text: "", spaceAfter: 6 });
  }

  // Customer Sign-Off
  ops.push({ font: "F1", size: 4, text: "", spaceAfter: 4, ruleBelow: true });
  ops.push({ font: "F2", size: 11, text: "Customer Authorization & Sign-Off", color: [0.06, 0.09, 0.16], spaceAfter: 4 });
  if (signature) {
    const signedTime = signature.signed_at ? new Date(signature.signed_at).toLocaleString() : "Recorded";
    ops.push({
      font: "F1",
      size: 10,
      text: `Signed electronically by ${signature.signer_name} on ${signedTime}.`,
      color: [0.08, 0.45, 0.22],
      indent: 6,
      spaceAfter: 6,
    });
  } else {
    ops.push({
      font: "F1",
      size: 10,
      text: "No customer signature recorded on this visit.",
      color: [0.42, 0.47, 0.55],
      indent: 6,
      spaceAfter: 6,
    });
  }

  // Legal Disclaimers & Warranty Terms (when configured)
  const termsBlocks = [
    workspace.terms_diagnostic_fee ? `Diagnostic Fee Disclosure: ${workspace.terms_diagnostic_fee}` : "",
    workspace.terms_invoice_warranty ? `Warranty & Service Terms: ${workspace.terms_invoice_warranty}` : "",
  ].filter(Boolean);
  if (termsBlocks.length > 0) {
    ops.push({ font: "F1", size: 4, text: "", spaceAfter: 4, ruleBelow: true });
    ops.push({ font: "F2", size: 9.5, text: "Terms & Disclosures", color: [0.22, 0.27, 0.35], spaceAfter: 3 });
    for (const block of termsBlocks) {
      for (const line of wrapText(block, 92)) {
        ops.push({ font: "F1", size: 8.5, text: line, color: [0.35, 0.4, 0.48], indent: 4, spaceAfter: 2.5 });
      }
      ops.push({ font: "F1", size: 3, text: "", spaceAfter: 2 });
    }
  }

  // Paginate onto US Letter (612 x 792 pt)
  const PAGE_W = 612;
  const PAGE_H = 792;
  const MARGIN_X = 48;
  const TOP_Y = 744;
  const BOTTOM_Y = 58;

  const pages: string[][] = [];
  let currentStreams: string[] = [];
  let y = TOP_Y;

  const pushNewPage = () => {
    if (currentStreams.length > 0) pages.push(currentStreams);
    currentStreams = [];
    y = TOP_Y;
  };

  for (const op of ops) {
    const lineHeight = op.size * 1.25;
    if (y - lineHeight < BOTTOM_Y) {
      pushNewPage();
    }
    if (op.text) {
      const [r, g, b] = op.color ?? [0.1, 0.14, 0.22];
      const x = MARGIN_X + (op.indent || 0);
      currentStreams.push(
        `BT /${op.font} ${op.size.toFixed(1)} Tf ${r.toFixed(2)} ${g.toFixed(2)} ${b.toFixed(2)} rg ${x.toFixed(1)} ${y.toFixed(1)} Td (${pdfEscapeText(op.text)}) Tj ET`,
      );
    }
    y -= lineHeight + (op.spaceAfter ?? 2);
    if (op.ruleBelow) {
      const ruleY = y + 4;
      currentStreams.push(
        `0.85 0.88 0.92 RG 0.75 w ${MARGIN_X} ${ruleY.toFixed(1)} m ${PAGE_W - MARGIN_X} ${ruleY.toFixed(1)} l S`,
      );
      y -= 6;
    }
  }
  if (currentStreams.length > 0 || pages.length === 0) {
    pages.push(currentStreams);
  }

  // Add subtle footer to every page
  const generatedDate = new Date().toISOString().slice(0, 10);
  pages.forEach((stream, idx) => {
    const footerText = `${company} Service Report | ${job.identifier} | Generated ${generatedDate} | Page ${idx + 1} of ${pages.length}`;
    stream.push(
      `BT /F1 8.0 Tf 0.48 0.53 0.60 rg ${MARGIN_X} 32.0 Td (${pdfEscapeText(footerText)}) Tj ET`,
    );
  });

  // Assemble PDF object graph
  // 1: Catalog, 2: Pages, 3: Helvetica, 4: Helvetica-Bold, then per page: Page obj + Content stream obj
  const objects: string[] = [];
  const pageObjIds: number[] = [];

  // Placeholder slots 1..4
  objects.push(""); // 1
  objects.push(""); // 2
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"); // 3
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>"); // 4

  for (const streamLines of pages) {
    const contentBody = streamLines.join("\n");
    const contentBytes = Buffer.byteLength(contentBody, "utf8");
    const contentObjId = objects.length + 1;
    objects.push(`<< /Length ${contentBytes} >>\nstream\n${contentBody}\nendstream`);

    const pageObjId = objects.length + 1;
    pageObjIds.push(pageObjId);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObjId} 0 R >>`,
    );
  }

  objects[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[1] = `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageObjIds.length} >>`;

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "binary")];
  const offsets: number[] = [0];
  let byteOffset = chunks[0].length;

  objects.forEach((body, idx) => {
    const objId = idx + 1;
    offsets.push(byteOffset);
    const objStr = `${objId} 0 obj\n${body}\nendobj\n`;
    const buf = Buffer.from(objStr, "utf8");
    chunks.push(buf);
    byteOffset += buf.length;
  });

  const xrefOffset = byteOffset;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n`, "0000000000 65535 f \n"];
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xrefLines.join("") + trailer, "utf8"));

  return Buffer.concat(chunks);
}
