import { lineHeight, median } from "./rules.js";

export const COUPLET_ROLES = ["body", "heading", "header", "pagenum", "footnote", "poetry", "caption", "table", "figure_text", "other"];
export const COUPLET_REGIONS = [
  "text", "section_header", "page_header", "page_footer", "footnote", "caption", "picture",
  "table", "formula", "list_item", "ornament",
];
const ROLE_ALIAS = { matn: "body", sharh: "body", marginalia: "footnote", code: "other" };
const REGION_ALIAS = {
  title: "section_header",
  code: "text",
  matn: "text",
  sharh: "text",
  marginalia: "footnote",
  key_value_region: "text",
  form: "text",
  document_index: "text",
  checkbox_selected: "ornament",
  checkbox_unselected: "ornament",
};
export const COUPLET_FEATURE_COUNT = 59;
export const COUPLET_PAIRWISE_COUNT = 10;
const BASE_FEATURE_COUNT = 33 + COUPLET_REGIONS.length + 2;

export function validateCoupletInputs(feeds) {
  for (const [name, expectedWidth] of [
    ["lines", COUPLET_FEATURE_COUNT],
    ["pairwise", COUPLET_PAIRWISE_COUNT],
  ]) {
    const { data, dims } = feeds[name];
    if (!Array.isArray(dims) || dims.at(-1) !== expectedWidth) {
      throw new RangeError(`Couplet ${name} tensor width must be ${expectedWidth}, received ${dims?.at?.(-1)}`);
    }
    const expectedSize = dims.reduce((size, dimension) => size * dimension, 1);
    if (data.length !== expectedSize) {
      throw new RangeError(
        `Couplet ${name} tensor requires ${expectedSize} values from dimensions [${dims}], received ${data.length}`,
      );
    }
  }
  return feeds;
}

const clip = (value, low, high) => Math.max(low, Math.min(high, value));
const area = (box) => Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);
const containsCenter = (outer, inner) => {
  const cx = (inner[0] + inner[2]) / 2, cy = (inner[1] + inner[3]) / 2;
  return outer[0] <= cx && cx <= outer[2] && outer[1] <= cy && cy <= outer[3];
};
const FIGURE_TAG = /^(?:شكل|جدول|رسم|صورة|خريطة|لوحة|مخطط|شکل|نمودار|تصویر|عکس|نقشه)/u;

function featureRegion(box, regions) {
  const hits = regions.filter((region) => containsCenter(region.box, box));
  return hits.sort((a, b) => area(a.box) - area(b.box))[0];
}

