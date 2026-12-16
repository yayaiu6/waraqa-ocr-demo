const ASSET_LABELS = new Set(["picture", "table", "formula", "ornament"]);
const MIN_SCORE = 0.5;

const area = (box) => Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);
const containsCenter = (outer, inner) => {
  const x = (inner[0] + inner[2]) / 2, y = (inner[1] + inner[3]) / 2;
  return outer[0] <= x && x <= outer[2] && outer[1] <= y && y <= outer[3];
};
const iou = (a, b) => {
  const intersection = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
    Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const union = area(a) + area(b) - intersection;
  return union ? intersection / union : 0;
};

export function assetCropBox(box, width, height) {
  const [x0, y0, x1, y1] = box.map(Math.trunc);
  return [Math.max(0, x0 - 4), Math.max(0, y0 - 4), Math.min(width, x1 + 4), Math.min(height, y1 + 4)];
}

export function tableCells(boxes, texts) {
  if (!boxes.length) return [];
  const hm = median(boxes.map((box) => box[3] - box[1]));
  const edges = columnEdges(boxes, hm), count = edges.length - 1, grouped = [];
  for (const i of boxes.map((_, i) => i).sort((a, b) =>
    (boxes[a][1] + boxes[a][3]) / 2 - (boxes[b][1] + boxes[b][3]) / 2)) {
    const cy = (boxes[i][1] + boxes[i][3]) / 2, col = column(boxes[i], edges);
    const row = grouped.at(-1);
    if (row && cy - row.cy < 0.7 * hm && row.ids.every((j) => column(boxes[j], edges) !== col)) row.ids.push(i);
    else grouped.push({ cy, ids: [i] });
  }
  return grouped.map(({ ids }) => {
    const cells = Array(count).fill("");
    for (const i of ids.sort((a, b) => boxes[a][1] - boxes[b][1]))
      cells[column(boxes[i], edges)] = `${cells[column(boxes[i], edges)]} ${texts[i] ?? ""}`.trim();
    return cells.reverse();
  });
}

function columnEdges(boxes, hm) {
  const x0 = Math.min(...boxes.map((b) => b[0])), x1 = Math.max(...boxes.map((b) => b[2]));
  const cover = new Uint32Array(Math.max(1, Math.floor(x1 - x0)) + 2);
  for (const b of boxes) for (let x = Math.max(0, Math.trunc(b[0] - x0)); x <= Math.min(cover.length - 1, Math.trunc(b[2] - x0)); x++) cover[x]++;
  const cuts = []; let run = 0;
  for (let x = 0; x < cover.length; x++) {
    if (!cover[x]) { run++; continue; }
    if (run > 0.6 * hm) cuts.push(x0 + x - run / 2);
    run = 0;
  }
  return [x0 - 1, ...cuts, x1 + 1];
}

function column(box, edges) {
  const cx = (box[0] + box[2]) / 2;
  const index = edges.findIndex((edge, i) => i < edges.length - 1 && edge <= cx && cx <= edges[i + 1]);
  return Math.max(0, Math.min(edges.length - 2, index < 0 ? 0 : index));
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
}

export function gridTable(cells, boxes, texts) {
  if (cells.length < 2) return null;
  const assigned = cells.map(() => []);
  boxes.forEach((box, i) => {
    let best = 0, bestOverlap = -1, bestDistance = Infinity;
    cells.forEach((cell, k) => {
      const c = cell.box;
      const overlap = Math.max(0, Math.min(box[2], c[2]) - Math.max(box[0], c[0])) *
        Math.max(0, Math.min(box[3], c[3]) - Math.max(box[1], c[1]));
      const distance = Math.abs(box[0] + box[2] - c[0] - c[2]) + Math.abs(box[1] + box[3] - c[1] - c[3]);
      if (overlap > bestOverlap || (overlap === bestOverlap && distance < bestDistance)) {
        best = k; bestOverlap = overlap; bestDistance = distance;
      }
    });
    assigned[best].push(i);
  });
  const rowNums = [...new Set(cells.map((cell) => cell.row))].sort((a, b) => a - b);
  const rows = [], spans = [];
  for (const row of rowNums) {
    const indices = cells.map((cell, i) => [cell, i]).filter(([cell]) => cell.row === row)
      .sort(([a], [b]) => b.column - a.column);
    rows.push(indices.map(([, index]) => joinCell(assigned[index], boxes, texts)));
    spans.push(indices.map(([cell]) => [cell.rowspan, cell.colspan]));
  }
  if (!rows.some((line) => line.some((cell) => cell.trim()))) return null;
  return { rows, spans: spans.every((row) => row.every(([r, c]) => r === 1 && c === 1)) ? [] : spans };
}

