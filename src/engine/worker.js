import * as ort from "onnxruntime-web/wasm";
import manifest from "./models.json";
import { decodeCtc } from "./decode.js";
import { logicalFromVisual } from "./bidi.js";
import { ensureModel } from "./cache.js";
import { WARAQA_ALPHABET } from "./vocabulary.js";
import { decodeTableCells, prepareTableModel, tableTokensFromMetadata, populateTable } from "./tables.js";
import { layoutRegions } from "./layout.js";
import { lineCrop } from "./crop.js";
import { dbnetImage, dbnetPolygons, vision, recognitionInput } from "./vision.js";
import { reconstructPage } from "./reconstruction.js";
import { prepareCoupletInputs, decodeCoupletOutput, validateCoupletInputs } from "./couplets.js";
import { extractPageAssets } from "./assets.js";
import { assignBaseLayout, isVerse } from "./rules.js";

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.wasm.simd = true;
// The ORT loader requests these two assets separately. Use explicit properties
// (the ORT 1.31 API names are `mjs` and `wasm`, not the filenames).
ort.env.wasm.wasmBinary = undefined;
ort.env.wasm.wasmPaths = {
  mjs: new URL("../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs", import.meta.url).href,
  wasm: new URL("../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm", import.meta.url).href,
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
let setupCacheOnly = false;
let inferenceMs;
let requestEvents;
const lifecycle = { loads: {}, sessions: {}, releases: 0 };

async function loadSession(name, model, progressStage, signal, prepare = (buffer) => buffer, optimization = "all") {
  stage("model:loading", { phase: "initialization", model: name, modelLabel: model.label });
  const start = performance.now();
  const blob = await ensureModel(model, (progress) => post("progress", { stage: progressStage, model: name, ...progress }), signal, { cacheOnly: setupCacheOnly });
  const acquired = performance.now();
  const data = prepare(await blob.arrayBuffer());
  signal.throwIfAborted();
  const creating = performance.now();
  stage("model:initializing", { model: name, modelLabel: model.label, phase: "initialization" });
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

function post(type, data = {}) {
  self.postMessage({ type, ...data });
}
const boxArea = (box) => Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);
const containsCenter = (outer, inner) => {
  const x = (inner[0] + inner[2]) / 2, y = (inner[1] + inner[3]) / 2;
  return outer[0] <= x && x <= outer[2] && outer[1] <= y && y <= outer[3];
};

let activePageNumber;
function stageEvent(name, detail = {}) {
  const event = {
    stage: name, phase: detail.phase ?? "engine", at: performance.now(),
    pageNumber: detail.pageNumber ?? activePageNumber, ...detail,
  };
  requestEvents?.push(event);
  post("status", event);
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
      stage(`model:reused:${version}`, { phase: "initialization", at: performance.now(), model: version, modelLabel: manifest.recognizers[version].label });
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

async function recognizeTable(gray, pageWidth, pageHeight, region, signal) {
  const model = manifest.documentModels.tables;
  if (!tableSession) {
    tableSession = await loadSession("tables", model, "table-download", signal, prepareTableModel, "disabled");
  } else {
   stage("model:reused:tables", { phase: "initialization", at: performance.now(), model: "tables", modelLabel: model.label });
  }

  stage("tables:preprocess:start", { phase: "preprocess", model: "tables", modelLabel: model.label });
  const tableStarted = performance.now();
  const [x0, y0, x1, y1] = region.box.map(Math.trunc);
  const left = Math.max(0, x0 - 8), top = Math.max(0, y0 - 8);
  const width = Math.min(pageWidth, x1 + 8) - left;
  const height = Math.min(pageHeight, y1 + 8) - top;
  if (width <= 0 || height <= 0) return [];
  const size = 488, side = Math.max(width, height);
  const ratio = size / side;
  const w = Math.max(1, Math.floor(width * ratio));
  const h = Math.max(1, Math.floor(height * ratio));
  const pixels = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const start = (top + y) * pageWidth + left;
    pixels.set(gray.subarray(start, start + width), y * width);
  }
  const cv = await vision();
  const crop = cv.matFromArray(height, width, cv.CV_8UC1, pixels);
  const scaled = new cv.Mat();
  const data = new Float32Array(3 * size * size);
  const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
  try {
    cv.resize(crop, scaled, new cv.Size(w, h), 0, 0, cv.INTER_LINEAR);
    const values = scaled.data;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const value = values[y * w + x] / 255;
        for (let c = 0; c < 3; c += 1)
          data[c * size * size + y * size + x] = (value - mean[c]) / std[c];
      }
    }
  } finally {
    crop.delete();
    scaled.delete();
  }
  const tensor = new ort.Tensor("float32", data, [1, 3, size, size]);
  let outputs;
  try {
    stage("tables:preprocess:complete", { phase: "preprocess", model: "tables", modelLabel: model.label });
    const inputName = tableSession.inputNames[0];
    outputs = await runModel("tables", tableSession, { [inputName]: tensor });
    stage("tables:inference:complete", { phase: "inference", model: "tables", modelLabel: model.label });
    stage("tables:postprocess:start", { phase: "postprocess", model: "tables", modelLabel: model.label });
    const tokenList = tableTokensFromMetadata(tableSession.metadata?.customMetadataMap ?? {});
    const sequenceOutput = Object.values(outputs).find((value) => value.dims.at(-1) === tokenList.length);
    const locations = Object.values(outputs).find((value) => value.dims.at(-1) === 8);
    if (!sequenceOutput || !locations) throw new Error("SLANet+ outputs do not match the verified table token metadata.");
    if (sequenceOutput.dims[0] !== 1 || locations.dims[0] !== 1 ||
      sequenceOutput.dims[1] !== locations.dims[1] || sequenceOutput.dims[2] !== tokenList.length)
      throw new Error(`SLANet+ output shape contract mismatch: sequence=${sequenceOutput.dims}, geometry=${locations.dims}, tokens=${tokenList.length}.`);
    const cells = decodeTableCells(sequenceOutput.data, locations.data, side, left, top, {
      tokenList,
      timeSteps: sequenceOutput.dims[1],
      boxStride: 8,
    });
    stage("tables:postprocess:complete", { phase: "postprocess", at: performance.now(), cellCount: cells.length, elapsedMs: performance.now() - tableStarted });
    return cells;
  } finally {
    tensor.dispose();
    Object.values(outputs ?? {}).forEach((value) => value.dispose?.());
  }
}

