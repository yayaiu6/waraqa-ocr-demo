import "./styles.css";
import { loadDocument, parsePageRange } from "./engine/ingest.js";
import { OcrEngine } from "./engine/ocr.js";
import { toMarkdown, toPlainText, toStructuredJson } from "./engine/document.js";
import { exportResult } from "./engine/export.js";
import { renderPreview } from "./ui/preview.js";
import { ensureModel, listModels, deleteModel, cacheModel } from "./engine/cache.js";
import manifest from "./engine/models.json";

const icons = {
  upload: '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M12 16V4m0 0L7 9m5-5 5 5"/><path d="M20 16.5v2A1.5 1.5 0 0 1 18.5 20h-13A1.5 1.5 0 0 1 4 18.5v-2"/></svg>',
  file: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10z"/><path d="M13 3v7h7M8 14h8M8 17h8"/></svg>',
  lock: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>',
  scan: '<svg width="46" height="46" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M12 5H8a3 3 0 0 0-3 3v4m31-7h4a3 3 0 0 1 3 3v4M12 43H8a3 3 0 0 1-3-3v-4m31 7h4a3 3 0 0 0 3-3v-4"/><path d="M13 17h22M13 23h22M13 29h15M13 35h19"/></svg>',
};

const app = document.querySelector("#app");
const engine = new OcrEngine({ threads: Number(new URLSearchParams(location.search).get("threads") ?? 1) });
const state = { source: null, pageIndex: 0, pages: [], selectedPage: null, running: false, cancelled: false, zoom: 1, startedAt: 0, tab: "plain", version: localStorage.getItem("waraqa-model") ?? "v1-int8" };
if (import.meta.env.DEV || import.meta.env.MODE === "benchmark") {
  Object.defineProperty(window, "__waraqaState", { configurable: false, enumerable: false, get: () => state });
}

app.innerHTML = `
  <div class="app-shell">
    <header class="topbar">
      <div class="brand"><div class="brand-mark">و</div> waraqa <small>DOCUMENT OCR</small></div>
      <div class="topbar-right"><div class="privacy">${icons.lock}<span>Files stay on this device</span></div><button class="button" id="models-btn">Models</button><div class="avatar">W</div></div>
    </header>
    <main class="workspace">
      <section class="left-column">
        <div class="section-head"><div><div class="eyebrow">Workspace</div><h1>Your document</h1></div><button class="button" id="new-doc">${icons.upload} New document</button></div>
        <div class="notice" id="notice"></div>
        <div class="dropzone" id="dropzone" role="button" tabindex="0" aria-label="Choose document to process">
          <div class="drop-icon">${icons.upload}</div><h2>Drop a file to get started</h2><p>or browse files from your device</p><button class="button" id="browse-btn">Choose file</button>
          <div class="support-note">PDF, PNG, JPG, WEBP · up to 100 MB</div>
        </div>
        <input type="file" id="file-input" accept="application/pdf,image/*" hidden />
        <div class="upload-bar" id="file-bar" hidden><div class="file-icon">${icons.file}</div><div class="file-info"><div class="file-name" id="file-name"></div><div class="file-detail" id="file-detail"></div></div><button class="button icon" id="remove-file" aria-label="Remove document">×</button></div>
        <div class="viewer" id="viewer"><div class="viewer-placeholder">${icons.scan}<span>Your page preview will appear here</span></div><div class="viewer-toolbar"><button class="button" id="zoom-out" aria-label="Zoom out">−</button><button class="button" id="zoom-value">100%</button><button class="button" id="zoom-in" aria-label="Zoom in">+</button><button class="button" id="rotate" aria-label="Rotate">↻</button></div></div>
        <div class="page-strip" id="page-strip"><button class="thumb-add" id="add-page" aria-label="Add document">+</button></div>
        <div class="process-panel">
          <label><input id="capture-inspection" type="checkbox"> Capture model inputs for inspection</label>
          <label><input id="capture-tensors" type="checkbox"> Capture float32 tensors for comparison</label>
          <div class="process-title"><span>Recognition settings</span><select class="select" id="model-select"><option value="v1-int8">Fast · INT8</option><option value="v1">High precision</option></select></div>
          <div class="process-meta"><span id="progress-label">Ready to process</span><span id="progress-count">0%</span></div><div class="progress-track"><div class="progress-fill" id="progress-fill"></div></div>
          <div class="process-actions"><button class="button" id="cancel-btn" disabled>Cancel</button><button class="button primary" id="process-btn" disabled>Recognize document →</button></div>
        </div>
      </section>
      <section class="right-column">
        <div class="section-head"><div><div class="eyebrow">Extracted content</div><h1>Review & export</h1><div class="subhead" id="result-subhead">Recognized text appears here</div></div></div>
        <div class="result-head"><div class="tabs"><button class="tab active" data-tab="plain">Plain text</button><button class="tab" data-tab="markdown">Markdown</button><button class="tab" data-tab="preview">Preview</button><button class="tab" data-tab="json">JSON</button></div><div class="result-tools"><button class="button" id="copy-btn">Copy</button><select class="select" id="export-select"><option value="">Export</option><option value="md">Markdown (.md)</option><option value="txt">Plain text (.txt)</option><option value="json">JSON (.json)</option><option value="html">HTML (.html)</option><option value="docx">Word (.docx)</option><option value="csv">Tables (.csv)</option></select></div></div>
        <div class="editor-wrap"><textarea class="editor" id="editor" placeholder="Your recognized content will appear here. Upload an Arabic document and select Recognize to begin." spellcheck="false" dir="auto"></textarea><div class="preview" id="preview" dir="rtl"></div><pre class="json-view" id="json-view"></pre></div>
      </section>
    </main>
    <details id="pipeline-inspector"><summary>Pipeline inspector</summary>
      <div id="inspect-layers">
        <label><input type="checkbox" value="layout" checked> Layout</label>
        <label><input type="checkbox" value="lines" checked> Lines</label>
        <label><input type="checkbox" value="cells"> Table cells</label>
        <label><input type="checkbox" value="order"> Reading order</label>
      </div>
      <div id="inspect-overlay"></div>
      <label>Line in reading order <select id="inspect-line" aria-label="Line in reading order"></select></label>
      <div id="inspect-images"></div><pre id="inspect-data"></pre>
    </details>
    <footer class="statusline"><span><i class="status-dot"></i><span id="engine-status">Waraqa OCR engine · runs locally</span></span><span id="elapsed"></span><span>No document is sent to a server</span></footer>
  </div>`;

