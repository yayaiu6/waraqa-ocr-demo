import "./styles.css";
import "./ui/workbench.css";
import "./ui/setup.css";
import { createSetup } from "./ui/setup.js";
import { loadDocument } from "./engine/ingest.js";
import { OcrEngine } from "./engine/ocr.js";
import { toMarkdown, toStructuredJson } from "./engine/document.js";
import { renderBookHtml } from "./engine/book.js";
import { exportResult } from "./engine/export.js";
import { renderPreview, sanitizeBookHtml } from "./ui/preview.js";
import { ensureModel, listModels, deleteModel, cacheModel } from "./engine/cache.js";
import { resolvePipelineStage } from "./engine/pipeline.js";
import manifest from "./engine/models.json";

const icons = {
  upload: '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M12 16V4m0 0L7 9m5-5 5 5"/><path d="M20 16.5v2A1.5 1.5 0 0 1 18.5 20h-13A1.5 1.5 0 0 1 4 18.5v-2"/></svg>',
  file: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10z"/><path d="M13 3v7h7M8 14h8M8 17h8"/></svg>',
  lock: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>',
  scan: '<svg width="46" height="46" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M12 5H8a3 3 0 0 0-3 3v4m31-7h4a3 3 0 0 1 3 3v4M12 43H8a3 3 0 0 1-3-3v-4m31 7h4a3 3 0 0 0 3-3v-4"/><path d="M13 17h22M13 23h22M13 29h15M13 35h19"/></svg>',
};

const app = document.querySelector("#app");
const engine = new OcrEngine({ threads: Number(new URLSearchParams(location.search).get("threads") ?? 1) });
let preferredModel = "v1-int8";
try { preferredModel = localStorage.getItem("waraqa-model") ?? preferredModel; } catch {}
const state = { source: null, pageIndex: 0, pages: [], selectedPage: null, running: false, cancelled: false, zoom: 1, startedAt: 0, tab: "plain", version: preferredModel, events: [], activeStage: null, completedPages: 0, fit: "page" };
if (import.meta.env.DEV || import.meta.env.MODE === "benchmark") {
  Object.defineProperty(window, "__waraqaState", { configurable: false, enumerable: false, get: () => state });
}

app.innerHTML = `
  <div class="app-shell">
    <header class="topbar">
       <div class="brand"><div class="brand-mark">و</div> Waraqa <small>OCR EVALUATION</small></div>
       <div class="topbar-right"><button class="button" id="models-btn">Models & settings</button></div>
    </header>
     <div class="workspace-frame" id="workspace-frame" data-active="document">
     <nav class="mobile-workspace-tabs" aria-label="Workspace views">
       <button type="button" class="mobile-workspace-tab active" aria-pressed="true" data-workspace-tab="document">Document</button>
       <button type="button" class="mobile-workspace-tab" aria-pressed="false" data-workspace-tab="results">Results</button>
     </nav>
   <main class="workspace" id="workspace-main">
       <section class="left-column">
         <div class="document-toolbar"><div class="section-head"><div><div class="eyebrow">Workspace</div><h1>Your document</h1></div></div><div class="toolbar-actions"><button class="button" id="replace-doc">${icons.upload} Open document</button><span class="toolbar-file" id="toolbar-file">No document open</span><button class="button icon clear-document" id="remove-file" aria-label="Remove document" hidden>×</button></div><div class="loaded-file-bar" id="loaded-file-bar" hidden><div class="file-icon">${icons.file}</div><div class="file-info"><div class="file-name" id="file-name"></div><div class="file-detail" id="file-detail"></div></div></div></div>
         <div class="notice" id="notice" role="status"></div>
        <div class="dropzone" id="dropzone" role="region" aria-label="Choose document to process">
           <div class="drop-icon">${icons.upload}</div><h2>Drop a file to get started</h2><p>or browse files from your device</p>
           <div class="upload-actions"><button class="button" id="browse-btn">Choose file</button><button class="button" id="sample-btn" type="button">Try a sample document</button></div>
           <div id="sample-status" role="status"></div>
           <div class="support-note">PDF or image · up to 100 MB · stays on this device</div>
        </div>
         <input type="file" id="file-input" accept="application/pdf,image/*" hidden />
          <div class="viewer" id="viewer"><div class="viewer-placeholder">${icons.scan}<span>Your page preview will appear here</span></div><div class="viewer-toolbar"><button class="button" id="fit-page" aria-label="Fit page">Fit</button><button class="button" id="fit-width" aria-label="Fit width">Width</button><button class="button" id="zoom-out" aria-label="Zoom out">−</button><button class="button" id="zoom-value" aria-label="Reset zoom">100%</button><button class="button" id="zoom-in" aria-label="Zoom in">+</button><button class="button" id="rotate" aria-label="Rotate">↻</button></div><div class="viewer-empty-actions"><button class="button primary" id="viewer-open">${icons.upload} Open document</button></div></div>
         <div class="page-strip" id="page-strip"></div>
       </section>
        <section class="right-column" id="right-column">
        <div class="section-head"><div><div class="eyebrow">Extracted content</div><h1>Review & export</h1><div class="subhead" id="result-subhead">Recognized text appears here</div></div></div>
         <div class="result-head"><div class="tabs"><button class="tab active" data-tab="preview" aria-pressed="true">Markdown</button><button class="tab" data-tab="json" aria-pressed="false">JSON</button></div><div class="result-tools"><button class="button" id="copy-btn">Copy</button><select class="select" id="export-select" aria-label="Export format"><option value="">Export</option><option value="md">Markdown (.md)</option><option value="txt">Plain text (.txt)</option><option value="json">JSON (.json)</option><option value="html">HTML (.html)</option><option value="docx">Word (.docx)</option><option value="csv">Tables (.csv)</option></select></div></div>
         <div class="editor-wrap"><div class="preview" id="preview" dir="auto"></div><pre class="json-view" id="json-view" tabindex="0" aria-label="Structured OCR result"></pre></div>
        </section>
         <aside class="pipeline-strip" id="pipeline-panel" aria-label="Recognition pipeline" hidden>
       <div id="progress-label" class="pipeline-announcement" role="status"></div>
       <ol class="pipeline-steps" id="stage-list" tabindex="0" aria-label="Processing stages; scroll horizontally on small screens">
         <li data-stage="initialization"><i></i><span>Initialization</span><small>—</small></li>
        <li data-stage="preprocess"><i></i><span>Preprocessing</span><small>Pending</small></li>
         <li data-stage="detection"><i></i><span>DBNet</span><small>—</small></li>
         <li data-stage="recognition"><i></i><span>Waraqa</span><small>—</small></li>
         <li data-stage="layout"><i></i><span>RT-DETRv2</span><small>—</small></li>
         <li data-stage="tables"><i></i><span>SLANet+</span><small>—</small></li>
         <li data-stage="couplets"><i></i><span>Couplets</span><small>—</small></li>
         <li data-stage="reconstruction"><i></i><span>Reconstruction</span><small>—</small></li>
         <li data-stage="render"><i></i><span>Rendering</span><small>—</small></li>
       </ol>
       <div class="pipeline-wall"><span id="pipeline-state">Wall time</span><strong id="elapsed">—</strong></div>
       <div class="process-panel">
        <div class="process-title"><span>Recognition model</span><select class="select" id="model-select" aria-label="Recognition model"><option value="v1-int8">Compact · INT8</option><option value="v1">High precision</option></select></div>
        <label class="capture-option"><input id="capture-inspection" type="checkbox"> Save crops and model inputs for inspection</label>
         <label class="capture-option secondary"><input id="capture-tensors" type="checkbox"> Also capture float32 tensors (uses more memory)</label>
       </div>
       <details class="inspector" id="pipeline-inspector">
        <summary><span>Inspect this document</span><small id="inspector-count">No results yet</small></summary>
        <div class="inspector-body">
           <div class="inspect-tabs" role="group" aria-label="Inspection views">
             <button class="inspect-tab active" type="button" aria-pressed="true" data-inspect-tab="overlays">Overlays</button>
             <button class="inspect-tab" type="button" aria-pressed="false" data-inspect-tab="lines">Lines & crops</button>
             <button class="inspect-tab" type="button" aria-pressed="false" data-inspect-tab="structure">Structure</button>
             <button class="inspect-tab" type="button" aria-pressed="false" data-inspect-tab="metrics">Metrics</button>
          </div>
          <section class="inspect-view active" data-inspect-view="overlays">
            <div class="layer-controls" id="inspect-layers">
              <label><input type="checkbox" value="layout" checked> Layout</label>
              <label><input type="checkbox" value="lines" checked> Lines</label>
               <label><input type="checkbox" value="cells"> Table cells</label>
               <label><input type="checkbox" value="order"> Reading order</label>
             </div>
             <label class="inspect-select-label">Inspect region or cell <select id="inspect-element"></select></label>
             <p class="inspect-selected-line" id="inspect-element-detail" aria-live="polite"></p>
          </section>
          <section class="inspect-view" data-inspect-view="lines">
            <label class="inspect-select-label">Select a detected line<select id="inspect-line" aria-label="Line in reading order"></select></label>
            <p class="inspect-selected-line" id="inspect-selected-line">Select a line in the overlay or list to inspect its recognition.</p>
            <div id="inspect-images"></div><pre id="inspect-data"></pre>
          </section>
          <section class="inspect-view" data-inspect-view="structure"><div id="inspect-structure"></div></section>
          <section class="inspect-view" data-inspect-view="metrics"><pre id="inspect-metrics"></pre></section>
        </div>
      </details>
          <div class="pipeline-actions"><button class="button" id="cancel-btn" disabled>Cancel</button><button class="button primary" id="process-btn" disabled>Recognize document</button></div>
        </aside>
      </main>
     </div>
     <footer class="statusline" hidden><span id="engine-status"></span></footer>
  </div>`;

