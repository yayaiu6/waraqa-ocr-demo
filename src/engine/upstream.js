import { tableCharacter } from "./tables.js";
import manifest from "./models.json";

let initialization;
let pythonRuntime;

async function initialize(base) {
  const { loadPyodide } = await import(/* @vite-ignore */ new URL("pyodide.mjs", base).href);
  const python = await loadPyodide({ indexURL: base.href, packageCacheDir: new URL("packages/", base).href });
  pythonRuntime = python;
  await python.loadPackage(["opencv-python", "pillow", "pyclipper"]);
  const [bridge, wheel] = await Promise.all([
    fetch(new URL("bridge.py", base)), fetch(new URL("waraqa-0.1.2-py3-none-any.whl", base)),
  ]);
  if (!bridge.ok || !wheel.ok) throw new Error("The local Waraqa reconstruction assets are missing.");
  python.runPython(await bridge.text());
  const install = python.globals.get("install_waraqa");
  try {
    const wheelBuffer = await wheel.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", wheelBuffer);
    const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    if (hash !== "45cb03a2f4e02ad9d47ec803cf990d07f3a26861bd943957993d4c8408bae0f1") {
      throw new Error("The local Waraqa source wheel failed its integrity check.");
    }
    const bytes = python.toPy(new Uint8Array(wheelBuffer));
    try { install(bytes); } finally { bytes.destroy?.(); }
  } finally {
    install.destroy();
  }
  return {
    reconstruct: python.globals.get("reconstruct"),
    render: python.globals.get("render_book"),
    pageAssets: python.globals.get("page_asset_bytes"),
  };
}

async function ensureCoupletRuntime() {
  const base = new URL("/upstream/", self.location.href);
  const path = new URL("book_couplets.onnx", base);
  const cache = await caches.open("waraqa-upstream-models-v1");
  const existing = await cache.match(path);
  if (existing) {
    const digest = await crypto.subtle.digest("SHA-256", await existing.arrayBuffer());
    const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    if (hash === manifest.documentModels.couplets.sha256) return path;
    await cache.delete(path);
  }
  const response = await fetch(manifest.documentModels.couplets.url);
  if (!response.ok) throw new Error(`Could not download the couplet model (${response.status}).`);
  const bytes = await response.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  if (hash !== manifest.documentModels.couplets.sha256) {
    throw new Error("The downloaded couplet model failed its integrity check.");
  }
  await cache.put(path, new Response(bytes, { headers: { "Content-Type": "application/octet-stream" } }));
  return path;
}

function upstreamRuntime(base) {
  initialization ??= initialize(base).catch((error) => {
    initialization = undefined;
    throw error;
  });
  return initialization;
}

export async function reconstructUpstream(base, document, pixels, inference) {
  const { reconstruct } = await upstreamRuntime(base);
  const couplets = await ensureCoupletRuntime();
  document.coupletsModel = couplets.href;
  const pending = reconstruct(JSON.stringify(document), pixels, inference, tableCharacter);
  try {
    return JSON.parse(await pending);
  } finally {
    pending.destroy?.();
  }
}

export async function renderUpstreamBook(base, pages) {
  const { render } = await upstreamRuntime(base);
  const resolved = [];
  for (const page of pages) {
    const json = { ...page };
    delete json.pixels;
    const assets = json.imageAssets ?? {};
    delete json.imageAssets;
    resolved.push({ page: json, assets });
  }
  const pending = render(JSON.stringify(resolved.map(({ page }) => page)),
    JSON.stringify(resolved.map(({ assets }) => assets)));
  try {
    let markdown = await pending;
    for (const { assets } of resolved) {
      for (const [name, blob] of Object.entries(assets)) {
        if (typeof blob === "string" && blob.startsWith("data:")) markdown = markdown.replaceAll(`(assets/${name})`, `(${blob})`);
      }
    }
    return markdown;
  } finally {
    pending.destroy?.();
  }
}
