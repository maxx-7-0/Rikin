export interface CompressedImageResult {
  dataUrl: string;
  blob: Blob;
  mimeType: string;
  width: number;
  height: number;
  sizeBytes: number;
}

const MAX_EDGE = 1600;
const QUALITY = 0.82;

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Could not read selected image"));
    reader.readAsDataURL(file);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode image"));
    img.src = src;
  });
}

function dataUrlToBlob(dataUrl: string, fallbackMime: string): Blob {
  const [header, b64] = dataUrl.split(",");
  const mimeMatch = header?.match(/^data:([^;]+);base64$/i);
  const mime = mimeMatch ? mimeMatch[1] : fallbackMime;
  const binary = atob(b64 || "");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== "function") {
      resolve(null);
      return;
    }
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

/**
 * Compresses an uploaded or camera-captured image on the client using canvas
 * to at most 1600px on the longest edge, returning both a binary Blob (for
 * IndexedDB & multipart uploads) and a preview dataUrl.
 */
export async function compressImageFile(file: File): Promise<CompressedImageResult> {
  const srcDataUrl = await readFileAsDataUrl(file);
  const img = await loadImage(srcDataUrl);

  const origW = img.naturalWidth || img.width || 1;
  const origH = img.naturalHeight || img.height || 1;
  const scale = Math.min(1, MAX_EDGE / Math.max(origW, origH));
  const width = Math.max(1, Math.round(origW * scale));
  const height = Math.max(1, Math.round(origH * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas context unavailable");

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, width, height);

  let dataUrl = canvas.toDataURL("image/webp", QUALITY);
  let mimeType = "image/webp";
  if (!dataUrl.startsWith("data:image/webp")) {
    dataUrl = canvas.toDataURL("image/jpeg", QUALITY);
    mimeType = "image/jpeg";
  }

  const blob = (await canvasToBlob(canvas, mimeType, QUALITY)) || dataUrlToBlob(dataUrl, mimeType);
  const sizeBytes = blob.size;

  return { dataUrl, blob, mimeType, width, height, sizeBytes };
}

/**
 * Reads an image file without downscaling or re-encoding when workspace
 * Field Photo Compression is turned OFF.
 */
export async function readOriginalImageFile(file: File): Promise<CompressedImageResult> {
  const dataUrl = await readFileAsDataUrl(file);
  const img = await loadImage(dataUrl);
  const width = Math.max(1, img.naturalWidth || img.width || 1);
  const height = Math.max(1, img.naturalHeight || img.height || 1);
  const mimeType = file.type || "image/jpeg";
  const blob: Blob = file;
  return {
    dataUrl,
    blob,
    mimeType,
    width,
    height,
    sizeBytes: file.size || blob.size,
  };
}
