import * as ort from "onnxruntime-web/wasm";
import manifest from "./models.json";
import { decodeCtc } from "./decode.js";
import { logicalFromVisual } from "./bidi.js";
import { ensureModel } from "./cache.js";
import { WARAQA_ALPHABET } from "./vocabulary.js";
import { decodeTableCells, populateTable, prepareTableModel } from "./tables.js";
import { layoutRegions } from "./layout.js";
import { lineCrop } from "./crop.js";
import { dbnetImage, dbnetPolygons, vision, recognitionInput } from "./vision.js";
import { reconstructUpstream, renderUpstreamBook } from "./upstream.js";

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.wasm.simd = true;
// The ORT loader requests these two assets separately. Use explicit properties
// (the ORT 1.31 API names are `mjs` and `wasm`, not the filenames).
const wasmBase = new URL("/", self.location.href);
ort.env.wasm.wasmBinary = undefined;
ort.env.wasm.wasmPaths = {
  mjs: new URL("ort-wasm-simd-threaded.mjs", wasmBase).href,
  wasm: new URL("ort-wasm-simd-threaded.wasm", wasmBase).href,
};

let session;
let alphabet;
let modelVersion;
let cancelled = false;
let detectorSession;
let tableSession;
let layoutSession;
let coupletSession;
let sharedAbort;
let inferenceMs;
const lifecycle = { loads: {}, sessions: {}, releases: 0 };

async function loadSession(name, model, stage, signal, prepare = (buffer) => buffer, optimization = "all") {
  post("status", { stage: "model:loading", model: name, modelLabel: model.label });
  const start = performance.now();
  const blob = await ensureModel(model, (progress) => post("progress", { stage, ...progress }), signal);
  const acquired = performance.now();
  const data = prepare(await blob.arrayBuffer());
  signal.throwIfAborted();
  const creating = performance.now();
  const created = await ort.InferenceSession.create(data, {
    executionProviders: ["wasm"], graphOptimizationLevel: optimization,
  });
  lifecycle.loads[name] = {
    acquisitionMs: acquired - start, materializationMs: creating - acquired,
    sessionMs: performance.now() - creating,
  };
  lifecycle.sessions[name] = (lifecycle.sessions[name] ?? 0) + 1;
  stage(`model:loaded:${name}`, {
    phase: "initialization", model: name, modelLabel: model.label,
    elapsedMs: performance.now() - start, lifecycle: { ...lifecycle.sessions },
  });
  return created;
}

async function releaseSession(name, value) {
  if (!value) return;
  await value.release();
  lifecycle.releases += 1;
  if (lifecycle.sessions[name]) lifecycle.sessions[name] = Math.max(0, lifecycle.sessions[name] - 1);
  stage(`model:released:${name}`, { phase: "initialization", model: name, lifecycle: { ...lifecycle.sessions } });
}

async function runModel(name, model, feeds) {
  stage(`${name}:inference:start`);
  const start = performance.now();
  try {
    const result = await model.run(feeds);
    stage(`${name}:inference:complete`);
    return result;
  } finally {
    if (inferenceMs) inferenceMs[name] = (inferenceMs[name] ?? 0) + performance.now() - start;
  }
}

async function upstreamInference(name, descriptor, buffers, signal) {
  stage(`upstream:${name}:start`);
  signal.throwIfAborted();
  const [names, shapes] = JSON.parse(descriptor);
  const feeds = {};
  let output;
  try {
  if (name === "couplets") {
      coupletSession ??= await loadSession(name, manifest.documentModels.couplets, "couplet-download", signal);
    } else if (name === "tables") {
    tableSession ??= await loadSession(name, manifest.documentModels.tables, "table-download", signal,
        prepareTableModel, "disabled");
    } else {
      throw new Error(`Unsupported upstream inference stage: ${name}`);
    }
    for (const [index, key] of names.entries()) {
      const buffer = buffers[index].getBuffer("f32");
      try { feeds[key] = new ort.Tensor("float32", buffer.data.slice(), shapes[index]); }
      finally { buffer.release(); }
    }
    output = await runModel(name, name === "couplets" ? coupletSession : tableSession, feeds);
    stage(`upstream:${name}:complete`);
    const result = JSON.stringify(Object.values(output).map((tensor) => [tensor.dims, Array.from(tensor.data)]));
    return result;
  } finally {
    for (const tensor of Object.values(feeds)) tensor.dispose();
    for (const tensor of Object.values(output ?? {})) tensor.dispose();
  }
}