export function prepareCoupletInputs(pageLines, imageData, modelMetadata = {}) {
  const boxes = pageLines.map((line) => line.box), texts = pageLines.map((line) => line.text ?? "");
  const width = imageData?.width ?? modelMetadata.width;
  const height = imageData?.height ?? modelMetadata.height;
  if (!width || !height) throw new Error("Couplet inputs require page width and height.");
  const regions = modelMetadata.regions ?? [];
  const layout = modelMetadata.layout ?? { order: boxes.map((_, i) => i), roles: {}, starts: new Set(), pairs: [] };
  const n = boxes.length;
  const f = new Float32Array(n * COUPLET_FEATURE_COUNT);
  const g = new Float32Array(n * n * COUPLET_PAIRWISE_COUNT);
  const getBox = (i) => boxes[i];
  const hm = Math.max(4, modelMetadata.lineHeight ?? lineHeight(boxes));
  const x0 = percentile(boxes.map((box) => box[0]), 0.1), x1 = percentile(boxes.map((box) => box[2]), 0.9);
  const y0 = Math.min(...boxes.map((box) => box[1])), y1 = Math.max(...boxes.map((box) => box[3]));
  const textHeight = Math.max(1, y1 - y0), medianWidth = median(boxes.map((box) => box[2] - box[0]));
  const centersY = boxes.map((box) => (box[1] + box[3]) / 2);
  const roleValues = typeof layout.roles?.entries === "function"
    ? Object.fromEntries(layout.roles.entries())
    : Object.fromEntries(Object.entries(layout.roles ?? {}).map(([key, value]) => [Number(key), value]));
  const starts = layout.starts instanceof Set ? layout.starts : new Set(layout.starts ?? []);
  const partner = new Map((layout.pairs ?? []).flatMap(([a, b]) => [[a, b], [b, a]]));
  const position = new Map((layout.order ?? []).map((id, index) => [id, index]));
  const pairedIds = new Set(partner.keys());
  const lineMap = boxes.map((_, i) => i);
  for (let i = 0; i < n; i++) {
    const b = getBox(i), [bx0, by0, bx1, by1] = b;
    const cx = (bx0 + bx1) / 2, cy = centersY[i], w = bx1 - bx0, h = by1 - by0;
    const offset = i * COUPLET_FEATURE_COUNT;
    const set = (index, value) => { f[offset + index] = value; };
    f[offset] = bx0 / width; f[offset + 1] = bx1 / width; f[offset + 2] = by0 / height; f[offset + 3] = by1 / height;
    f[offset + 4] = w / width; f[offset + 5] = clip(h / hm / 3, 0, 3);
    f[offset + 6] = cx / width; f[offset + 7] = cy / height;
    f[offset + 8] = clip((x1 - bx1) / hm / 10, -1, 3); f[offset + 9] = clip((bx0 - x0) / hm / 10, -1, 3);
    f[offset + 10] = (by0 - y0) / textHeight; f[offset + 11] = (y1 - by1) / textHeight;
    f[offset + 12] = clip(w / Math.max(1, medianWidth), 0, 3);
    const overlaps = boxes.map((other, j) => j !== i &&
      Math.min(bx1, other[2]) - Math.max(bx0, other[0]) > 0.3 * Math.min(w, other[2] - other[0]));
    const up = boxes.map((other, j) => j).filter((j) => overlaps[j] && boxes[j][3] <= cy);
    const down = boxes.map((other, j) => j).filter((j) => overlaps[j] && boxes[j][1] >= cy);
    set(13, up.length ? clip((by0 - Math.max(...up.map((j) => boxes[j][3])))/hm/5,0,3) : 3);
    set(14, down.length ? clip((Math.min(...down.map((j) => boxes[j][1])) - by1)/hm/5,0,3) : 3);
    const row = centersY.map((value) => Math.abs(value - cy) < 0.5 * hm);
    f[offset + 15] = row.filter(Boolean).length / 4;
    f[offset + 16] = row.reduce((sum, inRow, j) => sum + Number(inRow && boxes[j][2] > bx1), 0) / 4;
    f[offset + 17] = clip(median(boxes.filter((_, j) => row[j]).map((box) => box[3] - box[1])) / Math.max(1, h), 0, 3);
    if (up.length) {
      const j = up.reduce((best, id) => boxes[id][3] > boxes[best][3] ? id : best);
      set(18, clip((boxes[j][2] - bx1)/hm/5,-3,3));
      set(19, clip((bx0 - boxes[j][0])/hm/5,-3,3));
      set(20, clip((boxes[j][3]-boxes[j][1])/Math.max(1,h),0,3));
    }
    if (down.length) {
      const j = down.reduce((best, id) => boxes[id][1] < boxes[best][1] ? id : best);
      set(21, clip((boxes[j][2] - bx1)/hm/5,-3,3));
      set(22, clip((boxes[j][3]-boxes[j][1])/Math.max(1,h),0,3));
    }
    const text = texts[i].trim();
    f[offset + 23] = Number(Boolean(text)); f[offset + 24] = Math.min(text.length, 200) / 100;
    f[offset + 25] = Number(Boolean(text) && /^[\s\-–—()[\]۰-۹٠-٩0-9.:/]+$/u.test(text)); f[offset + 26] = Number(Boolean(text) && /^[-–—•▪*]/u.test(text));
    f[offset + 27] = Number(/^[۰-۹٠-٩0-9]+\s*[.\-)]/u.test(text));
    f[offset + 28] = Number(FIGURE_TAG.test(text)); f[offset + 29] = Number(text.endsWith(":"));
    f[offset + 30] = [...text].filter((char) => /[A-Za-z]/.test(char)).length / Math.max(1, text.length);
    f[offset + 31] = width / height; f[offset + 32] = n / 100;
    const region = featureRegion(b, regions);
    if (region) {
      const regionName = REGION_ALIAS[region.label] ?? region.label;
      const regionIdx = COUPLET_REGIONS.indexOf(regionName);
      if (regionIdx >= 0) f[offset + 33 + regionIdx] = 1;
      f[offset + 34 + COUPLET_REGIONS.length] = region.score;
    } else f[offset + 33 + COUPLET_REGIONS.length] = 1;
    const rawRole = roleValues[i] ?? pageLines[i].role ?? "body";
    const roleName = ROLE_ALIAS[rawRole] ?? rawRole;
    const roleIdx = COUPLET_ROLES.indexOf(roleName);
    f[offset + BASE_FEATURE_COUNT + Math.max(0, roleIdx)] = 1;
    f[offset + BASE_FEATURE_COUNT + COUPLET_ROLES.length] = Number(starts.has(i));
    f[offset + BASE_FEATURE_COUNT + COUPLET_ROLES.length + 1] = Number(pairedIds.has(i));
    f[offset + BASE_FEATURE_COUNT + COUPLET_ROLES.length + 2] = (position.get(i) ?? n) / Math.max(1, n);
  }
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const a = boxes[i], b = boxes[j], off = (i * n + j) * COUPLET_PAIRWISE_COUNT;
    g[off] = ((b[0] + b[2]) / 2 - (a[0] + a[2]) / 2) / width;
    g[off + 1] = (centersY[j] - centersY[i]) / height;
    g[off + 2] = clip((b[1] - a[3]) / hm / 5, -3, 3);
    g[off + 3] = clip((b[2] - a[0]) / hm / 10, -3, 3);
    const minW = Math.max(1, Math.min(a[2] - a[0], b[2] - b[0]));
    const minH = Math.max(1, Math.min(a[3] - a[1], b[3] - b[1]));
    g[off + 4] = clip((Math.min(a[2], b[2]) - Math.max(a[0], b[0])) / minW, -2, 1);
    g[off + 5] = clip((Math.min(a[3], b[3]) - Math.max(a[1], b[1])) / minH, -2, 1);
    g[off + 6] = clip((b[2] - a[2]) / hm / 10, -3, 3);
    g[off + 7] = clip((b[0] - a[0]) / hm / 10, -3, 3);
    if ((layout.order ?? []).some((p, k) => p === i && layout.order[k + 1] === j)) g[off + 8] = 1;
    if (partner.get(i) === j) g[off + 9] = 1;
  }
  return {
    feeds: {
      lines: { data: f, dims: [1, n, COUPLET_FEATURE_COUNT], type: "float32" },
      pairwise: { data: g, dims: [1, n, n, COUPLET_PAIRWISE_COUNT], type: "float32" },
    },
    lineMap,
  };
}