async function recognizeCouplets(lines, regions, width, height, signal) {
  if (!lines.length) return [];
  if (!coupletSession) {
    coupletSession = await loadSession("couplets", manifest.documentModels.couplets, "couplet-download", signal);
  } else {
    stage("model:reused:couplets", { phase: "initialization", at: performance.now(), model: "couplets", modelLabel: manifest.documentModels.couplets.label });
  }
  const boxes = lines.map((line) => line.box);
  const hints = Object.fromEntries(boxes.map((box, index) => {
    const hit = regions.filter((region) => containsCenter(region.box, box) &&
      !(["picture", "table"].includes(region.label) && region.score < 0.5))
      .sort((a, b) => boxArea(a.box) - boxArea(b.box))[0];
    return [index, ({ text: "body", list_item: "body", formula: "body", section_header: "heading",
      title: "heading", page_header: "header", page_footer: "pagenum", footnote: "footnote",
      caption: "caption", table: "table", picture: "figure_text", code: "code",
      matn: "matn", sharh: "sharh", marginalia: "marginalia" })[hit?.label] ?? (hit ? "other" : "body")];
  }));
  const figures = regions.filter((region) => ["picture", "table", "formula", "ornament"].includes(region.label) &&
    region.score >= 0.5).map((region) => region.box);
  const base = assignBaseLayout(boxes, lines.map((line) => line.text ?? ""), width, height, hints, figures);
  const prepared = prepareCoupletInputs(lines, { width, height }, {
    width, height, regions,
    layout: { order: base.order, roles: base.roles, starts: base.starts, pairs: base.pairs },
  });
  validateCoupletInputs(prepared.feeds);
  const feeds = {
    lines: new ort.Tensor("float32", prepared.feeds.lines.data,
      prepared.feeds.lines.dims),
    pairwise: new ort.Tensor("float32", prepared.feeds.pairwise.data,
      prepared.feeds.pairwise.dims),
  };
  let outputs;
  try {
    stage("couplets:preprocess:complete", { phase: "preprocess", model: "couplets", lineCount: lines.length,
      inputShape: prepared.feeds.lines.dims, pairwiseShape: prepared.feeds.pairwise.dims });
    outputs = await runModel("couplets", coupletSession, feeds);
    stage("couplets:postprocess:start", { phase: "postprocess", model: "couplets",
      outputShapes: Object.fromEntries(Object.entries(outputs).map(([name, tensor]) => [name, tensor.dims])) });
    const output = outputs.pairs ?? outputs[Object.keys(outputs)[0]];
    const pairs = decodeCoupletOutput({ scores: output }, prepared.lineMap);
    const entries = new Set(base.entries.flat());
    const valid = pairs.filter(([a, b]) => !entries.has(a) && !entries.has(b) &&
      !["code", "table", "figure_text", "pagenum", "marginalia"].includes(base.roles[a]) &&
      !["code", "table", "figure_text", "pagenum", "marginalia"].includes(base.roles[b]) &&
      [a, b].every((i) => [...(lines[i]?.text ?? "").matchAll(/[ء-يپچژکگیۀٱ]/gu)].length >= 2));
    if (valid.length < 3 || !isVerse(valid, lines.map((line) => line.text ?? ""))) return [];
    return valid.map(([a, b]) => [a, b].sort((i, j) => lines[j].box[2] - lines[i].box[2]));
  } finally {
    Object.values(feeds).forEach((tensor) => tensor.dispose());
    Object.values(outputs ?? {}).forEach((tensor) => tensor.dispose?.());
  }
}