function post(type, data = {}) {
  self.postMessage({ type, ...data });
}

let activePageNumber;
function stageEvent(name, detail = {}) {
  post("status", {
    stage: name, phase: detail.phase ?? "engine", at: performance.now(),
    pageNumber: detail.pageNumber ?? activePageNumber, ...detail,
  });
}

function stage(name, detail = {}) {
  stageEvent(name, detail);
}

async function load(version, signal) {
  const entry = manifest.recognizers[version];
  if (!entry) throw new Error("Unknown Waraqa model variant.");
  post("status", { stage: "initializing-wasm", phase: "initialization", model: version, modelLabel: entry.label, at: performance.now() });
  const created = await loadSession(version, entry, "download", signal);
  const previous = session;
  session = created;
  alphabet = WARAQA_ALPHABET;
  modelVersion = version;
  if (previous) {
    await previous.release();
    lifecycle.releases += 1;
  }
  post("status", { stage: "model-ready", phase: "initialization", model: version, modelLabel: entry.label, at: performance.now() });
}

async function ensureLoaded(version, signal) {
  if (session && modelVersion === version) {
    stage(`model:reused:${version}`, { phase: "initialization", model: version, modelLabel: manifest.recognizers[version].label });
    return;
  }
  if (WARAQA_ALPHABET.length !== 223) throw new Error("Waraqa vocabulary integrity check failed.");
  await load(version, signal);
}

function fitLine(cv, line) {
  if (line.data) return recognitionInput(cv, line.data, line.width, line.height);
  const { width, height } = line;
  const pixels = line.getContext("2d").getImageData(0, 0, width, height).data;
  const gray = Uint8Array.from({ length: width * height }, (_, p) =>
    Math.round(0.299 * pixels[p * 4] + 0.587 * pixels[p * 4 + 1] + 0.114 * pixels[p * 4 + 2]));
  return recognitionInput(cv, gray, width, height);
}

async function recognizeTable(pageCanvas, region, signal) {
  const model = manifest.documentModels.tables;
  if (!tableSession) {
    tableSession = await loadSession("tables", model, "table-download", signal, prepareTableModel, "disabled");
  } else {
    stage("model:reused:tables", { phase: "initialization", model: "tables", modelLabel: model.label });
  }

  const [x0, y0, x1, y1] = region.box.map(Math.trunc);
  const left = Math.max(0, x0 - 8), top = Math.max(0, y0 - 8);
  const width = Math.min(pageCanvas.width, x1 + 8) - left;
  const height = Math.min(pageCanvas.height, y1 + 8) - top;
  if (width <= 0 || height <= 0) return [];
  const size = 488, side = Math.max(width, height);
  const w = Math.max(1, Math.floor(width * size / side));
  const h = Math.max(1, Math.floor(height * size / side));
  const scaled = new OffscreenCanvas(w, h);
  const ctx = scaled.getContext("2d");
  ctx.drawImage(pageCanvas, left, top, width, height, 0, 0, w, h);
  const pixels = ctx.getImageData(0, 0, w, h).data;
    const data = new Float32Array(3 * size * size);
  const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      const gray = (0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]) / 255;
      for (let c = 0; c < 3; c += 1) data[c * size * size + y * size + x] = (gray - mean[c]) / std[c];
    }
  }
    const tensor = new ort.Tensor("float32", data, [1, 3, size, size]);
  let outputs;
  try {
    stage("tables:preprocess:start", { phase: "preprocess" });
    outputs = await runModel("tables", tableSession, { x: tensor });
    stage("tables:postprocess:start", { phase: "postprocess" });
    const locations = outputs["save_infer_model/scale_0.tmp_0"];
    const probabilities = outputs["save_infer_model/scale_1.tmp_0"];
    return decodeTableCells(probabilities.data, locations.data, side, left, top);
  } finally {
    tensor.dispose();
    Object.values(outputs ?? {}).forEach((value) => value.dispose?.());
  }
}

