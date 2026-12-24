import { OpenAPIHono } from "../app-factory.js";
import { get, run } from "../db.js";
import { getOrCreatePortalToken } from "../fsm-suite.js";
import { checkPermission, isAgentBypassRequest } from "../middleware/permissions.js";
import { emitRealtimeEvent } from "../lib/realtime-bus.js";
import { resolveSafeAppOrigin } from "../lib/stripe-config.js";
import {
  buildBrandEmailShell,
  deliverEmailWithFallback,
  insertNotificationLog,
} from "../lib/notifications.js";
import {
  ensureServiceReportSchema,
  generateServiceReportPdf,
  loadServiceReportBundle,
} from "../lib/service-report-pdf.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PORTAL_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

function escapeHtml(raw: string): string {
  return String(raw || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatStatusResponse(bundle: NonNullable<Awaited<ReturnType<typeof loadServiceReportBundle>>>) {
  const { job, workspace } = bundle;
  return {
    ticket_id: job.id,
    job_identifier: job.identifier,
    customer_name: job.customer_name,
    customer_email: job.customer_email,
    company_name: workspace.company_name || "Rikin",
    service_report_published: Number(job.service_report_published || 0) === 1,
    service_report_published_at: job.service_report_published_at || null,
    service_report_published_by_user_id: job.service_report_published_by_user_id || null,
    service_report_published_by_name: job.service_report_published_by_name || null,
    service_report_sent_at: job.service_report_sent_at || null,
    service_report_sent_by_user_id: job.service_report_sent_by_user_id || null,
    service_report_sent_by_name: job.service_report_sent_by_name || null,
    service_report_updated_since_publish: Number(job.service_report_updated_since_publish || 0) === 1,
  };
}

export const serviceReportsApp = new OpenAPIHono();

// ── 1. Staff: GET /api/tickets/:id/service-report/status ─────────────
serviceReportsApp.get("/api/tickets/:id/service-report/status", async (c) => {
  const { session, errorResponse } = await checkPermission(c, [
    "tab.jobs",
    "action.report.publish",
    "action.report.send",
  ]);
  if (errorResponse) return errorResponse;

  const ticketId = c.req.param("id");
  if (!UUID_RE.test(ticketId)) return c.json({ error: "Invalid ticket id." }, 400);

  const bundle = await loadServiceReportBundle(ticketId);
  if (!bundle) return c.json({ error: "Ticket not found." }, 404);

  const agentBypass = isAgentBypassRequest(c);
  const canPublish = !session
    ? agentBypass
    : Boolean(session.isSystemAdmin || session.effectivePermissions["action.report.publish"] === true);
  const canSend = !session
    ? agentBypass
    : Boolean(session.isSystemAdmin || session.effectivePermissions["action.report.send"] === true);

  return c.json(
    {
      ...formatStatusResponse(bundle),
      can_publish: canPublish,
      can_send: canSend,
    },
    200,
  );
});

// ── 2. Staff: POST /api/tickets/:id/service-report/publish ───────────
serviceReportsApp.post("/api/tickets/:id/service-report/publish", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.report.publish");
  if (errorResponse) return errorResponse;

  const ticketId = c.req.param("id");
  if (!UUID_RE.test(ticketId)) return c.json({ error: "Invalid ticket id." }, 400);

  const body = (await c.req.json().catch(() => null)) as { published?: unknown } | null;
  if (!body || typeof body.published !== "boolean") {
    return c.json({ error: "Request body must include { published: boolean }." }, 400);
  }

  await ensureServiceReportSchema();
  const exists = await get<{ id: string }>("SELECT id FROM jobs WHERE id = ?", [ticketId]);
  if (!exists) return c.json({ error: "Ticket not found." }, 404);

  if (body.published) {
    await run(
      `UPDATE jobs
       SET service_report_published = 1,
           service_report_published_at = datetime('now'),
           service_report_published_by_user_id = ?,
           service_report_updated_since_publish = 0,
           updated_at = datetime('now')
       WHERE id = ?`,
      [session?.userId ?? null, ticketId],
    );
  } else {
    await run(
      `UPDATE jobs
       SET service_report_published = 0,
           service_report_updated_since_publish = 0,
           updated_at = datetime('now')
       WHERE id = ?`,
      [ticketId],
    );
  }

  const bundle = await loadServiceReportBundle(ticketId);
  await emitRealtimeEvent({ type: "ticket.updated", id: ticketId });

  return c.json({ ok: true, ...(bundle ? formatStatusResponse(bundle) : {}) }, 200);
});

// ── 3. Staff: POST /api/tickets/:id/service-report/send ──────────────
serviceReportsApp.post("/api/tickets/:id/service-report/send", async (c) => {
  const { session, errorResponse } = await checkPermission(c, "action.report.send");
  if (errorResponse) return errorResponse;

  const ticketId = c.req.param("id");
  if (!UUID_RE.test(ticketId)) return c.json({ error: "Invalid ticket id." }, 400);

  const body = (await c.req.json().catch(() => ({}))) as {
    subject?: string;
    note?: string;
    include_portal_link?: boolean;
    email?: string;
  };

  const bundle = await loadServiceReportBundle(ticketId);
  if (!bundle) return c.json({ error: "Ticket not found." }, 404);

  const recipientEmail = String(body.email || bundle.job.customer_email || "").trim();
  if (!recipientEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
    return c.json(
      { error: "Customer does not have a valid email address on file. Add an email or publish to portal instead." },
      400,
    );
  }

  const company = bundle.workspace.company_name || "Rikin";
  const subject =
    String(body.subject || "").trim().slice(0, 180) ||
    `Service Report Ready: ${bundle.job.identifier} — ${company}`;
  const personalNote = String(body.note || "").trim().slice(0, 1500);
  const includePortalLink = body.include_portal_link !== false;

  const origin = resolveSafeAppOrigin(c);
  let portalUrl = "";
  if (includePortalLink && bundle.job.customer_id) {
    const portalToken = await getOrCreatePortalToken(bundle.job.customer_id, bundle.job.id);
    portalUrl = `${origin}/portal/${portalToken}`;
  }

  const pdfBuffer = generateServiceReportPdf(bundle);
  const safeId = bundle.job.identifier.replace(/[^A-Za-z0-9_-]/g, "_");
  const pdfFilename = `Service-Report-${safeId}.pdf`;

  const textLines = [
    `Hi ${bundle.job.customer_name || "Customer"},`,
    "",
    `Your Service Report PDF for ticket ${bundle.job.identifier} (${bundle.job.scheduled_date}) is attached.`,
    personalNote ? `\nNote from ${company}:\n${personalNote}` : "",
    portalUrl ? `\nView online in your Customer Portal: ${portalUrl}` : "",
  ].filter(Boolean);

  const noteHtml = personalNote
    ? `<div style="margin:14px 0;padding:12px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;font-size:13.5px;line-height:1.55;color:#0f172a;white-space:pre-line;">${escapeHtml(personalNote)}</div>`
    : "";

  const effectiveLogoPath = bundle.workspace.logo_light_url || "/assets/aistudio/1797393625025_5df67f48.jpg";
  const logoAbsoluteUrl = origin ? `${origin}${effectiveLogoPath}` : effectiveLogoPath;

  const html = buildBrandEmailShell({
    ws: bundle.workspace,
    logoAbsoluteUrl,
    preheader: `Service Report PDF attached for ${bundle.job.identifier}`,
    eyebrow: "Service Report",
    headline: `Service Report — ${bundle.job.identifier}`,
    bodyHtml: `
      <p style="margin:0 0 12px 0;font-size:14px;line-height:1.55;color:#334155;">
        Hi ${escapeHtml(bundle.job.customer_name || "Customer")}, your completed Service Report PDF for ticket <strong>${escapeHtml(bundle.job.identifier)}</strong> is attached to this email.
      </p>
      ${noteHtml}
    `,
    ctaLabel: portalUrl ? "View Report in Customer Portal" : undefined,
    ctaUrl: portalUrl || undefined,
  });

  const delivery = await deliverEmailWithFallback({
    to: recipientEmail,
    subject,
    text: textLines.join("\n"),
    html,
    attachments: [
      {
        filename: pdfFilename,
        content: pdfBuffer,
        contentType: "application/pdf",
      },
    ],
    jobId: bundle.job.id,
    jobIdentifier: bundle.job.identifier,
    customerId: bundle.job.customer_id,
    customerName: bundle.job.customer_name,
    templateKey: "service_report_sent",
    portalUrl,
  });

  // Always record in notification_logs for ticket audit trail
  await insertNotificationLog({
    jobId: bundle.job.id,
    customerId: bundle.job.customer_id,
    channel: "email",
    eventType: "service_report_sent",
    recipient: recipientEmail,
    status: delivery.status === "sent" ? "sent" : delivery.status === "failed" ? "failed" : "skipped",
    providerMessageId: delivery.providerMessageId || pdfFilename,
    errorMessage: delivery.errorMessage || "",
  });

  // Also log to outbound_messages when table exists
  try {
    await run(
      `INSERT INTO outbound_messages
        (customer_id, job_id, channel, recipient, template_key, subject, body, status, delivery_note, sent_by)
       VALUES (?, ?, 'email', ?, 'service_report_sent', ?, ?, ?, ?, ?)`,
      [
        bundle.job.customer_id,
        bundle.job.id,
        recipientEmail,
        subject,
        `${textLines.join("\n")} [Attachment: ${pdfFilename}]`,
        delivery.status === "sent" ? "sent" : delivery.status === "failed" ? "failed" : "logged",
        delivery.errorMessage || (delivery.status === "sent" ? `Sent via ${delivery.provider}` : "Logged (SMTP not enabled)"),
        session?.displayName || session?.username || "Staff",
      ],
    );
  } catch {
    // outbound_messages table may not be initialized in minimal test setups
  }

  if (delivery.status === "failed") {
    return c.json(
      {
        error: delivery.errorMessage || "Failed to email Service Report PDF.",
        delivery_status: delivery.status,
      },
      502,
    );
  }

  // Sending automatically publishes to the portal and resets updated_since_publish
  await run(
    `UPDATE jobs
     SET service_report_published = 1,
         service_report_published_at = COALESCE(service_report_published_at, datetime('now')),
         service_report_published_by_user_id = COALESCE(service_report_published_by_user_id, ?),
         service_report_sent_at = datetime('now'),
         service_report_sent_by_user_id = ?,
         service_report_updated_since_publish = 0,
         updated_at = datetime('now')
     WHERE id = ?`,
    [session?.userId ?? null, session?.userId ?? null, ticketId],
  );

  const updatedBundle = await loadServiceReportBundle(ticketId);
  await emitRealtimeEvent({ type: "ticket.updated", id: ticketId });

  return c.json(
    {
      ok: true,
      to: recipientEmail,
      filename: pdfFilename,
      pdf_bytes: pdfBuffer.byteLength,
      delivery_status: delivery.status,
      provider: delivery.provider,
      message:
        delivery.status === "sent"
          ? `Service Report PDF sent to ${recipientEmail} and published to portal.`
          : `Service Report PDF published to portal and logged for ${recipientEmail} (configure SMTP in Settings to deliver emails externally).`,
      ...(updatedBundle ? formatStatusResponse(updatedBundle) : {}),
    },
    200,
  );
});

// ── 4. Staff: GET /api/tickets/:id/service-report.pdf ────────────────
serviceReportsApp.get("/api/tickets/:id/service-report.pdf", async (c) => {
  const { errorResponse } = await checkPermission(c, [
    "tab.jobs",
    "action.report.publish",
    "action.report.send",
    "action.data.export",
  ]);
  if (errorResponse) return errorResponse;

  const ticketId = c.req.param("id");
  if (!UUID_RE.test(ticketId)) return c.json({ error: "Invalid ticket id." }, 400);

  const bundle = await loadServiceReportBundle(ticketId);
  if (!bundle) return c.json({ error: "Ticket not found." }, 404);

  const pdfBuffer = generateServiceReportPdf(bundle);
  const safeId = bundle.job.identifier.replace(/[^A-Za-z0-9_-]/g, "_");
  return new Response(new Uint8Array(pdfBuffer), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="Service-Report-${safeId}.pdf"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
});

// ── 5. Public Customer Portal Gated PDF Download ─────────────────────
serviceReportsApp.get("/api/portal/:token/jobs/:jobId/service-report.pdf", async (c) => {
  const token = c.req.param("token");
  const jobId = c.req.param("jobId");

  if (!PORTAL_TOKEN_RE.test(token) || !UUID_RE.test(jobId)) {
    return c.json({ error: "Invalid portal link or ticket identifier." }, 400);
  }

  const link = await get<{ customer_id: string; revoked: number; expires_at: string | null }>(
    "SELECT customer_id, revoked, expires_at FROM portal_tokens WHERE token = ?",
    [token],
  );
  if (!link || link.revoked) {
    return c.json({ error: "This customer link is no longer active." }, 404);
  }
  if (link.expires_at && Date.parse(link.expires_at) < Date.now()) {
    return c.json({ error: "This customer link has expired." }, 410);
  }

  const bundle = await loadServiceReportBundle(jobId);
  if (!bundle || bundle.job.customer_id !== link.customer_id) {
    return c.json({ error: "Service ticket not found for this customer." }, 404);
  }

  // Strict server-side gating: block direct URL access whenever unpublished
  if (Number(bundle.job.service_report_published || 0) !== 1) {
    return c.json(
      { error: "This Service Report is not published yet. Please contact our office for assistance." },
      403,
    );
  }

  const pdfBuffer = generateServiceReportPdf(bundle);
  const safeId = bundle.job.identifier.replace(/[^A-Za-z0-9_-]/g, "_");
  return new Response(new Uint8Array(pdfBuffer), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="Service-Report-${safeId}.pdf"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
});
