import { applyFootnoteRule, assignBaseLayout, isVerse, lineHeight, orderPage, rows, splitSpread } from "./rules.js";
import { buildAssets } from "./assets.js";

export const PAGE_SCHEMA_VERSION = 1;
const ASSET_MIN_SCORE = 0.5;
const REGION_ROLE = {
  text: "body", list_item: "body", formula: "body", code: "code",
  section_header: "heading", title: "heading", page_header: "header", page_footer: "pagenum",
  footnote: "footnote", caption: "caption", table: "table", picture: "figure_text",
  matn: "matn", sharh: "sharh", marginalia: "marginalia",
};
const NEVER_VERSE = new Set(["code", "table", "figure_text", "pagenum", "marginalia"]);
const ARABIC_LETTER = /[ء-يپچژکگیۀٱ]/gu;
const PAGE_OF = /^[\s\-–—]*(?:(?:صفحة|صفحه|ص\.?|page)\s*[0-9۰-۹٠-٩]+(?:\s*(?:من|از|of|\/)\s*[0-9۰-۹٠-٩]+)?|[0-9۰-۹٠-٩]+\s*(?:من|از|of)\s*[0-9۰-۹٠-٩]+)[\s\-–—]*$/iu;
const BARE_NUMBER = /^[\s.…·ـ_\-]*[0-9۰-۹٠-٩]+[\s.…·ـ_\-]*$/u;
const area = ([x0, y0, x1, y1]) => Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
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
const safeStem = (name) => String(name).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "") || "page";

function hintFor(box, regions) {
  const hits = regions.filter((region) => containsCenter(region.box, box) &&
    !(["picture", "table"].includes(region.label) && region.score < ASSET_MIN_SCORE));
  if (!hits.length) return "body";
  const region = hits.sort((a, b) => area(a.box) - area(b.box))[0];
  return REGION_ROLE[region.label] ?? "other";
}

function percentile(values, p) {
  if (!values.length) return 255;
  const sorted = [...values].sort((a, b) => a - b), rank = (sorted.length - 1) * p;
  const low = Math.floor(rank), high = Math.ceil(rank);
  return sorted[low] + (sorted[high] - sorted[low]) * (rank - low);
}

export function dropWatermarks(roles, boxes, gray, width, height) {
  if (!gray || !boxes.length) return roles;
  const inks = boxes.map((box) => {
    const values = [];
    for (let y = Math.max(0, Math.floor(box[1])); y < Math.min(height, Math.ceil(box[3])); y++)
      for (let x = Math.max(0, Math.floor(box[0])); x < Math.min(width, Math.ceil(box[2])); x++)
        values.push(gray[y * width + x]);
    return percentile(values, 0.03);
  });
  if (Math.min(...inks) >= 150) return roles;
  return roles.map((role, i) => inks[i] > 205 && inks[i] < 235 ? "other" : role);
}

function linkCaptions(assets, lines, height) {
  let captions = lines.map((line, i) => i).filter((i) => lines[i].role === "caption" && !BARE_NUMBER.test(lines[i].text ?? ""));
  for (const label of [...new Set(assets.map((asset) => asset.label).filter((item) => item !== "ornament"))]) {
    const targets = assets.map((asset, i) => [asset, i]).filter(([asset]) => asset.label === label);
    const links = captionLinks(captions, targets, lines, height, "near");
    if (targets.length >= 2) {
      const below = captionLinks(captions, targets, lines, height, "below");
      const above = captionLinks(captions, targets, lines, height, "above");
      const alternative = Object.keys(below).length !== Object.keys(above).length
        ? (Object.keys(below).length > Object.keys(above).length ? below : above) : null;
      if (alternative) Object.assign(links, alternative);
    }
    for (const [caption, assetIndex] of Object.entries(links)) {
      assets[assetIndex].caption_lines.push(Number(caption));
      captions = captions.filter((index) => index !== Number(caption));
    }
  }
  for (const asset of assets) asset.caption_lines.sort((a, b) => lines[a].box[1] - lines[b].box[1]);
}