async function recognize(lines, signal, inspect = false) {
  stage("reader:preprocess:start", { phase: "preprocess", lineCount: lines.length });
  if (!lines.length) return [];
  const cv = await vision();
  const order = lines.map((line, index) => ({ index, width: Math.min(2048, line.width * 64 / line.height) }))
    .sort((a, b) => a.width - b.width);
  const results = new Array(lines.length);
  for (let start = 0; start < order.length;) {
    if (signal.aborted || cancelled) throw new DOMException("Recognition cancelled.", "AbortError");
    let end = start + 1;
    // Avoid padding short table cells to the width of a long body line.
    while (end < order.length && end - start < 16 && order[end].width <= order[start].width * 2) end += 1;
    const batch = order.slice(start, end);
    const recognized = await recognizeBatch(batch.map(({ index }) => fitLine(cv, lines[index])), signal, inspect);
    batch.forEach(({ index }, i) => { results[index] = recognized[i]; });
    start = end;
  }
  stage("reader:postprocess:complete", { phase: "postprocess", lineCount: results.length });
  return results;
}

async function recognizeBatch(fitted, signal, inspect) {
  stage(`reader:preprocess:batch:${fitted.length}`, { phase: "preprocess", lineCount: fitted.length });
  const paddedWidth = Math.ceil((Math.max(...fitted.map((line) => line.width)) + 16) / 4) * 4;
  const height = 64;
  const input = new Float32Array(fitted.length * height * paddedWidth);
  const widths = new BigInt64Array(fitted.length);
  fitted.forEach((line, index) => {
    for (let y = 0; y < height; y += 1) {
      input.set(line.output.subarray(y * line.width, (y + 1) * line.width), index * height * paddedWidth + y * paddedWidth);
    }
    widths[index] = BigInt(line.width);
  });
  const imageTensor = new ort.Tensor("float32", input, [fitted.length, 1, height, paddedWidth]);
  const widthTensor = new ort.Tensor("int64", widths, [fitted.length]);
  const feeds = {
    image: imageTensor,
    widths: widthTensor,
  };
  if (signal.aborted || cancelled) {
    imageTensor.dispose();
    widthTensor.dispose();
    throw new DOMException("Recognition cancelled.", "AbortError");
  }
  try {
    const output = await runModel("reader", session, feeds);
    stage(`reader:batch:complete:${fitted.length}`);
    const logits = output.logprobs;
    const lengths = output.lengths.data;
    const classCount = logits.dims.at(-1);
    const timeSteps = logits.dims[1];
    const results = [];
    for (let row = 0; row < fitted.length; row += 1) {
      const rowData = logits.data.subarray(row * timeSteps * classCount, (row + 1) * timeSteps * classCount);
      const decoded = decodeCtc(rowData, Number(lengths[row]), classCount, alphabet);
      const visual = decoded.text.trim();
      const result = { ...decoded, visual, text: logicalFromVisual(visual).trim() };
      if (inspect) {
        const preview = new OffscreenCanvas(paddedWidth, height);
        const ctx = preview.getContext("2d");
        const pixels = ctx.createImageData(paddedWidth, height);
        for (let p = 0; p < paddedWidth * height; p += 1) {
          const value = Math.round(255 * (1 - input[row * paddedWidth * height + p]));
          const i = p * 4;
          pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = value;
          pixels.data[i + 3] = 255;
        }
        ctx.putImageData(pixels, 0, 0);
        result.inputImage = await preview.convertToBlob();
        result.inputWidth = fitted[row].width;
        result.inputShape = imageTensor.dims;
        result.outputShape = [Number(lengths[row]), classCount];
        if (inspect === "tensors") {
          result.inputTensor = new Blob([input.subarray(row * paddedWidth * height, (row + 1) * paddedWidth * height)]);
          result.outputTensor = new Blob([rowData.subarray(0, Number(lengths[row]) * classCount)]);
        }
      }
      results.push(result);
    }
    logits.dispose();
    output.lengths.dispose();
    return results;
  } finally {
    imageTensor.dispose();
    widthTensor.dispose();
  }
}

