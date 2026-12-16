const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/bmp", "image/gif", "image/avif", "image/tiff"]);

// PDF.js requests decoder binaries by filename; Vite serves hashed asset URLs.
const pdfDecoders = () => import.meta.glob("../../node_modules/pdfjs-dist/wasm/*.wasm", {
  query: "?url",
  import: "default",
});

class PdfBinaryDataFactory {
  decoders = pdfDecoders();

  async fetch({ kind, filename }) {
    const asset = kind === "wasmUrl" && /^[\w.-]+\.wasm$/.test(filename)
      ? this.decoders[`../../node_modules/pdfjs-dist/wasm/${filename}`]
      : undefined;
    if (!asset) throw new Error(`PDF.js asset unavailable: ${filename}`);
    const response = await fetch(await asset());
    if (!response.ok) throw new Error(`Could not load PDF decoder ${filename} (${response.status}).`);
    return new Uint8Array(await response.arrayBuffer());
  }
}
function sniff(bytes, declaredType) {
  const prefix = new TextDecoder().decode(bytes);
  if (prefix.includes("%PDF-")) return "application/pdf";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") return "image/webp";
  if (String.fromCharCode(...bytes.subarray(0, 4)) === "II*\0" || String.fromCharCode(...bytes.subarray(0, 4)) === "MM\0*") return "image/tiff";
  if (declaredType && IMAGE_TYPES.has(declaredType)) return declaredType;
  return "unsupported";
}

function canvasPage(canvas, pageNumber, lines = []) {
  return { pageNumber, width: canvas.width, height: canvas.height, canvas, lines, rawText: "" };
}

export async function loadDocument(file, options = {}) {
  const bytes = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const type = sniff(bytes, file.type);
  if (type === "unsupported") throw new Error("Unsupported or unrecognized file. Choose a valid PDF or browser-decodable image.");
  if (type !== "application/pdf") {
    const bitmap = await createImageBitmap(file);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    bitmap.close();
    return { name: file.name, type, pages: [canvasPage(canvas, 1)], nativeText: false };
  }

  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/legacy/build/pdf.worker.min.mjs", import.meta.url).toString();
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjs.getDocument({
    data, isEvalSupported: false, useSystemFonts: false,
    useWorkerFetch: false, BinaryDataFactory: PdfBinaryDataFactory,
  }).promise;
  const range = parsePageRange(options.pageRange, pdf.numPages);
  const pages = [];
  let hasText = false;
  for (const pageNumber of range) {
    if (options.signal?.aborted) throw new DOMException("Loading cancelled.", "AbortError");
    const page = await pdf.getPage(pageNumber);
    try {
      const textContent = await page.getTextContent();
      const rawText = textContent.items.map((item) => item.str ?? "").filter(Boolean).join(" ").trim();
      hasText ||= rawText.length > 20;
      const unitViewport = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(2, 1800 / Math.max(unitViewport.width, unitViewport.height)) });
      const canvas = new OffscreenCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      await page.render({ canvas, canvasContext: canvas.getContext("2d"), viewport }).promise;
      pages.push({ ...canvasPage(canvas, pageNumber), rawText });
      options.onProgress?.({ completed: pages.length, total: range.length, pageNumber });
    } finally {
      page.cleanup();
    }
  }
  return { name: file.name, type, pages, nativeText: hasText };
}

export function parsePageRange(input, totalPages) {
  if (!input?.trim()) return Array.from({ length: totalPages }, (_, i) => i + 1);
  const selected = new Set();
  for (const part of input.split(",")) {
    const match = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(part);
    if (!match) throw new Error(`Invalid page range: ${part}`);
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (start < 1 || end > totalPages || start > end) throw new Error(`Page range must be between 1 and ${totalPages}.`);
    for (let page = start; page <= end; page += 1) selected.add(page);
  }
  return [...selected].sort((a, b) => a - b);
}

export function canvasToBlob(canvas) {
  return new Promise((resolve, reject) => canvas.convertToBlob({ type: "image/png" }).then(resolve, reject));
}