const $ = (selector) => document.querySelector(selector);
const notice = (message, error = false) => { const el = $("#notice"); el.textContent = message; el.classList.add("show"); el.style.background = error ? "#fff0ed" : ""; el.style.color = error ? "#9b4432" : ""; };
const hideNotice = () => $("#notice").classList.remove("show");
const fileInput = $("#file-input");
let inspectionUrls = [];

function showInspection(reset = false) {
  inspectionUrls.forEach((url) => URL.revokeObjectURL(url));
  inspectionUrls = [];
  const images = $("#inspect-images");
  images.replaceChildren();
  const page = state.pages[state.pageIndex];
  const select = $("#inspect-line");
  if (reset) select.replaceChildren(...(page?.lines ?? []).map((line, index) =>
    new Option(`${index + 1}. ${line.text || "(empty recognition)"}`, String(index))));
  const line = page?.lines[select.selectedIndex];
  const captured = page?.inspection?.[select.selectedIndex];
  if (reset) drawInspectionOverlay(page);
  $("#inspect-data").textContent = page?.metrics
    ? JSON.stringify({ line, rejected: page.rejected, metrics: page.metrics }, null, 2)
    : "No processed page selected.";
  for (const [label, blob] of [["Recognition crop", captured?.cropImage], ["Model input (including batch padding)", captured?.inputImage]]) {
    if (!blob) continue;
    const figure = document.createElement("figure");
    const caption = document.createElement("figcaption");
    const image = document.createElement("img");
    caption.textContent = label;
    image.alt = label;
    image.src = URL.createObjectURL(blob);
    inspectionUrls.push(image.src);
    figure.append(caption, image);
    images.append(figure);
  }
  for (const [label, blob] of [["Input tensor", captured?.inputTensor], ["CTC log probabilities", captured?.outputTensor]]) {
    if (!blob) continue;
    const link = document.createElement("a");
    link.textContent = `Download ${label}`;
    link.download = `${label.toLowerCase().replaceAll(" ", "-")}.f32`;
    link.href = URL.createObjectURL(blob);
    inspectionUrls.push(link.href);
    images.append(link);
  }
}