async function recognizeDocumentPage(page, signal, inspect, pageNumber) {
  activePageNumber = pageNumber;
  stage("page:start", { phase: "preprocess", pageNumber });
  const started = performance.now();
  const bitmap = page;
  const maxSourceSide = Math.max(bitmap.width, bitmap.height);
  stage(`bitmap:${bitmap.width}x${bitmap.height}`);
  const width = bitmap.width;
  const height = bitmap.height;
  stage(`raster:${width}x${height}`, { phase: "preprocess", width, height });
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.fillStyle = "white";
  context.fillRect(0, 0, width, height);
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const { data } = context.getImageData(0, 0, width, height);
  const gray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
    gray[p] = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
  }
  const grayReady = performance.now();
  const detected = await detectLines(gray, width, height, signal, inspect);
  const detectionReady = performance.now();
  const boxes = detected.boxes;
  stage(`lines:detected:${boxes.length}`, { phase: "postprocess", lineCount: boxes.length, detections: detected.detections });
  const lines = boxes.map((box) => {
    const crop = lineCrop(gray, width, height, box, boxes);
    return crop.width ? crop : { width: 1, height: 1, data: Uint8Array.of(255) };
  });
  const cropsReady = performance.now();
  const recognition = await recognize(lines, signal, inspect);
  stage(`lines:recognized:${recognition.length}`, { phase: "postprocess", lineCount: recognition.length });
  recognition.forEach((line, index) => {
    const detection = detected.detections?.[index];
    if (detection) {
      line.polygon = detection.polygon;
      line.detectionScore = detection.score;
    }
  });
  if (inspect) {
    for (const [index, crop] of lines.entries()) {
      signal.throwIfAborted();
      const image = new OffscreenCanvas(crop.width, crop.height);
      const ctx = image.getContext("2d");
      const pixels = ctx.createImageData(crop.width, crop.height);
      for (let p = 0; p < crop.data.length; p += 1) {
        const i = p * 4;
        pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = crop.data[p];
        pixels.data[i + 3] = 255;
      }
      ctx.putImageData(pixels, 0, 0);
      recognition[index].cropImage = await image.convertToBlob();
    }
  }
  const recognitionReady = performance.now();
  const layout = await detectLayout(canvas, width, height, signal);
  stage(`layout:regions:${layout.length}`, { phase: "postprocess", regionCount: layout.length, regions: layout });
  const layoutReady = performance.now();
  const upstream = await reconstructUpstream(new URL("upstream/", wasmBase), {
    name: `page-${pageNumber}`, width, height, boxes, regions: layout,
    visuals: recognition.map((line) => line.visual),
    texts: recognition.map((line) => line.text),
  }, gray, (name, descriptor, ...buffers) => upstreamInference(name, descriptor, buffers, signal));
  stage(`reconstruction:lines:${upstream.page.lines.length}`, { phase: "reconstruction", lineCount: upstream.page.lines.length });
  stage("reconstruction:complete", { phase: "reconstruction" });
  const ordered = upstream.page.order.map((index, order) => ({
    ...recognition[index], ...upstream.page.lines[index], order,
  }));
  const orderReady = performance.now();
  const tables = upstream.page.assets.filter((asset) => asset.label === "table")
    .map(({ box, cells, spans }) => ({
      box, rows: cells, spans,
      cells: upstream.tableGeometry.find((table) => table.box.every((coordinate, i) => coordinate === box[i]))?.cells ?? [],
    }));
  const assetBlobs = Object.fromEntries(Object.entries(upstream.assetCrops ?? {}).map(([name, data]) =>
    [name, `data:image/png;base64,${data}`]));
  const finished = performance.now();
  return { lines: ordered, tables, layout, rejected: detected.rejected,
    reconstruction: { page: upstream.page, markdown: upstream.markdown, tableGeometry: upstream.tableGeometry, assets: assetBlobs },
    metrics: {
    detector: detected.detector, layout: "Waraqa RT-DETRv2", elapsedMs: finished - started, inferenceMs,
    stageMs: {
      rasterToGray: grayReady - started, detection: detectionReady - grayReady,
      crops: cropsReady - detectionReady, recognition: recognitionReady - cropsReady,
      layout: layoutReady - recognitionReady, reconstruction: orderReady - layoutReady,
    },
  } };
}