function joinCell(ids, boxes, texts) {
  if (!ids.length) return "";
  const h = median(ids.map((i) => boxes[i][3] - boxes[i][1])) || 1;
  return ids.sort((a, b) => Math.round(boxes[a][1] / (0.7 * h)) - Math.round(boxes[b][1] / (0.7 * h)) ||
    boxes[b][2] - boxes[a][2]).map((i) => texts[i] ?? "").filter(Boolean).join(" ").trim();
}

export function buildAssets({ name, width, height, regions, boxes, texts, tables = [], texty = new Set() }) {
  const kept = [];
  for (const region of [...regions].filter((r) => ASSET_LABELS.has(r.label) && r.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score)) {
    if (!kept.some((other) => iou(other.box, region.box) > 0.6)) kept.push(region);
  }
  const assets = [];
  for (const region of kept.sort((a, b) => a.box[1] - b.box[1])) {
    const box = region.box.map(Math.trunc);
    const file = `${name}_${String(assets.length).padStart(2, "0")}_${region.label}.png`;
    const asset = { label: region.label, box, file, score: Number(region.score.toFixed(3)), cells: [], spans: [], caption_lines: [], text: texty.has(region) };
    if (region.label === "table") {
      const inside = boxes.map((line, i) => containsCenter(box, line) ? i : -1).filter((i) => i >= 0);
      const tableIndex = tables.findIndex((table) => table.box?.every((coordinate, i) => Math.abs(coordinate - region.box[i]) < 1));
      const table = tables[tableIndex];
      const grid = table?.cells?.length
        ? (table.geometry?.length ? gridTable(table.geometry, inside.map((i) => boxes[i]), inside.map((i) => texts[i])) : {
          rows: table.rows ?? table.cells,
          spans: table.spans ?? [],
        })
        : null;
      if (grid) { asset.cells = grid.rows; asset.spans = grid.spans; }
      else asset.cells = tableCells(inside.map((i) => boxes[i]), inside.map((i) => texts[i]));
    }
    assets.push(asset);
  }
  return assets;
}

export async function extractPageAssets({ pixels, width, height, assets }) {
  const blobs = {};
  for (const asset of assets) {
    const [x0, y0, x1, y1] = assetCropBox(asset.box, width, height);
    if (x1 <= x0 || y1 <= y0) continue;
    const canvas = new OffscreenCanvas(x1 - x0, y1 - y0);
    const ctx = canvas.getContext("2d");
  if (typeof ImageBitmap !== "undefined" && pixels instanceof ImageBitmap ||
      typeof OffscreenCanvas !== "undefined" && pixels instanceof OffscreenCanvas ||
      typeof HTMLCanvasElement !== "undefined" && pixels instanceof HTMLCanvasElement) {
      ctx.drawImage(pixels, x0, y0, x1 - x0, y1 - y0, 0, 0, x1 - x0, y1 - y0);
    } else {
      const image = ctx.createImageData(x1 - x0, y1 - y0);
      for (let p = 0; p < image.width * image.height; p++) {
        const value = pixels[(y0 + Math.floor(p / image.width)) * width + x0 + p % image.width];
        image.data.set([value, value, value, 255], p * 4);
      }
      ctx.putImageData(image, 0, 0);
    }
    blobs[asset.file] = await canvas.convertToBlob({ type: "image/png" });
  }
  return blobs;
}