function drawInspectionOverlay(page) {
  const overlay = $("#inspect-overlay");
  overlay.replaceChildren();
  if (!page?.canvas) return;
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 820 / page.canvas.width, 700 / page.canvas.height);
  canvas.width = Math.round(page.canvas.width * scale);
  canvas.height = Math.round(page.canvas.height * scale);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(page.canvas, 0, 0, canvas.width, canvas.height);
  const layers = new Set([...$("#inspect-layers").querySelectorAll("input:checked")].map((input) => input.value));
  const draw = (items, color, numbered = false) => {
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.font = "14px sans-serif";
    for (const [index, item] of items.entries()) {
      const [x0, y0, x1, y1] = item.box.map((coordinate) => coordinate * scale);
      if (numbered) ctx.fillText(String(index + 1), x1 + 2, y0 + 13);
      else if (item.polygon) {
        ctx.beginPath();
        item.polygon.forEach(([x, y], i) => {
          if (i === 0) ctx.moveTo(x * scale, y * scale);
          else ctx.lineTo(x * scale, y * scale);
        });
        ctx.closePath();
        ctx.stroke();
      } else ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    }
  };
  if (layers.has("layout")) draw(page.layout ?? [], "#6435b7");
  if (layers.has("lines")) draw(page.lines, "#007a40");
  if (layers.has("cells")) draw(page.tables.flatMap((table) => table.cells ?? []), "#bb4c00");
  if (layers.has("order")) draw(page.lines, "#003fb6", true);
  canvas.setAttribute("aria-label", "Source page with selected OCR layers");
  canvas.onclick = (event) => {
    const bounds = canvas.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width * page.canvas.width;
    const y = (event.clientY - bounds.top) / bounds.height * page.canvas.height;
    const index = page.lines.findIndex(({ box: [a, b, c, d] }) => x >= a && x <= c && y >= b && y <= d);
    if (index >= 0) {
      $("#inspect-line").selectedIndex = index;
      showInspection();
    }
  };
  overlay.append(canvas);
}

$("#inspect-line").onchange = () => showInspection();
$("#inspect-layers").onchange = () => drawInspectionOverlay(state.pages[state.pageIndex]);
$("#pipeline-inspector").ontoggle = (event) => {
  if (event.currentTarget.open) showInspection(true);
  else {
    inspectionUrls.forEach((url) => URL.revokeObjectURL(url));
    inspectionUrls = [];
  }
};

function activeDocument() {
  return { pages: state.pages, markdown: state.markdown, upstreamPages: state.pages.map(({ reconstruction }) => reconstruction?.page).filter(Boolean) };
}

function redrawViewer() {
  if ($("#pipeline-inspector").open) showInspection(true);
  const page = state.pages[state.pageIndex];
  const viewer = $("#viewer");
  viewer.querySelector(".viewer-canvas")?.remove();
  viewer.querySelector(".viewer-placeholder").hidden = Boolean(page);
  if (!page) return;
  const canvas = document.createElement("canvas");
  canvas.className = "viewer-canvas";
  canvas.width = page.canvas.width;
  canvas.height = page.canvas.height;
  const fit = Math.min((viewer.clientWidth - 40) / canvas.width, (viewer.clientHeight - 40) / canvas.height, 1) * state.zoom;
  canvas.style.width = `${canvas.width * fit}px`;
  canvas.style.height = `${canvas.height * fit}px`;
  canvas.getContext("2d").drawImage(page.canvas, 0, 0);
  viewer.append(canvas);
}

function redrawThumbnails() {
  const strip = $("#page-strip");
  strip.querySelectorAll(".thumb").forEach((thumb) => thumb.remove());
  for (const [index, page] of state.pages.entries()) {
    const button = document.createElement("button");
    button.className = `thumb ${index === state.pageIndex ? "active" : ""}`;
    button.setAttribute("aria-label", `Page ${page.pageNumber}`);
    const canvas = document.createElement("canvas");
    canvas.width = page.canvas.width; canvas.height = page.canvas.height;
    canvas.getContext("2d").drawImage(page.canvas, 0, 0);
    button.append(canvas);
    button.onclick = () => { state.pageIndex = index; redrawViewer(); redrawThumbnails(); };
    strip.insertBefore(button, $("#add-page"));
  }
}