async function detectLines(gray, width, height, signal, inspect) {
  stage("dbnet:preprocess:start", { phase: "preprocess", model: "lines", modelLabel: manifest.documentModels.lines.label });
  let tensor;
  let output;
  try {
    const detector = manifest.documentModels.lines;
    if (!detectorSession) {
      detectorSession = await loadSession("lines", detector, "detector-download", signal);
    } else {
      stageEvent("model:reused:lines", { model: "lines", modelLabel: detector.label });
    }
    const cv = await vision();
    const prepared = dbnetImage(cv, gray, width, height);
    stage("dbnet:inference:start", { phase: "inference", model: "lines", modelLabel: detector.label, inputShape: prepared.shape });
    tensor = new ort.Tensor("float32", prepared.data, prepared.shape);
    output = await runModel("lines", detectorSession, { x: tensor });
    stage("dbnet:complete");
    const map = output[Object.keys(output)[0]];
    const mapH = map.dims.at(-2), mapW = map.dims.at(-1);
    const score = map.data;
    const rejected = inspect ? [] : undefined;
    const detections = dbnetPolygons(cv, score, mapW, mapH, prepared, rejected);
    stage("dbnet:postprocess:complete", { phase: "postprocess", detectionCount: detections.length });
    return { boxes: detections.map(({ box }) => box), detections, rejected, detector: "Waraqa DBNet" };
  } catch (error) {
    signal.throwIfAborted();
    post("warning", { message: `Waraqa line detector unavailable; using projection segmentation: ${error.message}` });
    return { boxes: projectionBands(gray, width, height), layout: [], tables: [], detector: "Projection fallback", layoutMethod: "heuristic" };
  } finally {
    tensor?.dispose();
    Object.values(output ?? {}).forEach((tensor) => tensor.dispose?.());
  }
}

function projectionBands(gray, width, height) {
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    let count = 0;
    for (let x = 0; x < width; x += 1) if (gray[y * width + x] < 190) count += 1;
    rows.push(count > Math.max(1, width * .002));
  }
  const bands = [];
  let start = -1;
  for (let y = 0; y <= height; y += 1) {
    if (y < height && rows[y] && start < 0) start = y;
    if ((y === height || !rows[y]) && start >= 0) {
      if (y - start > 3) bands.push([0, start, width, y]);
      start = -1;
    }
  }
  const merged = [];
  for (const box of bands) {
    const previous = merged.at(-1);
    if (previous && box[1] - previous[3] < 15) previous[3] = box[3];
    else merged.push(box);
  }
  return merged.length ? merged.map((box) => refineProjectionBox(gray, width, box)) : [[0, 0, width, height]];
}

function refineProjectionBox(gray, width, box) {
  const row = new Uint32Array(width);
  const [x0, y0, x1, y1] = box;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) if (gray[y * width + x] < 190) row[x] += 1;
  }
  let left = x0, right = x1 - 1;
  while (left < right && row[left] < 1) left += 1;
  while (right > left && row[right] < 1) right -= 1;
  return [left, y0, right + 1, y1];
}

async function detectLayout(source, width, height, signal) {
  stage("layout:preprocess:start", { phase: "preprocess", model: "layout", modelLabel: manifest.documentModels.layout.label });
  const model = manifest.documentModels.layout;
  if (!layoutSession) layoutSession = await loadSession("layout", model, "layout-download", signal);
  else stage("model:reused:layout", { phase: "initialization", model: "layout", modelLabel: model.label });
  let inputTensor;
  let outputs;
  let logits;
  let boxes;
  let tensor;
  try {
    const size = 640, resized = new OffscreenCanvas(size, size), ctx = resized.getContext("2d");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, size, size);
    const scale = Math.min(size / width, size / height);
    const fittedWidth = Math.max(1, Math.round(width * scale));
    const fittedHeight = Math.max(1, Math.round(height * scale));
    const padX = Math.floor((size - fittedWidth) / 2);
    const padY = Math.floor((size - fittedHeight) / 2);
    ctx.drawImage(source, 0, 0, width, height, padX, padY, fittedWidth, fittedHeight);
    const px = ctx.getImageData(0, 0, size, size).data;
    tensor = new Float32Array(3 * size * size);
    for (let p = 0; p < size * size; p += 1) for (let c = 0; c < 3; c += 1) tensor[c * size * size + p] = px[p * 4 + c] / 255;
    inputTensor = new ort.Tensor("float32", tensor, [1, 3, size, size]);
    stage("layout:inference:start", { phase: "inference", model: "layout", modelLabel: model.label, inputShape: inputTensor.dims });
    outputs = await runModel("layout", layoutSession, { image: inputTensor });
    stage("layout:postprocess:start", { phase: "postprocess", model: "layout" });
    const labels = ["caption","footnote","formula","list_item","page_footer","page_header","picture","section_header","table","text","title","document_index","code","checkbox_selected","checkbox_unselected","form","key_value_region","matn","sharh","marginalia"];
    logits = new Float32Array(outputs.logits.data);
    boxes = new Float32Array(outputs.boxes.data);
    inputTensor.dispose();
    inputTensor = undefined;
    tensor = undefined;
    Object.values(outputs ?? {}).forEach((value) => value.dispose?.());
    outputs = undefined;
    const regions = layoutRegions(logits, boxes, labels, fittedWidth, fittedHeight, padX, padY, scale);
    stage("layout:complete", { phase: "postprocess", regionCount: regions.length });
    logits = undefined;
    boxes = undefined;
    return regions;
  } finally {
    inputTensor?.dispose();
    tensor = undefined;
    Object.values(outputs ?? {}).forEach((value) => value.dispose?.());
    logits = undefined;
    boxes = undefined;
  }
}