async function recognize(lines, signal, inspect = false) {
  stage("reader:preprocess:start", { phase: "preprocess", lineCount: lines.length });
  if (!lines.length) {
    stage("reader:postprocess:complete", { phase: "postprocess", at: performance.now(), lineCount: 0 });
    return [];
  }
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
  return results;
}

async function recognizeBatch(fitted, signal, inspect) {
  stage(`reader:preprocess:batch:${fitted.length}`, { phase: "preprocess", lineCount: fitted.length, batchPhase: "start" });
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
    stage(`reader:inference:start:${fitted.length}`, { phase: "inference", model: modelVersion, modelLabel: manifest.recognizers[modelVersion].label, lineCount: fitted.length, inputShape: imageTensor.dims });
    const output = await runModel("reader", session, feeds);
    stage(`reader:batch:complete:${fitted.length}`);
    stage(`reader:postprocess:start:${fitted.length}`, { phase: "postprocess", lineCount: fitted.length });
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
    stage("reader:postprocess:complete", { phase: "postprocess", at: performance.now(), lineCount: fitted.length });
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
  stage(`bitmap:${bitmap.width}x${bitmap.height}`, { phase: "preprocess" });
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
  stage(`lines:detected:${boxes.length}`, { phase: "postprocess", at: detectionReady, lineCount: boxes.length, detections: detected.detections });
  const lines = boxes.map((box) => {
    const crop = lineCrop(gray, width, height, box, boxes);
    return crop.width ? crop : { width: 1, height: 1, data: Uint8Array.of(255) };
  });
  const cropsReady = performance.now();
  stage("recognition:preprocess:complete", { phase: "preprocess", at: cropsReady, lineCount: lines.length });
  const recognition = await recognize(lines, signal, inspect);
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
  const readerDone = performance.now();
  stage("reader:postprocess:complete", { phase: "postprocess", at: readerDone, lineCount: recognition.length });
  const recognitionReady = performance.now();
  stage(`lines:recognized:${recognition.length}`, { phase: "postprocess", at: recognitionReady, lineCount: recognition.length });
  const layout = await detectLayout(canvas, width, height, signal);
  const layoutReady = performance.now();
  stage(`layout:regions:${layout.length}`, { phase: "postprocess", at: layoutReady, regionCount: layout.length, regions: layout });
  stage("reconstruction:start", { phase: "reconstruction", at: layoutReady, lineCount: recognition.length, regionCount: layout.length });
  const regions = Array.isArray(layout) ? layout : [];
  const linesWithBoxes = recognition.map((line, index) => ({ ...line, box: boxes[index] }));
  const reconstructionStarted = performance.now();
  const structurePairs = await recognizeCouplets(linesWithBoxes, regions, width, height, signal);
  const tableGeometry = [];
  for (const region of regions.filter((item) => item.label === "table" && item.score >= 0.5)) {
    signal.throwIfAborted();
    const cells = await recognizeTable(gray, width, height, region, signal);
    const inside = linesWithBoxes.filter((line) => {
      const [x0, y0, x1, y1] = region.box;
      const cx = (line.box[0] + line.box[2]) / 2, cy = (line.box[1] + line.box[3]) / 2;
      return x0 <= cx && cx <= x1 && y0 <= cy && cy <= y1;
    });
    const populated = populateTable(cells, inside);
    tableGeometry.push({ box: region.box, geometry: cells, cells: populated.cells, rows: populated.rows, spans: populated.spans });
  }
  const pageRecord = reconstructPage({
    name: `page-${pageNumber}`, width, height,
    detections: detected.detections ?? boxes.map((box) => ({ box })),
    lines: linesWithBoxes, regions, tables: tableGeometry, coupletPairs: structurePairs, gray,
    pairValidation: false, source: { kind: "image", page: pageNumber }, rotation: 0,
  });
  stage(`reconstruction:lines:${pageRecord.lines.length}`, { phase: "reconstruction", lineCount: pageRecord.lines.length });
  const ordered = pageRecord.order.map((index, order) => ({
    ...recognition[index], ...pageRecord.lines[index], order,
  }));
  const tables = pageRecord.assets.filter((asset) => asset.label === "table").map((asset) => ({
    box: asset.box, rows: asset.cells, spans: asset.spans,
    cells: tableGeometry.find((table) => table.box.every((coordinate, i) => Math.abs(coordinate - asset.box[i]) < 1))?.geometry ?? [],
  }));
  const imageAssets = await extractPageAssets({ pixels: canvas, width, height, assets: pageRecord.assets });
  const orderReady = performance.now();
  stage("reconstruction:complete", { phase: "reconstruction", at: orderReady });
  const finished = performance.now();
  const renderPage = { ...pageRecord, lines: pageRecord.lines ?? [], order: pageRecord.order ?? [], imageAssets };
  return { lines: ordered, tables, layout, rejected: detected.rejected,
    reconstruction: { page: renderPage, markdown: "", tableGeometry, assets: imageAssets, imageAssets },
    metrics: {
    detector: detected.detector, layout: "Waraqa RT-DETRv2", elapsedMs: finished - started, inferenceMs,
    stageMs: {
      rasterToGray: grayReady - started, detection: detectionReady - grayReady,
      crops: cropsReady - detectionReady, recognition: recognitionReady - cropsReady,
      layout: layoutReady - recognitionReady, reconstruction: orderReady - reconstructionStarted,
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
      stage("model:reused:lines", { phase: "initialization", at: performance.now(), model: "lines", modelLabel: detector.label });
    }
    const cv = await vision();
    const prepared = dbnetImage(cv, gray, width, height);
    stage("dbnet:inference:start", { phase: "inference", model: "lines", modelLabel: detector.label, inputShape: prepared.shape });
    tensor = new ort.Tensor("float32", prepared.data, prepared.shape);
    output = await runModel("lines", detectorSession, { x: tensor });
    stage("dbnet:inference:complete", { phase: "inference", model: "lines", modelLabel: detector.label });
    const postprocessStart = performance.now();
    const map = output[Object.keys(output)[0]];
    const mapH = map.dims.at(-2), mapW = map.dims.at(-1);
    const score = map.data;
    const rejected = inspect ? [] : undefined;
    const detections = dbnetPolygons(cv, score, mapW, mapH, prepared, rejected);
    stage("dbnet:postprocess:complete", { phase: "postprocess", at: performance.now(), elapsedMs: performance.now() - postprocessStart, detectionCount: detections.length });
    return { boxes: detections.map(({ box }) => box), detections, rejected, detector: "Waraqa DBNet" };
  } catch (error) {
    signal.throwIfAborted();
    stage("dbnet:failed", { phase: "error", reason: error.message });
    throw new Error(`Waraqa DBNet line detection failed: ${error.message}`, { cause: error });
  } finally {
    tensor?.dispose();
    Object.values(output ?? {}).forEach((tensor) => tensor.dispose?.());
  }
}

async function detectLayout(source, width, height, signal) {
  stage("layout:preprocess:start", { phase: "preprocess", model: "layout", modelLabel: manifest.documentModels.layout.label });
  const model = manifest.documentModels.layout;
  if (!layoutSession) layoutSession = await loadSession("layout", model, "layout-download", signal);
  else stage("model:reused:layout", { phase: "initialization", at: performance.now(), model: "layout", modelLabel: model.label });
  let inputTensor;
  let outputs;
  let logits;
  let boxes;
  let tensor;
  try {
    const size = 640, resized = new OffscreenCanvas(size, size), ctx = resized.getContext("2d");
    // Upstream RT-DETR resizes the entire page to a square without padding.
    ctx.drawImage(source, 0, 0, width, height, 0, 0, size, size);
    const px = ctx.getImageData(0, 0, size, size).data;
    tensor = new Float32Array(3 * size * size);
    for (let p = 0; p < size * size; p += 1) for (let c = 0; c < 3; c += 1) tensor[c * size * size + p] = px[p * 4 + c] / 255;
    inputTensor = new ort.Tensor("float32", tensor, [1, 3, size, size]);
    stage("layout:inference:start", { phase: "inference", model: "layout", modelLabel: model.label, inputShape: inputTensor.dims });
    outputs = await runModel("layout", layoutSession, { image: inputTensor });
    stage("layout:postprocess:start", { phase: "postprocess", model: "layout" });
    const postprocessStart = performance.now();
    const labels = ["caption","footnote","formula","list_item","page_footer","page_header","picture","section_header","table","text","title","document_index","code","checkbox_selected","checkbox_unselected","form","key_value_region","matn","sharh","marginalia"];
    logits = new Float32Array(outputs.logits.data);
    boxes = new Float32Array(outputs.boxes.data);
    inputTensor.dispose();
    inputTensor = undefined;
    tensor = undefined;
    Object.values(outputs ?? {}).forEach((value) => value.dispose?.());
    outputs = undefined;
    const regions = layoutRegions(logits, boxes, labels, width, height);
    stage("layout:regions:complete", { phase: "postprocess", at: performance.now(), elapsedMs: performance.now() - postprocessStart, regionCount: regions.length });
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
  if (data.type === "prepareEnvironment") {
    const controller = new AbortController();
    const { signal } = controller;
    sharedAbort = controller;
    setupCacheOnly = data.cacheOnly;
    activePageNumber = undefined;
    try {
      if (typeof OffscreenCanvas === "undefined" || typeof WebAssembly === "undefined" || !crypto.subtle) {
        throw new Error("This browser does not support the required canvas, WebAssembly or integrity checks.");
      }
      await ensureLoaded(data.version, signal);
      const models = manifest.documentModels;
      detectorSession ??= await loadSession("lines", models.lines, "detector-download", signal);
      layoutSession ??= await loadSession("layout", models.layout, "layout-download", signal);
      tableSession ??= await loadSession("tables", models.tables, "table-download", signal, prepareTableModel, "disabled");
      coupletSession ??= await loadSession("couplets", models.couplets, "couplet-download", signal);
      await vision();
      signal.throwIfAborted();
      post("result", { requestType: data.type, version: modelVersion });
    } catch (error) {
      const failure = signal.aborted ? signal.reason : error;
      post("error", { requestType: data.type, message: failure.message, name: failure.name });
    } finally {
      setupCacheOnly = false;
      sharedAbort = undefined;
    }
    return;
  }
  if (data.type === "renderBook") {
    try {
      const { renderBook } = await import("./book.js");
      const rendered = renderBook(data.pages);
      post("result", { results: rendered.markdown, html: rendered.html, requestType: data.type });
    } catch (error) {
      post("error", { message: error.message, requestType: data.type });
    }
    return;
  }
  if (data.type !== "recognize" && data.type !== "recognizePage") return;
  stage(`message:${data.type}:accepted`, { phase: "initialization", model: data.version, modelLabel: manifest.recognizers[data.version]?.label });
  cancelled = false;
  const controller = new AbortController();
  sharedAbort = controller;
  inferenceMs = {};
  requestEvents = [];
  try {
    stage("loading-model", { phase: "initialization", model: data.version, modelLabel: manifest.recognizers[data.version]?.label });
    const started = performance.now();
    await ensureLoaded(data.version, controller.signal);
    const readerReady = performance.now();
    stage("recognizing", { phase: "inference", model: data.version, modelLabel: manifest.recognizers[data.version]?.label });
    const results = data.type === "recognizePage"
      ? await recognizeDocumentPage(data.page, controller.signal, data.inspect, data.pageNumber)
      : await recognize(data.lines, controller.signal);
    controller.signal.throwIfAborted();
    stage(`message:${data.type}:complete`, { phase: "complete", pageNumber: data.pageNumber });
    if (data.type === "recognizePage") {
      Object.assign(results.metrics, {
        workerMs: performance.now() - started,
        readerReadyMs: readerReady - started,
        lifecycle,
        stageEvents: requestEvents,
        runtime: { threads: ort.env.wasm.numThreads, isolated: self.crossOriginIsolated,
          sharedArrayBuffer: typeof SharedArrayBuffer !== "undefined", wasm: ort.env.wasm.wasmPaths.wasm },
      });
    }
    post("result", { results, version: modelVersion, requestType: data.type });
  } catch (error) {
    stage("request:failed", { phase: "error", error: error?.message ?? String(error), pageNumber: data.pageNumber });
    post("error", { message: error?.message ?? String(error), name: error?.name ?? "Error", requestType: data.type });
  } finally {
    if (sharedAbort === controller) {
      sharedAbort = undefined;
      inferenceMs = undefined;
      requestEvents = undefined;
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