function updateOutput() {
  const mode = state.tab;
  const editor = $("#editor");
  editor.style.display = mode === "preview" || mode === "json" ? "none" : "block";
  $("#preview").style.display = mode === "preview" ? "block" : "none";
  $("#json-view").style.display = mode === "json" ? "block" : "none";
  if (mode === "plain") editor.value = toPlainText(activeDocument());
  if (mode === "markdown") editor.value = toMarkdown(activeDocument());
  if (mode === "preview") $("#preview").innerHTML = renderPreview(toMarkdown(activeDocument()));
  if (mode === "json") $("#json-view").textContent = toStructuredJson(activeDocument());
  $("#result-subhead").textContent = state.pages.length ? `${state.pages.length} page${state.pages.length === 1 ? "" : "s"} · ${state.pages.reduce((count, page) => count + page.lines.length, 0)} lines` : "Recognized text appears here";
}

async function openFiles(files) {
  hideNotice();
  const file = files[0];
  if (!file) return;
  if (file.size > 100 * 1024 * 1024) { notice("This file is larger than 100 MB. Split it into smaller documents before processing.", true); return; }
  try {
    const ingestionStarted = performance.now();
    $("#progress-label").textContent = "Loading document…";
    const source = await loadDocument(file, { onProgress: ({ completed, total }) => progress(completed / total * 10, `Rendering pages · ${completed} of ${total}`) });
    state.source = source;
    state.markdown = undefined;
    state.ingestionMs = performance.now() - ingestionStarted;
    state.pages = source.pages.map((page) => ({ ...page, lines: [], tables: [] }));
    state.pageIndex = 0;
    $("#dropzone").hidden = true;
    $("#file-bar").hidden = false;
    $("#file-name").textContent = file.name;
  $("#file-detail").textContent = `${(file.size / 1024 / 1024).toFixed(2)} MB · ${source.pages.length} page${source.pages.length === 1 ? "" : "s"}${source.nativeText ? " · text layer detected" : ""}`;
    if (source.nativeText) notice("Selectable PDF text is detected. This version currently renders pages and runs OCR; native text extraction is informational only.");
    $("#process-btn").disabled = false;
    $("#progress-label").textContent = source.nativeText ? "PDF text layer available · OCR remains selectable" : "Ready to process";
    redrawViewer(); redrawThumbnails(); updateOutput();
  } catch (error) {
    notice(error.message || "Could not read this file.", true);
    $("#progress-label").textContent = "Unable to load document";
  }
}

function progress(percent, label) {
  $("#progress-fill").style.width = `${Math.max(0, Math.min(100, percent))}%`;
  $("#progress-count").textContent = `${Math.round(percent)}%`;
  $("#progress-label").textContent = label;
}

async function processDocument() {
  if (!state.source || state.running) return;
  state.running = true; state.cancelled = false; state.startedAt = performance.now();
  state.markdown = undefined;
  const inspect = $("#capture-tensors").checked ? "tensors" : $("#capture-inspection").checked;
  $("#process-btn").disabled = true; $("#cancel-btn").disabled = false;
$("#engine-status").textContent = `Loading ${manifest.recognizers[state.version].label} · WebAssembly`;
  const active = state.pages;
  let completed = 0;
  try {
    for (const page of active) {
      if (state.cancelled) break;
      progress(5 + (completed / active.length) * 90, `Recognizing page ${completed + 1} of ${active.length}`);
      const bitmapStarted = performance.now();
      const bitmap = await createImageBitmap(page.canvas);
      const workerStarted = performance.now();
      let result;
      try { result = await engine.recognizePage(bitmap, state.version, inspect, page.pageNumber); }
      finally { bitmap.close(); }
      const workerRoundTripMs = performance.now() - workerStarted;
      page.inspection = inspect ? result.results.lines.map(({ cropImage, inputImage, inputTensor, outputTensor }) =>
        ({ cropImage, inputImage, inputTensor, outputTensor })) : undefined;
      page.lines = result.results.lines.map(({ cropImage, inputImage, inputTensor, outputTensor, ...line }, index) => ({
        ...line,
        order: line.order ?? index,
        reader: "waraqa",
      }));
      page.tables = result.results.tables ?? [];
      page.layout = result.results.layout ?? [];
      page.reconstruction = result.results.reconstruction;
      page.assets = result.results.reconstruction.assets ?? {};
      page.rejected = result.results.rejected;
      page.metrics = {
        ...result.results.metrics, documentIngestionMs: state.ingestionMs,
        bitmapMs: workerStarted - bitmapStarted, workerRoundTripMs,
      };
      if ($("#pipeline-inspector").open) showInspection(true);
      completed += 1;
      progress(5 + (completed / active.length) * 90, `Recognized ${completed} of ${active.length} pages`);
      updateOutput();
    }
    if (!state.cancelled && completed) {
      try {
      const rendered = await engine.renderBook(active.map((page) => ({
        ...page.reconstruction.page,
        assets: page.assets,
      })));
        state.markdown = rendered.results;
      } catch (error) {
        state.markdown = active.map((page) => page.reconstruction?.markdown ?? "")
          .filter(Boolean).join("\n\n---\n\n");
        notice(`Official book renderer unavailable; showing official page renderer output. ${error.message}`);
      }
    }
    state.done = !state.cancelled && completed > 0;
    progress(state.cancelled ? (completed / active.length) * 100 : 100, state.cancelled ? `Cancelled after ${completed} page${completed === 1 ? "" : "s"}` : "Recognition complete");
    $("#elapsed").textContent = `${((performance.now() - state.startedAt) / 1000).toFixed(1)} s`;
    const firstMetrics = active.find((page) => page.metrics)?.metrics;
    $("#engine-status").textContent = `Waraqa ${state.version} · WASM · ${firstMetrics?.detector ?? "no detector"} · ${completed} pages`;
  } catch (error) {
    if (error.name !== "AbortError") notice(error.message || "Recognition failed.", true);
    if (error.name === "AbortError") state.cancelled = true;
    progress(0, "Recognition stopped");
  } finally {
    state.running = false;
    $("#process-btn").disabled = false;
    $("#cancel-btn").disabled = true;
    updateOutput();
    document.dispatchEvent(new CustomEvent("waraqa:benchmark-complete", {
      detail: { completed, cancelled: state.cancelled, error: $("#notice").textContent },
    }));
  }
}