const $ = (selector) => document.querySelector(selector);
const environment = createSetup(app, engine, manifest, (version, setupMs) => {
  state.version = version;
  state.setupMs = setupMs;
  $("#model-select").value = version;
  try { localStorage.setItem("waraqa-model", version); } catch {}
});
new ResizeObserver(() => redrawViewer()).observe($("#viewer"));
state.tab = "preview";
$(".topbar-right").prepend($(".pipeline-actions"));
$("#viewer").before($("#pipeline-inspector"));
$(".workspace-frame").prepend($("#notice"));
$(".workspace-frame").prepend($("#pipeline-panel"));
const overlayToggle = document.createElement("button");
overlayToggle.className = "button";
overlayToggle.type = "button";
overlayToggle.textContent = "Detections";
overlayToggle.setAttribute("aria-pressed", "true");
$(".viewer-toolbar").append(overlayToggle);
overlayToggle.onclick = () => {
  overlayToggle.setAttribute("aria-pressed", String(overlayToggle.getAttribute("aria-pressed") !== "true"));
  drawInspectionOverlay(state.pages[state.pageIndex]);
};
function setWorkspaceState(name) {
  const shell = document.querySelector(".app-shell");
  shell.classList.remove("empty-state", "document-state", "processing-state", "completed-state", "failure-state");
  shell.classList.add(`${name}-state`);
  $("#workspace-main")?.classList.toggle("empty-layout", name === "empty");
}
setWorkspaceState("empty");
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
  const regionSelect = $("#inspect-element");
  const samePage = select.dataset.page === String(page?.pageNumber);
  const previousLine = samePage ? select.value : "";
  const previousRegion = samePage ? regionSelect.value : "";
  if (reset) select.replaceChildren(...(page?.lines ?? []).map((line, index) =>
    new Option(`${index + 1}. ${line.text || "(empty recognition)"}`, String(index))));
  if (reset) {
    select.dataset.page = String(page?.pageNumber);
    if (previousLine) select.value = previousLine;
  }
  const line = page?.lines[select.selectedIndex];
  const captured = page?.inspection?.[select.selectedIndex];
  if (reset) {
    const options = inspectionElements(page).map(({ label }, index) => new Option(label, String(index)));
    regionSelect.replaceChildren(new Option("Choose a region or cell", ""), ...options);
    selectInspectionElement(previousRegion);
    drawInspectionOverlay(page);
  }
  $("#inspect-selected-line").textContent = line
    ? `Line ${line.order + 1} · ${line.role ?? "text"} · ${line.confidence === undefined ? "confidence unavailable" : `${(line.confidence * 100).toFixed(1)}% confidence`}\n${line.text ?? ""}`
    : "Select a line in the overlay or list to inspect its recognition.";
  $("#inspect-data").textContent = line
    ? JSON.stringify({ text: line.text, visual: line.visual, confidence: line.confidence, detectionScore: line.detectionScore, role: line.role, order: line.order, box: line.box, layoutScore: line.layoutScore }, null, 2)
    : page?.inspection ? "Select a detected line to inspect." : "Enable crop capture before processing to inspect model inputs.";
  for (const [label, blob] of [["Original recognition crop", captured?.cropImage], ["Preprocessed Waraqa model input", captured?.inputImage]]) {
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
  if (line && !captured?.cropImage) {
    const hint = document.createElement("p");
    hint.textContent = "To view the actual crop and model input, enable capture in Models & settings and recognize again.";
    images.append(hint);
  }
  $("#inspect-structure").replaceChildren();
  if (page) {
    const structure = document.createElement("pre");
    structure.textContent = JSON.stringify({
      readingOrder: page.reconstruction?.page?.order,
      couplets: page.reconstruction?.page?.pairs,
      entries: page.reconstruction?.page?.entries,
      layout: page.layout, tables: page.tables,
      assets: page.reconstruction?.page?.assets,
    }, null, 2);
    $("#inspect-structure").append(structure);
  } else $("#inspect-structure").textContent = "Process a page to inspect its detected structure.";
  $("#inspect-metrics").textContent = page?.metrics
    ? JSON.stringify({ ...page.metrics, stages: state.events.filter((event) => event.pageNumber === page.pageNumber) }, null, 2)
    : "Stage timings appear here after processing.";
  $("#inspector-count").textContent = page?.lines?.length
    ? `${page.lines.length} lines · ${page.layout?.length ?? 0} regions`
    : "No results yet";
}

