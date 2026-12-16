import { useMemo } from "preact/hooks";
import QRCode from "qrcode";

export function InlineQrSvg({
  value,
  size = 184,
  label = "QR Code",
  className = "",
}: {
  value: string;
  size?: number;
  label?: string;
  className?: string;
}) {
  const rendered = useMemo(() => {
    const trimmed = (value || "").trim();
    if (!trimmed) return null;
    try {
      const qr = QRCode.create(trimmed, { errorCorrectionLevel: "M" });
      const count = qr.modules.size;
      const margin = 2;
      const viewSize = count + margin * 2;
      const commands: string[] = [];
      for (let r = 0; r < count; r++) {
        for (let c = 0; c < count; c++) {
          if (qr.modules.get(r, c)) {
            commands.push(`M${c + margin},${r + margin}h1v1h-1z`);
          }
        }
      }
      return { viewSize, pathData: commands.join("") };
    } catch {
      return null;
    }
  }, [value]);

  if (!rendered) {
    return null;
  }

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`0 0 ${rendered.viewSize} ${rendered.viewSize}`}
      width={size}
      height={size}
      role="img"
      aria-label={label}
      class={`inline-qr-svg ${className}`.trim()}
      shape-rendering="crispEdges"
    >
      <rect width={rendered.viewSize} height={rendered.viewSize} fill="#ffffff" />
      <path d={rendered.pathData} fill="#0f172a" />
    </svg>
  );
}