engine.onEvent = (event) => {
  if (event.type === "ready") $("#engine-status").textContent = "OCR worker ready · awaiting document";
  if (event.type === "status" && event.stage === "loading-model") progress(2, "Loading recognition model…");
  if (event.type === "status" && event.stage === "initializing-wasm") progress(4, "Initializing WebAssembly runtime…");
  if (event.type === "status" && event.stage === "wasm-ready") progress(4.5, "WASM runtime ready · loading Waraqa model…");
  if (event.type === "status" && event.stage === "model-ready") progress(5, "Waraqa model loaded · processing pages");
  if (event.type === "status" && event.stage.startsWith("benchmark:")) {
    $("#progress-label").textContent = event.stage;
  }
  if (event.type === "benchmark-stage") {
    document.dispatchEvent(new CustomEvent("waraqa:benchmark-stage", { detail: event }));
    $("#progress-label").textContent = event.stage;
  }
  if (event.type === "status" && event.stage.startsWith("benchmark:")) {
    document.dispatchEvent(new CustomEvent("waraqa:benchmark-stage", { detail: event }));
  }
  if (event.type === "diagnostic") {
    document.dispatchEvent(new CustomEvent("waraqa:benchmark-stage", { detail: event }));
  }
  if (event.type === "progress" && event.total) {
    const percent = event.total ? event.received / event.total * 5 : 1;
    const stage = event.stage.includes("layout") ? "layout model"
      : event.stage.includes("table") ? "table model"
        : event.stage.includes("detector") ? "line detector" : "recognition model";
    progress(percent, `Downloading ${stage} · ${(event.received / 1024 / 1024).toFixed(1)} / ${(event.total / 1024 / 1024).toFixed(1)} MB`);
  }
  if (event.type === "warning") notice(event.message);
};

