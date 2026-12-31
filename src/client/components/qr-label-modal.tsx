import { useEffect, useState } from "preact/hooks";
import QRCode from "qrcode";
import { Printer, QrCode, X } from "lucide-preact";
import type { Asset, Material, PartsBox, PartUnit } from "../types";
import { useBackLayer } from "../hooks/use-back-layer";

export type QrLabelTarget =
  | { kind: "part"; material: Material }
  | { kind: "unit"; unit: PartUnit }
  | { kind: "unit_batch"; units: PartUnit[]; title?: string }
  | { kind: "box"; box: PartsBox }
  | { kind: "asset"; asset: Asset };

function formatShortDate(raw?: string): string {
  if (!raw) return "—";
  const d = new Date(raw.includes("T") ? raw : `${raw.replace(" ", "T")}Z`);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 10);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export function QrLabelModal({
  target,
  onClose,
}: {
  target: QrLabelTarget;
  onClose: () => void;
}) {
  const [svgMarkup, setSvgMarkup] = useState("");
  const [batchSvgs, setBatchSvgs] = useState<Record<string, string>>({});
  const [qrError, setQrError] = useState<string | null>(null);

  useBackLayer({
    open: true,
    id: "qr-label-modal",
    onClose,
  });

  const qrValue =
    target.kind === "unit"
      ? target.unit.unit_code
      : target.kind === "part"
        ? target.material.part_number || target.material.part_code || target.material.sku || target.material.id
        : target.kind === "box"
          ? target.box.identifier
          : target.kind === "asset"
            ? target.asset.serial_number || target.asset.id
            : "";

  useEffect(() => {
    let active = true;
    setQrError(null);

    if (target.kind === "unit_batch") {
      Promise.all(
        target.units.map(async (u) => {
          const svg = await QRCode.toString(u.unit_code, {
            type: "svg",
            margin: 1,
            width: 120,
            color: { dark: "#0f172a", light: "#ffffff" },
          });
          return [u.id, svg] as const;
        }),
      )
        .then((pairs) => {
          if (!active) return;
          const map: Record<string, string> = {};
          for (const [id, svg] of pairs) map[id] = svg;
          setBatchSvgs(map);
        })
        .catch((err) => {
          if (active) setQrError((err as Error).message || "Failed to generate QR codes");
        });
      return () => {
        active = false;
      };
    }

    QRCode.toString(qrValue, {
      type: "svg",
      margin: 1,
      width: 168,
      color: { dark: "#0f172a", light: "#ffffff" },
    })
      .then((svg) => {
        if (active) setSvgMarkup(svg);
      })
      .catch((err) => {
        if (active) setQrError((err as Error).message || "Failed to generate QR code");
      });
    return () => {
      active = false;
    };
  }, [target, qrValue]);

  const handlePrint = () => {
    window.print();
  };

  const modalTitle =
    target.kind === "unit"
      ? `Part Unit Label · ${target.unit.unit_code}`
      : target.kind === "unit_batch"
        ? target.title || `Print ${target.units.length} Part Unit Labels`
        : target.kind === "part"
          ? `Catalog Part Label · ${target.material.part_number || target.material.name}`
          : target.kind === "box"
            ? `Parts Box Label · ${target.box.identifier}`
            : `Equipment QR Tag · ${target.asset.serial_number}`;

  return (
    <div class="modal-overlay qr-modal-overlay" onClick={onClose}>
      <div
        class={`modal qr-modal${target.kind === "unit_batch" ? " modal-lg" : ""}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div class="modal-header no-print">
          <h2>
            <QrCode size={18} style={{ verticalAlign: "-3px", marginRight: "6px" }} />
            {modalTitle}
          </h2>
          <button type="button" class="btn-icon" aria-label="Close" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div class="modal-body">
          <div class="qr-print-sheet">
            {target.kind === "unit_batch" ? (
              qrError ? (
                <div class="text-danger">{qrError}</div>
              ) : (
                <div class="qr-batch-grid">
                  {target.units.map((u) => (
                    <div key={u.id} class="qr-label-card is-unit is-compact">
                      <div class="qr-label-main">
                        <div class="qr-label-code mono-num">{u.unit_code}</div>
                        <div class="qr-unit-mpn mono-num">{u.part_number || "No MPN"}</div>
                        <h4 class="qr-label-title-sm">{u.material_name || "Part"}</h4>
                        <dl class="qr-label-facts is-compact">
                          <div>
                            <dt>Distributor</dt>
                            <dd>{u.distributor_name || "—"}</dd>
                          </div>
                          <div>
                            <dt>Dist. Inv #</dt>
                            <dd class="mono-num">{u.distributor_invoice_number || "—"}</dd>
                          </div>
                          <div>
                            <dt>Received</dt>
                            <dd class="mono-num">{formatShortDate(u.received_at)}</dd>
                          </div>
                        </dl>
                      </div>
                      <div class="qr-label-codebox">
                        {batchSvgs[u.id] ? (
                          <div
                            class="qr-svg-frame is-compact"
                            aria-label={`QR Code for ${u.unit_code}`}
                            dangerouslySetInnerHTML={{ __html: batchSvgs[u.id] }}
                          />
                        ) : (
                          <div class="text-muted">…</div>
                        )}
                        <div class="qr-scan-caption mono-num">{u.unit_code}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )
            ) : (
              <div class={`qr-label-card is-${target.kind}`}>
                <div class="qr-label-main">
                  <div class="qr-label-code mono-num">
                    {target.kind === "unit"
                      ? target.unit.unit_code
                      : target.kind === "part"
                        ? target.material.part_number || target.material.part_code || "PART"
                        : target.kind === "box"
                          ? target.box.identifier
                          : target.asset.serial_number}
                  </div>

                  {target.kind === "unit" && (
                    <>
                      <h3 class="qr-label-title">{target.unit.material_name || "Tracked Part Unit"}</h3>
                      <dl class="qr-label-facts">
                        <div>
                          <dt>Manufacturer Part #</dt>
                          <dd class="mono-num text-bold">{target.unit.part_number || "—"}</dd>
                        </div>
                        <div>
                          <dt>Source Distributor</dt>
                          <dd>{target.unit.distributor_name || "Not recorded"}</dd>
                        </div>
                        <div>
                          <dt>Distributor Invoice #</dt>
                          <dd class="mono-num">{target.unit.distributor_invoice_number || "—"}</dd>
                        </div>
                        <div>
                          <dt>Received / Cost</dt>
                          <dd class="mono-num">
                            {formatShortDate(target.unit.received_at)} · ${Number(target.unit.unit_cost || 0).toFixed(2)}
                          </dd>
                        </div>
                      </dl>
                    </>
                  )}

                  {target.kind === "part" && (
                    <>
                      <h3 class="qr-label-title">{target.material.name}</h3>
                      <dl class="qr-label-facts">
                        <div>
                          <dt>Manufacturer Part #</dt>
                          <dd class="mono-num text-bold">{target.material.part_number || "—"}</dd>
                        </div>
                        <div>
                          <dt>SKU</dt>
                          <dd class="mono-num">{target.material.sku || "—"}</dd>
                        </div>
                        <div>
                          <dt>Default Distributor</dt>
                          <dd>{target.material.supplier || "Not recorded"}</dd>
                        </div>
                        <div>
                          <dt>Unit / Cost</dt>
                          <dd class="mono-num">
                            ${Number(target.material.unit_cost || 0).toFixed(2)} / {target.material.unit}
                          </dd>
                        </div>
                      </dl>
                    </>
                  )}

                  {target.kind === "box" && (
                    <>
                      <h3 class="qr-label-title">{target.box.title || `Parts Box ${target.box.identifier}`}</h3>
                      <div class="qr-label-sub">
                        {[
                          target.box.job_identifier ? `Job ${target.box.job_identifier}` : "Unassigned",
                          target.box.customer_name || "",
                          target.box.technician_name ? `Tech: ${target.box.technician_name}` : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                      <table class="qr-box-table">
                        <thead>
                          <tr>
                            <th>Unit ID</th>
                            <th>MPN &amp; Description</th>
                            <th>Distributor / Inv #</th>
                            <th class="text-right">Qty</th>
                          </tr>
                        </thead>
                        <tbody>
                          {target.box.items.map((it) => (
                            <tr key={it.id}>
                              <td class="mono-num">{it.unit_code || it.part_code || "—"}</td>
                              <td>
                                <strong>{it.part_number || it.part_name}</strong>
                                {it.part_number ? <div class="text-muted">{it.part_name}</div> : null}
                              </td>
                              <td>
                                <div>{it.supplier || "—"}</div>
                                {it.distributor_invoice_number ? (
                                  <div class="text-muted mono-num">Inv {it.distributor_invoice_number}</div>
                                ) : null}
                              </td>
                              <td class="text-right mono-num">
                                {it.qty_packed} {it.unit || "ea"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      {target.box.notes && <p class="qr-label-note">{target.box.notes}</p>}
                    </>
                  )}

                  {target.kind === "asset" && (
                    <>
                      <h3 class="qr-label-title">{target.asset.name}</h3>
                      <dl class="qr-label-facts">
                        <div>
                          <dt>Serial Number</dt>
                          <dd class="mono-num">{target.asset.serial_number}</dd>
                        </div>
                        <div>
                          <dt>Make / Model</dt>
                          <dd>{[target.asset.manufacturer, target.asset.model].filter(Boolean).join(" · ") || "—"}</dd>
                        </div>
                        <div>
                          <dt>Customer</dt>
                          <dd>{target.asset.customer_name}</dd>
                        </div>
                        <div>
                          <dt>Site</dt>
                          <dd>{target.asset.site_name}</dd>
                        </div>
                      </dl>
                    </>
                  )}
                </div>

                <div class="qr-label-codebox">
                  {qrError ? (
                    <div class="text-danger">{qrError}</div>
                  ) : svgMarkup ? (
                    <div
                      class="qr-svg-frame"
                      aria-label={`QR Code for ${qrValue}`}
                      dangerouslySetInnerHTML={{ __html: svgMarkup }}
                    />
                  ) : (
                    <div class="text-muted">Generating QR…</div>
                  )}
                  <div class="qr-scan-caption mono-num">{qrValue}</div>
                </div>
              </div>
            )}
          </div>

          <div class="modal-footer no-print">
            <button type="button" class="btn" onClick={onClose}>
              Close
            </button>
            <button type="button" class="btn btn-primary" onClick={handlePrint}>
              <Printer size={14} />{" "}
              {target.kind === "unit_batch"
                ? `Print ${target.units.length} Label${target.units.length === 1 ? "" : "s"}`
                : "Print / Save Label"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