function captionLinks(captions, targets, lines, height, side) {
  const slack = 0.01 * height, candidates = [];
  for (const caption of captions) for (const [asset, assetIndex] of targets) {
    const box = lines[caption].box, a = asset.box;
    const overlap = Math.max(0, Math.min(box[2], a[2]) - Math.max(box[0], a[0]));
    const ratio = overlap / Math.max(1, Math.min(box[2] - box[0], a[2] - a[0]));
    const gap = side === "below" ? box[1] - a[3] : side === "above" ? a[1] - box[3] :
      box[1] >= a[3] ? box[1] - a[3] : a[1] >= box[3] ? a[1] - box[3] : 0;
    if (ratio >= 0.2 && gap >= -slack && gap <= Math.max(0.12 * height, 2 * (box[3] - box[1])))
      candidates.push({ caption, assetIndex, gap, overlap });
  }
  candidates.sort((a, b) => a.gap - b.gap || b.overlap - a.overlap || a.assetIndex - b.assetIndex);
  const result = {}, used = new Set();
  for (const item of candidates) if (!(item.caption in result) && !used.has(item.assetIndex)) {
    result[item.caption] = item.assetIndex; used.add(item.assetIndex);
  }
  return result;
}

export function reconstructPage({
  name, width, height, detections = [], lines = [], regions = [], tables = [], pairs = [],
  source = null, gray, sourceName = null, imagePath = null, rotation = 0, reader = "waraqa", pairValidation = true,
  coupletPairs,
}) {
  const boxes = detections.map((detection) => detection.box ?? detection);
  const texts = lines.map((line) => line.text ?? "");
  const visuals = lines.map((line) => line.visual ?? line.text ?? "");
  if (boxes.length !== lines.length) throw new Error("Each detected line must have exactly one recognition result.");
  const hints = Object.fromEntries(boxes.map((box, i) => [i, hintFor(box, regions)]));
  const figures = regions.filter((r) => ["picture", "table", "formula", "ornament"].includes(r.label) &&
    r.score >= ASSET_MIN_SCORE).map((r) => r.box);
  const texty = new Set(regions.filter((r) => r.label === "picture" && r.score >= ASSET_MIN_SCORE)
    .filter((r) => {
      const inside = boxes.map((box, i) => containsCenter(r.box, box) ? i : -1).filter((i) => i >= 0);
      const wordy = inside.filter((i) => (texts[i] ?? "").normalize("NFD")
        .replace(/\p{M}/gu, "").trim().split(/\s+/u).filter((word) => [...word].length > 1).length >= 2).length;
      return wordy >= 8 && wordy >= 0.6 * inside.length;
    }));
  const tabular = new Set();
  const tableRegions = regions.filter((r) => r.label === "table" && r.score >= ASSET_MIN_SCORE);
  for (const region of regions.filter((r) => r.label === "picture" &&
    tableRegions.some((table) => iou(r.box, table.box) > 0.6))) {
    const inside = boxes.map((box, i) => containsCenter(region.box, box) ? i : -1).filter((i) => i >= 0);
    if (inside.filter((i) => [...(texts[i] ?? "").normalize("NFD").replace(/\p{M}/gu, "").matchAll(/[\p{L}]{2,}/gu)].length >= 2).length >= 8)
      texty.add(region);
  }
  const hm = lineHeight(boxes);
  for (const region of tableRegions) {
    const rw = Math.max(1, region.box[2] - region.box[0]);
    const inside = boxes.map((box, i) => containsCenter(region.box, box) ? i : -1).filter((i) => i >= 0);
    if (inside.length < 4) continue;
    const wide = inside.filter((i) => boxes[i][2] - boxes[i][0] >= 0.65 * rw).length;
    const countRows = rows(inside, boxes, hm).length;
    if (wide >= 0.75 * inside.length && inside.length / Math.max(1, countRows) <= 1.15) tabular.add(region);
  }
  const pictureRegions = regions.filter((r) => ["picture", "ornament"].includes(r.label));
  if (boxes.length && pictureRegions.length && height <= 24 * hm && gray) {
    let threshold = 128;
    const histogram = new Uint32Array(256);
    for (const pixel of gray) histogram[pixel]++;
    const total = gray.length;
    let sum = 0;
    for (let i = 0; i < 256; i++) sum += i * histogram[i];
    let sumBackground = 0, weightBackground = 0, maxVariance = 0;
    for (let i = 0; i < 256; i++) {
      weightBackground += histogram[i];
      if (!weightBackground) continue;
      const weightForeground = total - weightBackground;
      if (!weightForeground) break;
      sumBackground += i * histogram[i];
      const meanBackground = sumBackground / weightBackground;
      const meanForeground = (sum - sumBackground) / weightForeground;
      const variance = weightBackground * weightForeground * (meanBackground - meanForeground) ** 2;
      if (variance > maxVariance) { maxVariance = variance; threshold = i; }
    }
    const ink = gray.map((pixel) => pixel <= threshold);
    const inLines = new Uint8Array(gray.length);
    for (const box of boxes) for (let y = Math.max(0, Math.floor(box[1])); y < Math.min(height, Math.ceil(box[3])); y++)
      for (let x = Math.max(0, Math.floor(box[0])); x < Math.min(width, Math.ceil(box[2])); x++) inLines[y * width + x] = 1;
    const shares = new Map(), covers = new Map(), wordiness = new Map();
    for (const region of pictureRegions) {
      const x0 = Math.max(0, Math.floor(region.box[0])), y0 = Math.max(0, Math.floor(region.box[1]));
      const x1 = Math.min(width, Math.ceil(region.box[2])), y1 = Math.min(height, Math.ceil(region.box[3]));
      let totalInk = 0, coveredInk = 0, linePixels = 0, areaPixels = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const at = y * width + x;
        totalInk += Number(ink[at]); coveredInk += Number(ink[at] && inLines[at]);
        linePixels += inLines[at]; areaPixels++;
      }
      shares.set(region, totalInk ? coveredInk / totalInk : 0);
      covers.set(region, areaPixels ? linePixels / areaPixels : 0);
      const inside = boxes.map((box, i) => containsCenter(region.box, box) ? i : -1).filter((i) => i >= 0);
      const wordyCount = inside.filter((i) => /\p{L}/u.test((texts[i] ?? "").normalize("NFD").replace(/\p{M}/gu, ""))).length;
      wordiness.set(region, inside.length > 0 && wordyCount >= 0.6 * inside.length);
    }
    const textPictures = pictureRegions.filter((r) => ((shares.get(r) ?? 0) >= 0.35 || (covers.get(r) ?? 0) >= 0.55) && wordiness.get(r));
    const ignored = new Set(pictureRegions.filter((r) => r.score < ASSET_MIN_SCORE));
    for (const candidate of pictureRegions) {
      if (textPictures.includes(candidate) || ((shares.get(candidate) ?? 0) >= 0.35 &&
        textPictures.some((other) => candidate.box[0] >= other.box[0] - 2 && candidate.box[1] >= other.box[1] - 2 &&
          candidate.box[2] <= other.box[2] + 2 && candidate.box[3] <= other.box[3] + 2))) ignored.add(candidate);
    }
    for (const region of ignored) texty.add(region);
  }
  const ignoredByText = new Set();
  for (const table of tableRegions) for (const picture of regions.filter((r) => r.label === "picture" && iou(r.box, table.box) > 0.6)) {
    const inside = boxes.map((box, i) => containsCenter(picture.box, box) ? i : -1).filter((i) => i >= 0);
    const wordy = inside.filter((i) => (texts[i] ?? "").normalize("NFD").replace(/\p{M}/gu, "")
      .split(/\s+/u).filter((word) => [...word].length > 1).length >= 2).length;
    if (wordy >= 8) ignoredByText.add(picture);
  }
  const keptRegions = regions.filter((r) => !(texty.has(r) && r.label === "picture" &&
    area(r.box) >= 0.85 * width * height) && !tabular.has(r) && !ignoredByText.has(r));
  const base = assignBaseLayout(boxes, texts, width, height, hints, figures);
  let roles = boxes.map((_, i) => base.roles[i] ?? "body");
  if (boxes.length) {
    const h = lineHeight(boxes);
    const stacked = (a, b) => Math.min(boxes[a][2], boxes[b][2]) - Math.max(boxes[a][0], boxes[b][0]) > 0 &&
      Math.max(boxes[a][1] - boxes[b][3], boxes[b][1] - boxes[a][3]) < 0.8 * h;
    const statements = boxes.map((_, i) => i).filter((i) =>
      ["body", "footnote", "caption"].includes(roles[i]) && /[;{}=<>()[\]]/.test(texts[i] ?? ""));
    for (const i of statements) if (statements.some((j) => i !== j && stacked(i, j))) roles[i] = "code";
    let grew = true;
    while (grew) {
      grew = false;
      for (let i = 0; i < boxes.length; i++) {
        if (["code", "heading", "pagenum", "header", "matn", "marginalia"].includes(roles[i]) ||
          !/^[\s\w.:;,+\-*/=<>{}()[\]]+$/u.test(texts[i] ?? "")) continue;
        if (roles.some((value, j) => value === "code" && stacked(i, j))) { roles[i] = "code"; grew = true; }
      }
    }
  }
  for (const ids of splitSpread(boxes, width, height) ?? [boxes.map((_, i) => i)]) {
    const localRoles = Object.fromEntries(ids.map((i, k) => [k, roles[i]]));
    const local = applyFootnoteRule(localRoles, ids.map((i) => boxes[i]), gray, width,
      regions.filter((r) => ["table", "picture"].includes(r.label)).map((r) => r.box));
    for (const [k, role] of Object.entries(local)) roles[ids[Number(k)]] = role;
  }
  if (boxes.length) {
    const assets = regions.filter((r) => ["table", "picture"].includes(r.label) && r.score >= ASSET_MIN_SCORE).map((r) => r.box);
    for (const ids of splitSpread(boxes, width, height) ?? [boxes.map((_, i) => i)]) {
      const local = Object.fromEntries(ids.map((i, k) => [k, roles[i]]));
      const ruled = applyFootnoteRule(local, ids.map((i) => boxes[i]), gray, width, assets);
      for (const [k, role] of Object.entries(ruled)) roles[ids[Number(k)]] = role;
    }
    roles = dropWatermarks(roles, boxes, gray, width, height);
  }
  const candidatePairs = coupletPairs ?? pairs;
  const entryLines = new Set(base.entries.flat());
  const validPairs = candidatePairs.filter(([a, b]) => Number.isInteger(a) && Number.isInteger(b) && a !== b &&
    a >= 0 && b >= 0 && a < boxes.length && b < boxes.length &&
    !entryLines.has(a) && !entryLines.has(b) &&
    !NEVER_VERSE.has(roles[a]) && !NEVER_VERSE.has(roles[b]) &&
    [a, b].every((i) => [...(texts[i] ?? "").matchAll(ARABIC_LETTER)].length >= 2));
  const confirmedPairs = coupletPairs
    ? validPairs.map((pair) => [...pair])
    : !pairValidation || (validPairs.length >= 3 && isVerse(validPairs, texts)) ? validPairs.map((pair) => [...pair]) : [];
  const paired = new Set(confirmedPairs.flat()), starts = new Set(base.starts);
  for (const [a, b] of base.pairs) if (!paired.has(a)) starts.delete(a);
  for (let i = 0; i < roles.length; i++) if (roles[i] === "poetry" && !paired.has(i)) roles[i] = "body";
  for (const [a, b] of confirmedPairs) { roles[a] = roles[b] = "poetry"; starts.add(a); }
  if (!roles.includes("matn")) roles = roles.map((role) => role === "sharh" ? "body" : role);
  roles = roles.map((role, i) => PAGE_OF.test((texts[i] ?? "").normalize("NFD").replace(/\p{M}/gu, "")) ? "pagenum" : role);
  const finalRoles = [...roles];
  const pageLines = boxes.map((box, i) => ({
    box: box.map(Math.round), text: texts[i], visual: visuals[i], role: finalRoles[i], start: starts.has(i),
    reader: lines[i]?.reader ?? reader,
  }));
  const assets = buildAssets({ name: safeStem(name), width, height, regions: keptRegions, boxes, texts, tables, texty });
  for (const line of pageLines) {
    const label = line.role === "table" ? "table" : line.role === "figure_text" ? "picture" : null;
    if (label && !assets.some((asset) => asset.label === label && containsCenter(asset.box, line.box))) line.role = "body";
  }
  linkCaptions(assets, pageLines, height);
  const orderRoles = [...finalRoles];
  const order = orderPage(boxes, texts, width, height, orderRoles, confirmedPairs, base.entries, {
    table: regions.filter((r) => r.label === "table" && r.score >= ASSET_MIN_SCORE).map((r) => r.box),
    figure_text: regions.filter((r) => r.label === "picture" && r.score >= ASSET_MIN_SCORE).map((r) => r.box),
  });
  for (let i = 0; i < roles.length; i++) {
    if (["table", "figure_text"].includes(orderRoles[i])) pageLines[i].role = orderRoles[i];
    if (pageLines[i].role === "poetry" && !confirmedPairs.some(([a, b]) => a === i || b === i)) pageLines[i].role = "body";
  }
  return {
    schema_version: PAGE_SCHEMA_VERSION, name, width, height, lines: pageLines, order,
    pairs: confirmedPairs, assets, entries: base.entries, rotation, source,
    source_name: sourceName, image_path: imagePath,
  };
}