function otherY2(box) { return (box[1] + box[3]) / 2; }
function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b), rank = (sorted.length - 1) * p;
  const lower = Math.floor(rank);
  return sorted[lower] + (sorted[Math.ceil(rank)] - sorted[lower]) * (rank - lower);
}

export function decodeCoupletOutput(outputs, lineMap, thresholds = {}) {
  const tensor = outputs?.scores ?? outputs?.output ?? Object.values(outputs ?? {})[0];
  const data = tensor?.data ?? tensor;
  const n = lineMap.length;
  if (!n || !data || data.length < n * n) return [];
  const dims = tensor?.dims ?? [];
  const rowWidth = dims.at(-1) ?? (data.length % n === 0 ? data.length / n : n);
  const partners = new Array(n);
  for (let i = 0; i < n; i++) {
    let best = -Infinity, index = rowWidth > n ? n : i;
    for (let j = 0; j < rowWidth; j++) {
      const value = data[i * rowWidth + j] ?? -Infinity;
      if (value > best) { best = value; index = j; }
    }
    partners[i] = index;
  }
  const pairs = [];
  for (let i = 0; i < n; i++) {
    const j = partners[i];
    if (j < n && partners[j] === i && i < j) pairs.push([lineMap[i], lineMap[j]]);
  }
  return pairs;
}