function inspectionElements(page) {
  return [
    ...(page?.layout ?? []).map((region) => ({
      ...region,
      label: region.label.replaceAll("_", " "),
      detail: `Layout confidence: ${(region.score * 100).toFixed(1)}%`,
    })),
    ...(page?.tables ?? []).flatMap((table, index) => table.cells.map((cell) => ({
      ...cell,
      label: `Table ${index + 1} · row ${cell.row + 1}, column ${cell.column + 1}`,
      detail: `Span: ${cell.rowspan} row(s) × ${cell.colspan} column(s)`,
    }))),
  ];
}

function selectInspectionElement(index) {
  const page = state.pages[state.pageIndex];
  const element = inspectionElements(page)[index];
  $("#inspect-element").value = element ? String(index) : "";
  $("#inspect-element-detail").textContent = element
    ? `${element.label} · ${element.detail} · Bounds: ${element.box.map(Math.round).join(", ")}`
    : "";
  drawInspectionOverlay(page);
}

function drawInspectionOverlay(page) {
  const overlay = $(".source-sheet");
  if (!overlay) return;
  overlay.querySelector(".source-overlay")?.remove();
  if (!page?.canvas || overlayToggle.getAttribute("aria-pressed") !== "true") return;
  const canvas = document.createElement("canvas");
  canvas.className = "source-overlay";
  const scale = Math.min(1, 820 / page.canvas.width, 700 / page.canvas.height);
  canvas.width = Math.round(page.canvas.width * scale);
  canvas.height = Math.round(page.canvas.height * scale);
  const ctx = canvas.getContext("2d");
  const layers = new Set([...$("#inspect-layers").querySelectorAll("input:checked")].map((input) => input.value));
  const draw = (items, color, numbered = false) => {
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.font = "14px sans-serif";
    for (const [index, item] of items.entries()) {
      const [x0, y0, x1, y1] = item.box.map((coordinate) => coordinate * scale);
      if (numbered) {
        ctx.beginPath();
        ctx.arc((x0 + x1) / 2, (y0 + y1) / 2, 9, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "white";
        ctx.textAlign = "center";
        ctx.fillText(String(index + 1), (x0 + x1) / 2, (y0 + y1) / 2 + 4);
        ctx.fillStyle = color;
      }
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
  const visibleLines = page.reconstruction ? page.lines : (page.liveDetections ?? []);
  if (layers.has("lines")) draw(visibleLines, "#087857");
  if (layers.has("cells")) draw((page.tables ?? []).flatMap((table) => table.cells ?? []), "#a34f00");
  if (layers.has("order")) draw(page.lines, "#1269bd", true);
  const elements = inspectionElements(page);
  const selectedElement = elements[$("#inspect-element").value];
  if (selectedElement) {
    ctx.lineWidth = 3;
    draw([selectedElement], "#ca5000");
  }
  const selectedLine = page.lines[$("#inspect-line").selectedIndex];
  if (selectedLine && $("[data-inspect-tab=lines]").classList.contains("active")) {
    ctx.lineWidth = 3;
    draw([{ box: selectedLine.box }], "#ca5000");
  }
  canvas.setAttribute("aria-label", "Source page with selected OCR layers");
  canvas.onclick = (event) => {
    const bounds = canvas.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width * page.canvas.width;
    const y = (event.clientY - bounds.top) / bounds.height * page.canvas.height;
    const contains = ({ box: [a, b, c, d] }) => x >= a && x <= c && y >= b && y <= d;
    const element = elements.findLastIndex((item, index) =>
      layers.has(index < (page.layout?.length ?? 0) ? "layout" : "cells") && contains(item));
    const index = layers.has("lines") || layers.has("order") ? visibleLines.findIndex(contains) : -1;
    if (index >= 0) {
      $("#pipeline-inspector").open = true;
      if (!page.reconstruction) {
        $("[data-inspect-tab=overlays]").click();
        $("#inspect-element-detail").textContent = `Detected line ${index + 1} · Recognition results are not yet available.`;
        return;
      }
      showInspectionLine(index);
      $("[data-inspect-tab=lines]").click();
      $("#inspect-line").selectedIndex = index;
      showInspection();
      drawInspectionOverlay(page);
    } else if (element >= 0) {
      $("#pipeline-inspector").open = true;
      $("[data-inspect-tab=overlays]").click();
      selectInspectionElement(element);
    }
  };
  canvas.onkeydown = (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    $("#pipeline-inspector").open = true;
    $("[data-inspect-tab=overlays]").click();
    showInspection(true);
    $("#inspect-element").focus();
  };
  canvas.tabIndex = 0;
  overlay.append(canvas);
}

function showInspectionLine(index) {
  $("#inspect-line").selectedIndex = index;
  showInspection();
  drawInspectionOverlay(state.pages[state.pageIndex]);
}

$("#inspect-line").onchange = () => {
  showInspection();
  drawInspectionOverlay(state.pages[state.pageIndex]);
};
$("#inspect-layers").onchange = () => drawInspectionOverlay(state.pages[state.pageIndex]);
$("#inspect-element").onchange = (event) => selectInspectionElement(event.target.value);
$("[data-inspect-tab]").parentElement.addEventListener("click", (event) => {
  const button = event.target.closest("[data-inspect-tab]");
  if (!button) return;
  document.querySelectorAll(".inspect-tab").forEach((tab) => {
    tab.classList.toggle("active", tab === button);
    tab.setAttribute("aria-pressed", String(tab === button));
  });
  document.querySelectorAll(".inspect-view").forEach((view) =>
    view.classList.toggle("active", view.dataset.inspectView === button.dataset.inspectTab));
  if (button.dataset.inspectTab === "lines") showInspection(true);
});
$("#pipeline-inspector").ontoggle = () => {
  if ($("#pipeline-inspector").open) showInspection(!$("#inspect-line").options.length);
  else {
    drawInspectionOverlay(state.pages[state.pageIndex]);
    inspectionUrls.forEach((url) => URL.revokeObjectURL(url));
    inspectionUrls = [];
    $("#inspect-images").replaceChildren();
  }
};

document.querySelectorAll("[data-workspace-tab]").forEach((button) => {
  button.onclick = () => {
    const target = button.dataset.workspaceTab;
    $("#workspace-frame").dataset.active = target;
    $("#workspace-frame").dataset.userTabOverride = "true";
    document.querySelectorAll("[data-workspace-tab]").forEach((tab) => {
      const selected = tab === button;
      tab.classList.toggle("active", selected);
      tab.setAttribute("aria-pressed", String(selected));
    });
    if (target === "inspector") {
      $("#pipeline-inspector").open = true;
      showInspection(true);
    }
  };
});

function activeDocument() {
  return { pages: state.pages, markdown: state.markdown };
}

function redrawViewer() {
  const page = state.pages[state.pageIndex];
  const viewer = $("#viewer");
  viewer.querySelector(".source-sheet")?.remove();
  viewer.querySelector(".viewer-placeholder").hidden = Boolean(page);
  viewer.classList.toggle("has-page", Boolean(page));
  if (!page) return;
  const canvas = document.createElement("canvas");
  canvas.className = "viewer-canvas";
  canvas.width = page.canvas.width;
  canvas.height = page.canvas.height;
  const draw = () => {
    const availableWidth = Math.max(1, viewer.clientWidth - 56);
    const availableHeight = Math.max(1, viewer.clientHeight - $(".viewer-toolbar").offsetHeight - 48);
    const fit = (state.fit === "width"
      ? Math.min(availableWidth / canvas.width, 1)
      : Math.min(availableWidth / canvas.width, availableHeight / canvas.height, 1)) * state.zoom;
    canvas.style.width = `${canvas.width * fit}px`;
    canvas.style.height = `${canvas.height * fit}px`;
    canvas.getContext("2d").drawImage(page.canvas, 0, 0);
  };
  draw();
  const sheet = document.createElement("div");
  sheet.className = "source-sheet";
  sheet.append(canvas);
  viewer.append(sheet);
  if ($("#pipeline-inspector").open) showInspection(true);
  else drawInspectionOverlay(page);
}

function redrawThumbnails() {
  const strip = $("#page-strip");
  strip.replaceChildren();
  strip.hidden = state.pages.length < 2;
  for (const [index, page] of state.pages.entries()) {
    const button = document.createElement("button");
    button.className = `thumb ${index === state.pageIndex ? "active" : ""}`;
    button.setAttribute("aria-current", index === state.pageIndex ? "page" : "false");
    button.setAttribute("aria-label", `Page ${page.pageNumber} · ${page.lines?.length ?? 0} recognized lines`);
    const canvas = document.createElement("canvas");
    canvas.width = page.canvas.width; canvas.height = page.canvas.height;
    canvas.getContext("2d").drawImage(page.canvas, 0, 0);
    button.append(canvas);
    button.onclick = () => { state.pageIndex = index; redrawViewer(); redrawThumbnails(); };
    strip.append(button);
  }
}

function updateOutput() {
  const mode = state.tab;
  previewUrls.forEach((url) => URL.revokeObjectURL(url));
  previewUrls.length = 0;
  $("#preview").style.display = mode === "preview" ? "block" : "none";
  $("#json-view").style.display = mode === "json" ? "block" : "none";
  $("#right-column").classList.toggle("has-results", state.pages.some((page) => page.lines?.length));
  if (mode === "preview") {
    const template = document.createElement("template");
    if (state.pages.length > 1 && state.pages.some((page) => page.reconstruction)) {
      for (const [index, page] of state.pages.entries()) {
        const section = document.createElement("section");
        section.className = "result-page";
        const jump = document.createElement("button");
        jump.className = "button";
        jump.textContent = `Page ${page.pageNumber} · Show source`;
        jump.onclick = () => {
          state.pageIndex = index;
          redrawViewer();
          redrawThumbnails();
          if (matchMedia("(max-width: 767px)").matches) $("[data-workspace-tab=document]").click();
        };
        const content = document.createElement("div");
        content.dir = "auto";
        const html = page.reconstruction && renderBookHtml([page.reconstruction.page]);
        if (html?.trim()) content.innerHTML = sanitizeBookHtml(html);
        else content.textContent = page.reconstruction ? "No text was recognized." : "Page has not been processed.";
        section.append(jump, content);
        template.content.append(section);
      }
    } else {
      template.innerHTML = state.bookHtml
        ? sanitizeBookHtml(state.bookHtml)
        : renderPreview(toMarkdown(activeDocument()));
    }
    for (const block of template.content.querySelectorAll("p,h1,h2,h3,h4,h5,h6,td,th,figcaption")) block.dir = "auto";
    const assets = Object.assign({}, ...state.pages.map((page) => page.assets ?? {}));
    for (const image of template.content.querySelectorAll("img")) {
      const path = image.getAttribute("src");
      const asset = path?.startsWith("assets/") && assets[path.slice(7)];
      if (!(asset instanceof Blob)) {
        image.replaceWith(document.createTextNode("Extracted image unavailable"));
        continue;
      }
      const url = URL.createObjectURL(asset);
      previewUrls.push(url);
      image.src = url;
    }
    $("#preview").replaceChildren(template.content);
  }
  const hasOutput = state.pages.some((page) => page.reconstruction);
  $("#copy-btn").disabled = $("#export-select").disabled = !hasOutput || state.running;
  if (mode === "preview" && !$("#preview").textContent.trim() && !$("#preview").querySelector("img")) {
    const message = document.createElement("p");
    message.dir = "ltr";
    message.textContent = hasOutput ? "No text was recognized." :
      state.running ? "Results appear as pages finish." : "Recognize the document to review its output here.";
    $("#preview").replaceChildren(message);
  }
  if (mode === "json") $("#json-view").textContent = toStructuredJson(activeDocument());
  $("#result-subhead").textContent = state.pages.length ? `${state.pages.length} page${state.pages.length === 1 ? "" : "s"} · ${state.pages.reduce((count, page) => count + page.lines.length, 0)} lines` : "Recognized text appears here";
}
const previewUrls = [];

async function openFiles(files, { sample = false } = {}) {
  if (state.running || state.openingDocument || environment.active) return;
  if (!sample && !files[0]) return;
  hideNotice();
  state.openingDocument = true;
  const sampleStatus = $("#sample-status");
  $("#sample-btn").disabled = $("#browse-btn").disabled = true;
  try {
    let file = files[0];
    if (sample) {
      sampleStatus.textContent = "Fetching the sample PDF…";
      const name = "40_hadith_nawawia.pdf";
      const response = await fetch(`${import.meta.env.BASE_URL}samples/${name}`);
      if (!response.ok) throw new Error(`Could not fetch the sample PDF (HTTP ${response.status}). Try again.`);
      file = new File([await response.blob()], name, { type: "application/pdf" });
      sampleStatus.textContent = "Opening the sample PDF…";
    }
    if (file.size > 100 * 1024 * 1024) throw new Error("This file is larger than 100 MB. Split it into smaller documents before processing.");
    const ingestionStarted = performance.now();
    $("#progress-label").textContent = "Loading document…";
    const source = await loadDocument(file, { onProgress: ({ completed, total }) => {
      const message = `Opening PDF · page ${completed} of ${total}`;
      if (sample) sampleStatus.textContent = message;
      announceProgress(message);
    } });
    state.source = source;
    $("#pipeline-panel").hidden = true;
      state.done = false; state.failed = false; state.cancelled = false; state.completedPages = 0; state.events = []; state.activeStage = null;
    state.markdown = undefined;
    state.bookHtml = "";
    state.ingestionMs = performance.now() - ingestionStarted;
    state.pages = source.pages.map((page) => ({ ...page, lines: [], tables: [] }));
    state.pages.forEach((page, index) => { page.pageNumber ??= index + 1; });
    setWorkspaceState("document");
    state.pageIndex = 0;
    $("#dropzone").hidden = true;
    $("#toolbar-file").textContent = `${file.name} · ${source.pages.length} page${source.pages.length === 1 ? "" : "s"}`;
    $("#file-name").textContent = file.name;
    $("#file-detail").textContent = `${(file.size / 1024 / 1024).toFixed(2)} MB · ${source.pages.length} page${source.pages.length === 1 ? "" : "s"}${source.nativeText ? " · text layer detected" : ""}`;
    $("#loaded-file-bar").hidden = false;
    $("#remove-file").hidden = false;
    if (source.nativeText) notice("Selectable PDF text is detected. This version currently renders pages and runs OCR; native text extraction is informational only.");
    $("#process-btn").disabled = false;
    $("#progress-label").textContent = source.nativeText ? "PDF text layer available · OCR remains selectable" : "Ready to process";
    $("#pipeline-state").textContent = "Ready";
    $("#workspace-frame").dataset.userTabOverride = "";
    $("#workspace-frame").dataset.active = "document";
    document.querySelectorAll("[data-workspace-tab]").forEach((tab, index) => {
      const selected = index === 0;
      tab.classList.toggle("active", selected);
      tab.setAttribute("aria-pressed", String(selected));
    });
    redrawViewer(); redrawThumbnails(); updateOutput();
  } catch (error) {
    notice(error.message || "Could not read this file.", true);
    $("#progress-label").textContent = "Unable to load document";
  } finally {
    state.openingDocument = false;
    $("#sample-btn").disabled = $("#browse-btn").disabled = false;
    sampleStatus.textContent = "";
  }
}

function announceProgress(label) {
  $("#progress-label").textContent = label;
}

const phaseLabels = {
  initialization: "Model initialization",
  preprocess: "Preprocessing",
  inference: "Model inference",
  postprocess: "Postprocessing",
  reconstruction: "Document reconstruction",
  render: "Document rendering",
};

function renderPipeline(event) {
  if (event?.type === "warning" && state.running) state.activeStage = { ...state.activeStage, warning: event.message };
  if (event?.type === "error") state.failed = true;
  if (event) {
    if (event.pageNumber !== undefined && state.events.some((seen) =>
      seen.pageNumber === event.pageNumber && seen.stage === event.stage && seen.at === event.at)) return;
    state.events.push(event);
    if (state.events.length > 1000) state.events.splice(0, state.events.length - 1000);
    if (event.phase !== "error" || !state.activeStage) {
      state.activeStage = event;
      state.activeStageReceivedAt = performance.now();
    }
    if (event.type === "error" || event.failed) {
      state.failed = true;
      state.activeStage = { ...state.activeStage, failed: true };
    }
  }
  const current = state.activeStage;
  if (window.matchMedia("(max-width: 767px)").matches && !$("#workspace-frame").dataset.userTabOverride) {
    const selected = state.done ? "results" : "document";
    $("#workspace-frame").dataset.active = selected;
    document.querySelectorAll("[data-workspace-tab]").forEach((tab) => {
      const activeTab = tab.dataset.workspaceTab === selected;
      tab.classList.toggle("active", activeTab);
      tab.setAttribute("aria-pressed", String(activeTab));
    });
  }
  const pageNumber = state.pages[Math.min(state.completedPages, state.pages.length - 1)]?.pageNumber;
  const stageOf = (entry) => /^(tables|couplets):/.exec(entry?.stage ?? "")?.[1] ??
    resolvePipelineStage(entry?.stage, entry?.phase);
  const active = stageOf(current);
  const terminal = {
    initialization: /^model-ready$|^model:reused:|^model:loaded:/,
    preprocess: /^recognition:preprocess:complete$/,
    detection: /^lines:detected:/,
    recognition: /^lines:recognized:/,
    layout: /^layout:regions:\d/,
    tables: /^tables:postprocess:complete$/,
    couplets: /^couplets:inference:complete$/,
    reconstruction: /^reconstruction:complete$/,
    render: /^document:render:complete$/,
  };
  const pageEvents = state.events.filter((entry) => entry.pageNumber === undefined || entry.pageNumber === pageNumber);
  const modelKeys = { detection: "lines", recognition: "reader", layout: "layout", tables: "tables", couplets: "couplets" };
  const definitions = {
    initialization: "Sum of reported model load times, including acquisition and session creation.",
    preprocess: "Measured grayscale conversion and recognition crop preparation on completed pages.",
    detection: "DBNet text line detection · model inference.",
    recognition: "Waraqa text recognition · model inference.",
    layout: "RT-DETRv2 document layout · model inference.",
    tables: "SLANet+ table structure · model inference.",
    couplets: "Poetry line pairing · model inference.",
    reconstruction: "Measured reconstruction on completed pages, including any table and couplet work.",
    render: "Elapsed time for the document rendering request.",
  };
  const finishedPages = state.pages.filter((page) => page.metrics);
  const intervals = (events, start, end) => {
    let opened;
    const times = [];
    for (const entry of events) {
      if (entry.stage === start) opened = entry.at;
      if (entry.stage === end && Number.isFinite(opened)) {
        times.push(entry.at - opened);
        opened = undefined;
      }
    }
    return times;
  };
  const duration = (key) => {
    if (modelKeys[key]) {
      const model = modelKeys[key];
      const measured = finishedPages.map(({ metrics }) => metrics.inferenceMs?.[model]);
      return [...measured, ...(state.completedPages < state.pages.length
        ? intervals(pageEvents, `${model}:inference:start`, `${model}:inference:complete`)
        : [])];
    }
    if (key === "initialization") return state.events.filter(({ stage }) => stage.startsWith("model:loaded:")).map(({ elapsedMs }) => elapsedMs);
    if (key === "preprocess") return finishedPages.flatMap(({ metrics }) => [metrics.stageMs?.rasterToGray, metrics.stageMs?.crops]);
    if (key === "reconstruction") return finishedPages.map(({ metrics }) => metrics.stageMs?.reconstruction);
    return intervals(state.events, "document:render:start", "document:render:complete");
  };
  let scrollTarget;
  document.querySelectorAll("#stage-list li").forEach((item) => {
    const key = item.dataset.stage;
    const completed = pageEvents.some((entry) => terminal[key].test(entry.stage));
    const latestActive = key === active && !terminal[key].test(current?.stage);
    const failed = latestActive && state.failed;
    const running = latestActive && state.running && !state.failed && !state.cancelled;
    const recorded = duration(key).filter((ms) => Number.isFinite(ms) && ms >= 0);
    const ranEarlier = state.done && recorded.length > 0 && Boolean(modelKeys[key]);
    const skipped = state.done && !ranEarlier && (
      !completed && ["tables", "couplets"].includes(key) ||
      key === "recognition" && !recorded.length && pageEvents.some(({ stage }) => stage === "lines:recognized:0")
    );
    item.classList.toggle("active", running);
    item.classList.toggle("complete", (completed && !skipped || ranEarlier) && !running && !failed);
    item.classList.toggle("failed", failed);
    item.classList.toggle("skipped", skipped);
    const status = failed ? "Failed" : running ? "Running" : skipped ? "Not run" : completed || ranEarlier ? "Complete" : state.cancelled ? "Stopped" : "Pending";
    const ongoingInference = running && modelKeys[key] && current?.stage === `${modelKeys[key]}:inference:start`;
    const runStart = current?.stage === "document:render:start" ? current.at
      : ongoingInference ? state.activeStageReceivedAt : undefined;
    const liveTime = running && Number.isFinite(runStart)
      ? `${ongoingInference ? "≥" : ""}${(Math.floor((performance.now() - runStart) / 100) / 10).toFixed(1)} s` : null;
    const text = failed || skipped ? status : liveTime ?? (recorded.length
      ? `${(recorded.reduce((sum, ms) => sum + ms, 0) / 1000).toFixed(2)} s` : "—");
    const detail = ongoingInference ? " Live elapsed is a lower bound since the worker's start event arrived."
      : recorded.length || liveTime || skipped ? "" : " No measurement available.";
    item.title = `${status}. ${definitions[key]}${detail}`;
    item.querySelector("i").setAttribute("aria-label", status);
    item.querySelector("i").setAttribute("role", "img");
    if (running || failed) scrollTarget = item;
    if (item.lastElementChild.textContent !== text) item.lastElementChild.textContent = text;
  });
  const steps = $("#stage-list");
  if (scrollTarget && steps.dataset.active !== scrollTarget.dataset.stage) {
    steps.dataset.active = scrollTarget.dataset.stage;
    const left = scrollTarget.getBoundingClientRect().left - steps.getBoundingClientRect().left + steps.scrollLeft;
    if (left < steps.scrollLeft || left + scrollTarget.offsetWidth > steps.scrollLeft + steps.clientWidth) {
      steps.scrollLeft = left - (steps.clientWidth - scrollTarget.offsetWidth) / 2;
    }
  }
  $("#pipeline-state").textContent = !state.running && state.failed ? "Failed" : state.cancelled ? "Cancelled" : "Wall time";
  $(".app-shell").classList.toggle("cancelled-run", !state.running && state.cancelled);
  $("#replace-doc").disabled = $("#remove-file").disabled = $("#rotate").disabled = $("#model-select").disabled = state.running;
  if (!state.running) $("#process-btn").textContent = state.failed ? "Retry OCR" : state.done ? "Recognize again" : "Recognize document";
  if (state.running && state.startedAt) $("#elapsed").textContent = `${((performance.now() - state.startedAt) / 1000).toFixed(1)} s`;
}

async function processDocument() {
  if (!state.source || state.running || state.openingDocument || environment.active) return;
  hideNotice();
  state.running = true; state.cancelled = false; state.startedAt = performance.now();
  state.done = false; state.failed = false; state.events = []; state.activeStage = null; state.completedPages = 0;
  $("#pipeline-panel").hidden = false;
  $("#stage-list").scrollLeft = 0;
  delete $("#stage-list").dataset.active;
  $("#workspace-frame").dataset.userTabOverride = "";
  if (window.matchMedia("(max-width: 767px)").matches) $("#workspace-frame").dataset.active = "document";
  setWorkspaceState("processing");
  state.markdown = undefined;
  state.bookHtml = "";
  for (const page of state.pages) {
    page.lines = [];
    page.tables = [];
    for (const key of ["layout", "inspection", "reconstruction", "assets", "rejected", "metrics", "liveDetections"]) delete page[key];
  }
  redrawThumbnails();
  redrawViewer();
  updateOutput();
  const inspect = $("#capture-tensors").checked ? "tensors" : $("#capture-inspection").checked;
  $("#process-btn").disabled = true; $("#cancel-btn").disabled = false;
$("#engine-status").textContent = `Loading ${manifest.recognizers[state.version].label} · WebAssembly`;
  const active = state.pages;
  let completed = 0;
  try {
    for (const page of active) {
      if (state.cancelled) break;
      announceProgress(`Recognizing page ${completed + 1} of ${active.length}`);
      renderPipeline();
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
      $("#page-strip").children[completed]?.setAttribute(
        "aria-label", `Page ${page.pageNumber} · ${page.lines.length} recognized lines`,
      );
      page.tables = result.results.tables ?? [];
      page.layout = result.results.layout ?? [];
      page.reconstruction = result.results.reconstruction;
      page.assets = result.results.reconstruction.assets ?? {};
      page.rejected = result.results.rejected;
      page.metrics = {
        ...result.results.metrics, documentIngestionMs: state.ingestionMs,
        bitmapMs: workerStarted - bitmapStarted, workerRoundTripMs,
      };
      state.completedPages = completed + 1;
      for (const stageEvent of result.results.metrics.stageEvents ?? []) {
        if (!state.events.some((seen) => seen.pageNumber === stageEvent.pageNumber && seen.stage === stageEvent.stage && seen.at === stageEvent.at)) state.events.push(stageEvent);
      }
      if (state.events.length > 1000) state.events.splice(0, state.events.length - 1000);
      if ($("#pipeline-inspector").open) showInspection(true);
      else if (page === state.pages[state.pageIndex]) {
        $("#inspector-count").textContent = `${page.lines.length} lines · ${page.layout.length} regions`;
      }
      completed += 1;
      announceProgress(`Recognized ${completed} of ${active.length} pages`);
      updateOutput();
    }
    if (!state.cancelled && completed) {
      try {
      const renderStart = performance.now();
      renderPipeline({ stage: "document:render:start", phase: "render", at: renderStart });
      const rendered = await engine.renderBook(active.map((page) => ({
        ...page.reconstruction.page,
        imageAssets: page.reconstruction.imageAssets,
      })));
      state.markdown = rendered.results;
      state.bookHtml = rendered.html ?? "";
      renderPipeline({ stage: "document:render:complete", phase: "render", at: performance.now() });
      } catch (error) {
        state.markdown = "";
        state.bookHtml = "";
        renderPipeline({ stage: "document:render:failed", phase: "error", at: performance.now(), error: error.message });
        throw new Error(`Book rendering failed: ${error.message}`, { cause: error });
      }
    }
    state.done = !state.cancelled && completed > 0;
    if (state.cancelled && window.matchMedia("(max-width: 767px)").matches) {
      $("#workspace-frame").dataset.userTabOverride = "";
      $("#workspace-frame").dataset.active = "document";
    }
    setWorkspaceState(state.done ? "completed" : "document");
    if (state.done) state.activeStage = { stage: "document:complete", phase: "complete", at: performance.now() };
    announceProgress(state.cancelled ? `Cancelled after ${completed} page${completed === 1 ? "" : "s"}` : "Recognition complete");
    $("#elapsed").textContent = `${((performance.now() - state.startedAt) / 1000).toFixed(1)} s`;
    const firstMetrics = active.find((page) => page.metrics)?.metrics;
    $("#engine-status").textContent = `Waraqa ${state.version} · WASM · ${firstMetrics?.detector ?? "no detector"} · ${completed} pages`;
  } catch (error) {
    if (error.name !== "AbortError") notice(error.message || "Recognition failed.", true);
    if (error.name === "AbortError") state.cancelled = true;
    announceProgress("Recognition stopped");
    state.failed = error.name !== "AbortError";
    setWorkspaceState(state.failed ? "failure" : "document");
    if (state.failed) state.activeStage = { ...state.activeStage, failed: true, error: error.message };
  } finally {
    state.running = false;
    $("#elapsed").textContent = `${((performance.now() - state.startedAt) / 1000).toFixed(1)} s`;
    $("#process-btn").disabled = false;
    $("#cancel-btn").disabled = true;
    updateOutput();
    renderPipeline();
  }
}

engine.onEvent = (event) => {
  if (environment.active) {
    environment.event(event);
    return;
  }
  if (event.detections || event.regions) {
    const page = state.pages.find((candidate) => candidate.pageNumber === event.pageNumber);
    if (page) {
      if (event.detections) page.liveDetections = event.detections;
      if (event.regions) page.layout = event.regions;
      if (page === state.pages[state.pageIndex]) drawInspectionOverlay(page);
    }
  }
  if (event.type === "ready") {
    $("#engine-status").textContent = "Waraqa OCR engine · runs locally";
    return;
  }
  if (event.type === "status") {
    renderPipeline(event);
    if (state.running) {
      const phaseName = event.stage?.startsWith("dbnet") ? "Line detector · DBNet"
        : event.stage?.startsWith("reader") || event.stage?.startsWith("lines:recognized") ? "Recognition · Waraqa"
          : event.stage?.startsWith("layout") ? "Layout · RT-DETRv2"
            : event.stage?.startsWith("upstream:couplets") ? "Poetry couplet inference"
              : event.stage?.startsWith("reconstruction") ? "Reading order & reconstruction"
                : event.stage?.startsWith("model:") || event.stage?.startsWith("initializing") ? "Model initialization"
                  : phaseLabels[event.phase] ?? event.stage;
      const label = event.modelLabel ? `${event.modelLabel} · ` : "";
      $("#progress-label").textContent = `${label}${phaseName}`;
      if (event.lineCount !== undefined && (event.stage?.startsWith("lines:") || event.stage?.startsWith("reader:"))) {
        $("#progress-label").textContent = `${label}${event.lineCount} lines · ${phaseName}`;
      }
    }
  } else if (event.type === "diagnostic") {
    renderPipeline({ ...event, stage: `diagnostic:${event.name ?? "worker"}`, phase: event.phase ?? "engine", at: performance.now() });
  }
  if (event.type === "progress" && event.total) {
    const label = state.activeStage?.modelLabel ?? "Model";
    const message = `${label} · Downloading ${(event.received / 1048576).toFixed(1)} / ${(event.total / 1048576).toFixed(1)} MB`;
    if ($("#progress-label").textContent !== message) $("#progress-label").textContent = message;
  }
  if (event.type === "warning") notice(event.message);
};

$("#browse-btn").onclick = () => fileInput.click();
$("#sample-btn").onclick = () => openFiles([], { sample: true });
$("#replace-doc").onclick = () => fileInput.click();
$("#viewer-open").onclick = () => fileInput.click();
$("#new-doc")?.addEventListener("click", () => fileInput.click());
fileInput.onchange = () => openFiles(fileInput.files);
$("#dropzone").ondragover = (event) => { event.preventDefault(); $("#dropzone").classList.add("dragover"); };
$("#dropzone").ondragleave = () => $("#dropzone").classList.remove("dragover");
$("#dropzone").ondrop = (event) => { event.preventDefault(); $("#dropzone").classList.remove("dragover"); openFiles(event.dataTransfer.files); };
$("#remove-file").onclick = () => {
  state.source = null; state.pages = []; state.markdown = undefined; fileInput.value = "";
  state.bookHtml = "";
  state.cancelled = false;
  hideNotice();
  $("#dropzone").hidden = false; $("#process-btn").disabled = true;
  $("#toolbar-file").textContent = "No document open";
  $("#remove-file").hidden = true;
  $("#pipeline-panel").hidden = true;
  state.done = false; state.failed = false; state.events = []; state.activeStage = null; state.completedPages = 0;
  setWorkspaceState("empty");
  renderPipeline();
  redrawViewer(); redrawThumbnails(); updateOutput();
};
$("#process-btn").onclick = processDocument;
$("#cancel-btn").onclick = () => {
  state.cancelled = true;
  $("#pipeline-state").textContent = "Cancelling";
  $("#progress-label").textContent = "Cancelling after current inference…";
  engine.cancel();
};
$("#model-select").value = state.version;
$("#model-select").onchange = (event) => {
  const version = event.target.value;
  if (version === state.version) return;
  $(".model-dialog")?.close();
  void environment.open(version);
};
$("#zoom-in").onclick = () => { state.zoom = Math.min(3, state.zoom + .15); redrawViewer(); $("#zoom-value").textContent = `${Math.round(state.zoom * 100)}%`; };
$("#zoom-out").onclick = () => { state.zoom = Math.max(.4, state.zoom - .15); redrawViewer(); $("#zoom-value").textContent = `${Math.round(state.zoom * 100)}%`; };
$("#zoom-value").onclick = () => { state.zoom = 1; redrawViewer(); $("#zoom-value").textContent = "100%"; };
$("#fit-page").onclick = () => { state.fit = "page"; state.zoom = 1; redrawViewer(); $("#zoom-value").textContent = "100%"; };
$("#fit-width").onclick = () => { state.fit = "width"; state.zoom = 1; redrawViewer(); $("#zoom-value").textContent = "100%"; };
$("#rotate").onclick = () => {
  const page = state.pages[state.pageIndex];
  if (!page || state.running) return;
  if (page.reconstruction) {
    notice("Rotate before recognition. To keep the displayed results aligned with the source, reopen the document before changing its orientation.");
    return;
  }
  const rotated = new OffscreenCanvas(page.canvas.height, page.canvas.width);
  const ctx = rotated.getContext("2d");
  ctx.translate(rotated.width / 2, rotated.height / 2);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(page.canvas, -page.canvas.width / 2, -page.canvas.height / 2);
  page.canvas = rotated;
  redrawViewer(); redrawThumbnails();
};
$("#copy-btn").onclick = async () => {
  const text = state.tab === "json" ? $("#json-view").textContent : toMarkdown(activeDocument());
  try { await navigator.clipboard.writeText(text); $("#copy-btn").textContent = "Copied"; setTimeout(() => { $("#copy-btn").textContent = "Copy"; }, 1400); }
  catch { notice("Clipboard access is unavailable. Select the text and copy it manually.", true); }
};
$("#export-select").onchange = async (event) => {
  if (!event.target.value || !state.pages.length) return;
  try { await exportResult(activeDocument(), event.target.value, state.source.name); }
  catch (error) { notice(error.message, true); }
  event.target.value = "";
};
setInterval(() => {
  if (state.running) renderPipeline();
}, 250);
document.querySelectorAll(".tab").forEach((button) => button.onclick = () => {
  state.tab = button.dataset.tab;
  document.querySelectorAll(".tab").forEach((item) => {
    item.classList.toggle("active", item === button);
    item.setAttribute("aria-pressed", String(item === button));
  });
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
  if ($(".model-dialog")) return;
  let cache;
  let keys;
  try {
    cache = await caches.open("waraqa-model-files-v1");
    keys = new Set([...await listModels(), ...(await cache.keys()).map(({ url }) => url)]);
  } catch (error) {
    notice(`Could not read model cache: ${error.message}`, true);
    return;
  }
  const entries = Object.entries(manifest.recognizers);
  const dialog = document.createElement("dialog");
  dialog.className = "model-dialog";
  dialog.setAttribute("aria-labelledby", "models-title");
  dialog.innerHTML = `<div class="dialog"><h2 id="models-title">Models & settings</h2><p>Stored files are checked for integrity before use. A stored file does not indicate an initialized session.</p>${entries.map(([key, model]) => `<div class="model-item"><div>${model.label}<small>${(model.size / 1048576).toFixed(1)} MB · <span role="status">${keys.has(model.url) ? "Cached" : "Not downloaded"}</span></small></div><button class="button" data-model="${key}" ${state.running ? "disabled" : ""}>${keys.has(model.url) ? "Remove download" : "Download"}</button></div>`).join("")}<button class="button" id="close-models">Done</button></div>`;
  document.body.append(dialog);
  if (Number.isFinite(state.setupMs)) {
    const timing = document.createElement("p");
    timing.textContent = `Last environment setup: ${(state.setupMs / 1000).toFixed(1)} s. Document processing is timed separately.`;
    dialog.querySelector(".dialog p").after(timing);
  }
  const preferences = $(".process-panel");
  dialog.querySelector(".dialog p").after(preferences);
  dialog.showModal();
  const downloads = new Map();
  dialog.addEventListener("close", () => {
    downloads.forEach((controller) => controller.abort());
    $("#pipeline-panel").append(preferences);
    dialog.remove();
  });
  dialog.onclick = async (event) => {
    if (event.target === dialog || event.target.id === "close-models") { dialog.close(); return; }
    const key = event.target.dataset.model;
    if (!key) return;
    const model = manifest.recognizers[key];
    const button = event.target;
    const status = button.closest(".model-item").querySelector("[role=status]");
    if (downloads.has(key)) {
      downloads.get(key).abort();
      return;
    }
    if (keys.has(model.url)) {
      button.disabled = true;
      try {
        await deleteModel(model.url);
        await cache.delete(model.url);
        keys.delete(model.url);
        status.textContent = "Not downloaded";
        button.textContent = "Download";
      } catch (error) {
        status.textContent = `Cache error: ${error.message}`;
      } finally {
        button.disabled = false;
      }
      return;
    }
    const controller = new AbortController();
    downloads.set(key, controller);
    status.textContent = "Downloading…";
    button.textContent = "Cancel download";
    try {
      const blob = await ensureModel(model, ({ received, total }) => {
        const text = `Downloading · ${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`;
        if (status.textContent !== text) status.textContent = text;
      }, controller.signal);
      controller.signal.throwIfAborted();
      await cacheModel(model, blob);
      keys.add(model.url);
      status.textContent = "Cached";
      button.textContent = "Remove download";
    } catch (error) {
      status.textContent = controller.signal.aborted ? "Download cancelled" : error.message;
      button.textContent = "Retry download";
    } finally {
      downloads.delete(key);
    }
  };
}

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}
void environment.open(state.version);