function orderByLayout(recognition, boxes, regions) {
    const priority = { page_header: 0, title: 1, section_header: 1, text: 2, matn: 2, sharh: 3, marginalia: 4, footnote: 5, page_footer: 6 };
  const placed = recognition.map((line, index) => {
    const box = boxes[index];
    const candidates = regions.filter((region) => (box[0] + box[2]) / 2 >= region.box[0] && (box[0] + box[2]) / 2 <= region.box[2] && (box[1] + box[3]) / 2 >= region.box[1] && (box[1] + box[3]) / 2 <= region.box[3]);
    const region = candidates.sort((a, b) => (a.box[2] - a.box[0]) * (a.box[3] - a.box[1]) - (b.box[2] - b.box[0]) * (b.box[3] - b.box[1]))[0];
    return { ...line, box, role: region?.label ?? "text", layoutScore: region?.score ?? 0, regionPriority: priority[region?.label] ?? 2 };
  });
  placed.sort((a, b) => a.regionPriority - b.regionPriority || a.box[1] - b.box[1] || b.box[2] - a.box[2]);
  return placed.map((line, order) => ({ ...line, order }));
}

self.onmessage = async ({ data }) => {
  if (data.type === "ping") {
    if (!session && !sharedAbort && self.crossOriginIsolated && [1, 2, 4].includes(data.threads)) {
      ort.env.wasm.numThreads = data.threads;
    }
    post("ready");
    return;
  }
  if (data.type === "cancel") { cancelled = true; sharedAbort?.abort(); return; }
  if (data.type === "renderBook") {
    let pending;
    try {
      pending = renderUpstreamBook(new URL("upstream/", wasmBase), data.pages);
      const results = await pending;
      post("result", { results, requestType: data.type });
    } catch (error) {
      post("error", { message: error.message, requestType: data.type });
    } finally {
      pending?.destroy?.();
    }
    return;
  }
  if (data.type !== "recognize" && data.type !== "recognizePage") return;
  stage(`message:${data.type}:accepted`, { phase: "initialization", model: data.version, modelLabel: manifest.recognizers[data.version]?.label });
  cancelled = false;
  const controller = new AbortController();
  sharedAbort = controller;
  inferenceMs = {};
  try {
    post("status", { stage: "loading-model" });
    const started = performance.now();
    await ensureLoaded(data.version, controller.signal);
    const readerReady = performance.now();
    post("status", { stage: "recognizing" });
    const results = data.type === "recognizePage"
      ? await recognizeDocumentPage(data.page, controller.signal, data.inspect, data.pageNumber)
      : await recognize(data.lines, controller.signal);
    controller.signal.throwIfAborted();
    if (data.type === "recognizePage") {
      Object.assign(results.metrics, {
        workerMs: performance.now() - started,
        readerReadyMs: readerReady - started,
        lifecycle,
        runtime: { threads: ort.env.wasm.numThreads, isolated: self.crossOriginIsolated,
          sharedArrayBuffer: typeof SharedArrayBuffer !== "undefined", wasm: ort.env.wasm.wasmPaths.wasm },
      });
    }
    post("result", { results, version: modelVersion, requestType: data.type });
    stage(`message:${data.type}:complete`, { phase: "complete", pageNumber: data.pageNumber });
  } catch (error) {
    post("error", { message: error?.message ?? String(error), name: error?.name ?? "Error", requestType: data.type });
  } finally {
    if (sharedAbort === controller) {
      sharedAbort = undefined;
      inferenceMs = undefined;
    }
  }
};

self.addEventListener("close", () => {
  session?.release();
  detectorSession?.release();
  tableSession?.release();
  coupletSession?.release();
  layoutSession?.release();
});