$("#browse-btn").onclick = () => fileInput.click();
$("#new-doc").onclick = () => fileInput.click();
$("#add-page").onclick = () => fileInput.click();
$("#dropzone").onclick = (event) => { if (event.target.id !== "browse-btn") fileInput.click(); };
$("#dropzone").onkeydown = (event) => { if (event.key === "Enter" || event.key === " ") fileInput.click(); };
fileInput.onchange = () => openFiles(fileInput.files);
$("#dropzone").ondragover = (event) => { event.preventDefault(); $("#dropzone").classList.add("dragover"); };
$("#dropzone").ondragleave = () => $("#dropzone").classList.remove("dragover");
$("#dropzone").ondrop = (event) => { event.preventDefault(); $("#dropzone").classList.remove("dragover"); openFiles(event.dataTransfer.files); };
$("#remove-file").onclick = () => {
  state.source = null; state.pages = []; state.markdown = undefined; fileInput.value = "";
  $("#dropzone").hidden = false; $("#file-bar").hidden = true; $("#process-btn").disabled = true;
  $("#progress-fill").style.width = "0"; $("#progress-label").textContent = "Ready to process"; $("#progress-count").textContent = "0%";
  redrawViewer(); redrawThumbnails(); updateOutput();
};
$("#process-btn").onclick = processDocument;
$("#cancel-btn").onclick = () => { state.cancelled = true; engine.cancel(); };
$("#model-select").value = state.version;
$("#model-select").onchange = (event) => { state.version = event.target.value; localStorage.setItem("waraqa-model", state.version); };
$("#zoom-in").onclick = () => { state.zoom = Math.min(3, state.zoom + .15); redrawViewer(); $("#zoom-value").textContent = `${Math.round(state.zoom * 100)}%`; };
$("#zoom-out").onclick = () => { state.zoom = Math.max(.4, state.zoom - .15); redrawViewer(); $("#zoom-value").textContent = `${Math.round(state.zoom * 100)}%`; };
$("#zoom-value").onclick = () => { state.zoom = 1; redrawViewer(); $("#zoom-value").textContent = "Fit"; };
$("#rotate").onclick = () => {
  const page = state.pages[state.pageIndex];
  if (!page || state.running) return;
  const rotated = new OffscreenCanvas(page.canvas.height, page.canvas.width);
  const ctx = rotated.getContext("2d");
  ctx.translate(rotated.width / 2, rotated.height / 2);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(page.canvas, -page.canvas.width / 2, -page.canvas.height / 2);
  page.canvas = rotated;
  redrawViewer(); redrawThumbnails();
};
$("#copy-btn").onclick = async () => {
  const text = state.tab === "json" ? $("#json-view").textContent : state.tab === "preview" ? toMarkdown(activeDocument()) : $("#editor").value;
  try { await navigator.clipboard.writeText(text); $("#copy-btn").textContent = "Copied"; setTimeout(() => { $("#copy-btn").textContent = "Copy"; }, 1400); }
  catch { notice("Clipboard access is unavailable. Select the text and copy it manually.", true); }
};
$("#export-select").onchange = async (event) => {
  if (!event.target.value || !state.pages.length) return;
  try { await exportResult(activeDocument(), event.target.value, state.source.name); }
  catch (error) { notice(error.message, true); }
  event.target.value = "";
};
document.querySelectorAll(".tab").forEach((button) => button.onclick = () => {
  state.tab = button.dataset.tab;
  document.querySelectorAll(".tab").forEach((item) => item.classList.toggle("active", item === button));
  updateOutput();
});
$("#models-btn").onclick = showModels;
window.addEventListener("resize", redrawViewer);
window.addEventListener("beforeunload", () => engine.terminate());
window.addEventListener("paste", (event) => {
  const image = [...(event.clipboardData?.items ?? [])].find((item) => item.type.startsWith("image/"));
  if (image) openFiles([image.getAsFile()]);
});

async function showModels() {
  const keys = await listModels();
  const entries = Object.entries(manifest.recognizers);
  const dialog = document.createElement("div");
  dialog.className = "dialog-backdrop";
  dialog.innerHTML = `<div class="dialog" role="dialog" aria-modal="true" aria-labelledby="models-title"><h2 id="models-title">On-device models</h2><p>Model files download directly from Hugging Face, are verified against SHA-256, and remain in this browser’s local cache. Documents are never stored.</p>${entries.map(([key, model]) => `<div class="model-item"><div>${model.label}<small>${(model.size / 1024 / 1024).toFixed(1)} MB · Apache-2.0</small></div><button class="button" data-model="${key}">${keys.includes(model.url) ? "Clear cache" : "Download"}</button></div>`).join("")}<button class="button" id="close-models">Done</button></div>`;
  document.body.append(dialog);
  dialog.onclick = async (event) => {
    if (event.target === dialog || event.target.id === "close-models") { dialog.remove(); return; }
    const key = event.target.dataset.model;
    if (!key) return;
    const model = manifest.recognizers[key];
    if (keys.includes(model.url)) { await deleteModel(model.url); const cache = await caches.open("waraqa-model-files-v1"); await cache.delete(model.url); event.target.textContent = "Download"; }
    else {
      event.target.disabled = true; event.target.textContent = "Downloading…";
      try {
        const blob = await ensureModel(model, ({ received, total }) => { event.target.textContent = `${Math.round(received / total * 100)}%`; });
        await cacheModel(model, blob);
        event.target.textContent = "Clear cache";
      }
      catch (error) { event.target.textContent = "Retry"; notice(error.message, true); }
      event.target.disabled = false;
    }
  };
}

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}
