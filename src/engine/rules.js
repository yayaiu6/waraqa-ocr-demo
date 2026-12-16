const HINTED = new Set(["matn", "sharh", "marginalia", "heading", "header", "footnote", "caption", "table", "figure_text", "code"]);
const DIGITS_ONLY = /^[\s\-–—()[\]۰-۹٠-٩0-9.:/]+$/u;
const LEADER_NUMBER = /^[\s.…·ـ_\-]*[0-9۰-۹٠-٩]{1,4}[\s.…·ـ_\-]*$/u;
const LEADER = /^[\s.…·ـ_\-]*$/u;
const ARABIC_LETTER_SOURCE = "[ء-يپچژکگیۀٱ]";
const FOLD = new Map(Object.entries({ ي: "ى", ی: "ى", ة: "ه", ۀ: "ه", أ: "ا", إ: "ا", آ: "ا", ٱ: "ا" }));
const containsCenter = (outer, inner) => {
  const cx = (inner[0] + inner[2]) / 2, cy = (inner[1] + inner[3]) / 2;
  return outer[0] <= cx && cx <= outer[2] && outer[1] <= cy && cy <= outer[3];
};

export function lineHeight(boxes) {
  if (!boxes.length) return 0;
  const heights = boxes.filter((b) => b[2] - b[0] > 3 * (b[3] - b[1])).map((b) => b[3] - b[1]);
  return median(heights.length ? heights : boxes.map((b) => b[3] - b[1]));
}

export function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

export function rows(ids, boxes, hm) {
  const out = [];
  for (const i of [...ids].sort((a, b) => (boxes[a][1] + boxes[a][3]) / 2 - (boxes[b][1] + boxes[b][3]) / 2)) {
    const cy = (boxes[i][1] + boxes[i][3]) / 2;
    if (out.length && Math.abs(cy - out.at(-1).cy) < 0.5 * hm) out.at(-1).ids.push(i);
    else out.push({ cy, ids: [i] });
  }
  return out.map((row) => row.ids);
}

export function columns(ids, boxes, hm) {
  const groups = [];
  for (const i of [...ids].sort((a, b) => boxes[a][0] - boxes[b][0])) {
    if (groups.length && boxes[i][0] <= groups.at(-1).x1 - 0.4 * hm) {
      groups.at(-1).ids.push(i);
      groups.at(-1).x1 = Math.max(groups.at(-1).x1, boxes[i][2]);
    } else groups.push({ x1: boxes[i][2], ids: [i] });
  }
  return groups.sort((a, b) => b.x1 - a.x1).map((group) => group.ids);
}

function stripDiacritics(text) {
  return (text ?? "").normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC");
}

function arabicLetters(text) {
  return [...(text ?? "").matchAll(new RegExp(ARABIC_LETTER_SOURCE, "gu"))].map(([letter]) => letter);
}

function ending(text, count) {
  const clean = [...stripDiacritics(text)].map((c) => FOLD.get(c) ?? c).join("");
  const letters = arabicLetters(clean);
  return letters.length >= count ? letters.slice(-count).join("") : null;
}

export function isVerse(pairs, texts) {
  const both = pairs.map(([a, b]) => [ending(texts[a], 1), ending(texts[b], 1)]).filter(([a, b]) => a && b);
  if (both.length < 3) return null;
  if (both.filter(([a, b]) => a === b).length >= 0.65 * both.length) return true;
  const majority = (values, threshold) => {
    const counts = new Map();
    for (const value of values.filter(Boolean)) counts.set(value, (counts.get(value) ?? 0) + 1);
    const max = Math.max(0, ...counts.values());
    return values.filter(Boolean).length >= 4 && max >= threshold * values.filter(Boolean).length;
  };
  const ends2 = pairs.map(([, b]) => ending(texts[b], 2));
  if (majority(ends2, 0.6)) return true;
  return majority(pairs.map(([, b]) => ending(texts[b], 1)), 0.75) ? true : false;
}

export function splitSpread(boxes, width, height) {
  if (width < 1.1 * height || boxes.length < 6) return null;
  const cover = new Uint32Array(Math.max(1, Math.floor(width)) + 1);
  const cy = boxes.map((b) => (b[1] + b[3]) / 2);
  const yLo = percentile(cy, 0.05), yHi = percentile(cy, 0.95);
  for (const [i, b] of boxes.entries()) {
    if (b[2] - b[0] < 0.6 * width && yLo <= cy[i] && cy[i] <= yHi) {
      for (let x = Math.max(0, Math.floor(b[0])); x <= Math.min(cover.length - 1, Math.floor(b[2])); x++) cover[x]++;
    }
  }
  const allowed = Math.max(1, Math.floor(0.04 * boxes.length));
  let bestRun = 0, gutter = null, run = 0;
  for (let x = Math.floor(0.35 * width); x < Math.floor(0.65 * width); x++) {
    run = cover[x] <= allowed ? run + 1 : 0;
    if (run > bestRun) { bestRun = run; gutter = x - Math.floor(run / 2); }
  }
  if (gutter === null || bestRun < 0.01 * width) return null;
  const left = boxes.filter((b) => b[2] <= gutter).length;
  const right = boxes.filter((b) => b[0] >= gutter).length;
  const bodyCrossing = boxes.filter((b, i) => yLo <= cy[i] && cy[i] <= yHi && b[0] < gutter && gutter < b[2]).length;
  const totalCrossing = boxes.filter((b) => b[0] < gutter && gutter < b[2]).length;
  if (left < 2 || right < 2 || bodyCrossing > allowed || totalCrossing * 4 >= boxes.length) return null;
  return [
    boxes.map((b, i) => i).filter((i) => (boxes[i][0] + boxes[i][2]) / 2 >= gutter),
    boxes.map((b, i) => i).filter((i) => (boxes[i][0] + boxes[i][2]) / 2 < gutter),
  ];
}

function percentile(values, p) {
  const s = [...values].sort((a, b) => a - b);
  if (!s.length) return 0;
  const k = (s.length - 1) * p, lo = Math.floor(k);
  return s[lo] + (s[Math.ceil(k)] - s[lo]) * (k - lo);
}

function contentsRows(ids, boxes, texts, hm) {
  const found = [];
  for (let row of rows(ids, boxes, hm)) {
    row = row.sort((a, b) => boxes[b][2] - boxes[a][2]).filter((i) => !LEADER.test(texts[i] ?? ""));
    if (row.length === 2) {
      const [title, number] = row;
      if (LEADER_NUMBER.test(texts[number] ?? "") && arabicLetters(texts[title]).length >= 2) found.push([title, number]);
    }
  }
  return found.length >= 3 ? found : [];
}

function coupletRows(ids, boxes, hm) {
  const candidates = [];
  for (const row of rows(ids, boxes, hm)) if (row.length === 2) {
    const [a, b] = row.sort((i, j) => boxes[j][2] - boxes[i][2]);
    if (boxes[a][0] - boxes[b][2] > 0.8 * hm) candidates.push([a, b, (boxes[a][0] + boxes[b][2]) / 2]);
  }
  if (candidates.length < 2) return [];
  const mid = median(candidates.map((x) => x[2]));
  const span = Math.max(...candidates.map(([a]) => boxes[a][2])) - Math.min(...candidates.map(([, b]) => boxes[b][0]));
  return candidates.filter(([, , gap]) => Math.abs(gap - mid) < 0.08 * span).map(([a, b]) => [a, b]);
}

function textEdges(col, boxes, figures, hm) {
  const x0 = percentile(col.map((i) => boxes[i][0]), 0.1);
  const x1 = percentile(col.map((i) => boxes[i][2]), 0.9);
  const left = Object.fromEntries(col.map((i) => [i, x0]));
  const right = Object.fromEntries(col.map((i) => [i, x1]));
  for (const f of figures) {
    const beside = col.filter((i) => boxes[i][1] < f[3] && boxes[i][3] > f[1]);
    const onLeft = beside.filter((i) => f[2] <= boxes[i][0] + 0.5 * hm);
    const onRight = beside.filter((i) => f[0] >= boxes[i][2] - 0.5 * hm);
    if (onLeft.length >= 2) for (const i of onLeft) left[i] = Math.max(left[i], percentile(onLeft.map((j) => boxes[j][0]), 0.1));
    if (onRight.length >= 2) for (const i of onRight) right[i] = Math.min(right[i], percentile(onRight.map((j) => boxes[j][2]), 0.9));
  }
  return { left, right, width: Math.max(1, x1 - x0) };
}

function markParagraphStarts(col, boxes, starts, hm, figures) {
  if (col.length < 2) return;
  const { left, right, width } = textEdges(col, boxes, figures, hm);
  const ys = [...col].sort((a, b) => boxes[a][1] - boxes[b][1]);
  for (const [previous, current] of ys.slice(1).map((id, i) => [ys[i], id])) {
    if ((0.8 * hm < right[current] - boxes[current][2] && right[current] - boxes[current][2] < 0.5 * width) ||
      boxes[previous][0] - left[previous] > 2 * hm) starts.add(current);
  }
}

function columnRoles(col, boxes, roles, starts, step, hm, figures, rulesOnly) {
  const { left, right, width } = textEdges(col, boxes, figures, hm);
  const ys = [...col].sort((a, b) => boxes[a][1] - boxes[b][1]);
  if (rulesOnly) for (let k = 0; k < ys.length; k++) {
    const i = ys[k], b = boxes[i], w = b[2] - b[0], center = (b[0] + b[2]) / 2;
    const above = k ? b[1] - boxes[ys[k - 1]][1] : 9 * step;
    const below = k + 1 < ys.length ? boxes[ys[k + 1]][1] - b[1] : 9 * step;
      const x0 = percentile(col.map((j) => boxes[j][0]), 0.1), x1 = percentile(col.map((j) => boxes[j][2]), 0.9);
      const centered = Math.abs(center - (x0 + x1) / 2) < 0.08 * width && w < 0.75 * width;
    const taller = b[3] - b[1] > 1.4 * hm && w < .9 * width;
    if ((centered && above > 1.3 * step && below > 1.3 * step) || taller) { roles[i] = "heading"; starts.add(i); }
  }
  for (const i of col) roles[i] ??= "body";
  const body = ys.filter((i) => roles[i] === "body");
  for (const [previous, current] of body.slice(1).map((id, i) => [body[i], id])) {
    const indent = right[current] - boxes[current][2];
    if ((0.8 * hm < indent && indent < 0.5 * width) || boxes[previous][0] - left[previous] > 2 * hm) starts.add(current);
  }
  if (body.length) {
    const k = ys.indexOf(body[0]), first = body[0], indent = right[first] - boxes[first][2];
    if ((k && roles[ys[k - 1]] === "heading") || (0.8 * hm < indent && indent < 0.5 * width)) starts.add(first);
  }
}

function order(ids, boxes, texts, roles, pairs, entries, hm) {
  const paired = new Map(pairs.flatMap(([a, b]) => [[a, b], [b, a]]));
  const entryIds = new Set(entries.flat());
  const out = [];
  const priority = (i) => ({
    header: 0, heading: 1, matn: 2, poetry: 3, body: 4, sharh: 5, caption: 6,
    figure_text: 7, table: 8, footnote: 9, marginalia: 10, pagenum: 11, other: 12, code: 4,
  })[roles[i]] ?? 4;
  const flowing = new Set(["body", "sharh", "heading", "matn", "poetry", "caption", "code"]);
  const roleSorted = [...ids].sort((a, b) => {
    const pa = priority(a), pb = priority(b);
    if (pa !== pb) return pa - pb;
    if (flowing.has(roles[a]) && flowing.has(roles[b])) return boxes[a][1] - boxes[b][1];
    return boxes[a][1] - boxes[b][1];
  });
  const emitted = new Set();
  const addFlow = (role) => {
    const candidates = ids.filter((id) => roles[id] === role && !emitted.has(id));
    for (const col of columns(candidates, boxes, hm)) {
      for (const i of [...col].sort((a, b) => boxes[a][1] - boxes[b][1])) {
        if (emitted.has(i)) continue;
        out.push(i); emitted.add(i);
        const other = paired.get(i);
        if (other !== undefined && !emitted.has(other)) { out.push(other); emitted.add(other); }
      }
    }
  };
  for (const role of ["header", "heading", "matn", "poetry", "body", "sharh", "caption", "code"]) addFlow(role);
  for (const i of roleSorted) {
    if (emitted.has(i)) continue;
    if (entryIds.has(i)) {
      const entry = entries.find((pair) => pair.includes(i));
      if (entry) for (const idx of entry) if (!emitted.has(idx)) { out.push(idx); emitted.add(idx); }
      continue;
    }
    out.push(i); emitted.add(i);
  }
  return [...new Set(out)];
}

export function assignBaseLayout(boxes, texts, width, height, hints = {}, figures = []) {
  const hm = lineHeight(boxes), out = { order: [], roles: {}, starts: new Set(), pairs: [], entries: [], spread: false };
  if (!boxes.length) return out;
  const spread = splitSpread(boxes, width, height);
  out.spread = Boolean(spread);
  for (const ids of spread ?? [boxes.map((_, i) => i)]) {
    const top = Math.min(...ids.map((i) => boxes[i][1]));
    const bottom = Math.max(...ids.map((i) => boxes[i][3]));
    const span = Math.max(1, bottom - top);
    const byY = [...ids].sort((a, b) => boxes[a][1] - boxes[b][1]);
    const gaps = byY.slice(1).map((i, k) => boxes[i][1] - boxes[byY[k]][1]).filter((gap) => gap > 0 && gap < 3 * hm);
    const step = median(gaps.length ? gaps : [1.5 * hm]);
    const tocCandidates = ids.filter((i) => !["table", "figure_text"].includes(hints[i]));
    const entries = contentsRows(tocCandidates, boxes, texts, hm);
    const roles = out.roles;
    for (const [title, number] of entries) { roles[title] = roles[number] = "body"; out.starts.add(title); }
    const rowPeers = Object.fromEntries(rows(ids, boxes, hm).flatMap((row) => row.map((i) => [i, row])));
    for (const i of ids) {
      if (i in roles) continue;
      const hint = hints[i];
      if (HINTED.has(hint) && hint !== "header") continue;
      const t = (texts[i] ?? "").trim();
      const nearTop = boxes[i][1] - top < 0.06 * span && boxes[i][1] < 0.22 * height;
      const nearBottom = bottom - boxes[i][3] < 0.06 * span && boxes[i][3] > 0.72 * height;
      const peers = rowPeers[i] ?? [i];
      if (!(nearTop || nearBottom || hint === "pagenum") || peers.length >= 3 ||
        peers.some((j) => j !== i && (texts[j] ?? "").trim() && DIGITS_ONLY.test((texts[j] ?? "").trim()))) continue;
      if ((t && DIGITS_ONLY.test(t) && t.length <= 6) || (!t && boxes[i][2] - boxes[i][0] < 2.5 * hm))
        roles[i] = "pagenum";
    }
    for (let k = 0; k < byY.length; k++) {
      const i = byY[k];
      let hint = hints[i];
      if (hint === "header" && boxes[i][1] - top >= 0.14 * span) hint = undefined;
      if (HINTED.has(hint) && !(i in roles)) {
        roles[i] = hint;
        const prev = byY[k - 1];
        const opens = prev === undefined || roles[prev] !== hint || boxes[i][1] - boxes[prev][3] > 0.8 * hm;
        if (hint === "code" || (["heading", "footnote", "caption", "matn", "marginalia"].includes(hint) && opens)) out.starts.add(i);
      }
    }
    for (const role of ["matn", "sharh", "marginalia"]) {
      const roleIds = ids.filter((i) => roles[i] === role);
      for (const col of columns(roleIds, boxes, hm)) markParagraphStarts(col, boxes, out.starts, hm, figures);
    }
    let rest = byY.filter((i) => !(i in roles));
    if (Object.keys(hints).length === 0 && rest.length > 3) {
      const first = rest[0];
      const next = rest.find((j) => boxes[j][1] > boxes[first][3] + 0.2 * hm);
      if (next !== undefined && boxes[next][1] - boxes[first][1] > 1.6 * step && boxes[first][1] - top < 0.08 * span) {
        for (const j of rest) { if (boxes[j][1] >= boxes[next][1] - 0.3 * hm) break; roles[j] = "header"; }
      }
      rest = rest.filter((i) => !(i in roles));
      if (rest.length > 4) {
        const bodyH = median(rest.map((i) => boxes[i][3] - boxes[i][1]));
        for (let k = rest.length - 1; k > 0; k--) if (boxes[rest[k]][1] - boxes[rest[k - 1]][1] > 1.35 * step) {
          const tail = rest.slice(k);
          if (tail.length <= 0.4 * rest.length && median(tail.map((i) => boxes[i][3] - boxes[i][1])) < 0.88 * bodyH) {
            for (const j of tail) roles[j] = "footnote";
            out.starts.add(tail[0]);
          }
          break;
        }
      }
      rest = byY.filter((i) => !(i in roles));
    }
    const potential = coupletRows(rest, boxes, hm);
    const verse = isVerse(potential, texts);
    const versePairs = verse === false ? [] : potential;
    for (const [a, b] of versePairs) { roles[a] = roles[b] = "poetry"; out.starts.add(a); }
    rest = byY.filter((i) => !(i in roles));
    for (const col of columns(rest, boxes, hm)) columnRoles(col, boxes, roles, out.starts, step, hm, figures, Object.keys(hints).length === 0);
    out.pairs.push(...versePairs);
    out.order.push(...order(ids, boxes, texts, roles, [...versePairs, ...entries], entries, hm));
    out.entries.push(...entries);
  }
  return out;
}

export function applyFootnoteRule(roles, boxes, gray, width, regions = []) {
  const out = { ...roles };
  if (!gray || !boxes.length) return out;
  if (!width) return out;
  const h = Math.floor(gray.length / width), dark = (x, y) => gray[y * width + x] < 128;
  const pad = 0.01 * h;
  const left = Math.min(...boxes.map((b) => b[0])), right = Math.max(...boxes.map((b) => b[2]));
  const found = [];
  for (let y = Math.floor(h * 0.4); y < h - 2; y++) {
    let best = [0, 0], runStart = -1;
    for (let x = 0; x <= width; x++) {
      const ink = x < width && dark(x, y);
      if (ink && runStart < 0) runStart = x;
      if ((!ink || x === width) && runStart >= 0) {
        if (x - runStart > best[1] - best[0]) best = [runStart, x];
        runStart = -1;
      }
    }
    if (best[1] - best[0] < 0.08 * width || best[1] - best[0] > 0.5 * width) continue;
    const [x0, x1] = best;
    if (x0 + x1 < 2 * (left - pad) || x0 + x1 > 2 * (right + pad)) continue;
    if (regions.some((r) => r[0] - pad <= (x0 + x1) / 2 && (x0 + x1) / 2 <= r[2] + pad && r[1] - pad <= y && y <= r[3] + pad)) continue;
    found.push((y + 0.5) | 0);
  }
  if (!found.length) return out;
  const lineHeights = boxes.map((b) => b[3] - b[1]).sort((a, b) => a - b);
  const bodyHeight = lineHeights[Math.floor(lineHeights.length / 2)];
  const ruleY = [...found].sort((a, b) => b - a).find((y) => boxes.some((b, i) => b[3] < y && ["body", "sharh", "matn", "poetry", "heading"].includes(roles[i])) &&
    boxes.filter((b, i) => b[1] > y && roles[i] !== "marginalia").length < 0.6 * boxes.length);
  if (ruleY === undefined) return out;
  const below = boxes.map((_, i) => i).filter((i) => boxes[i][1] > ruleY && roles[i] !== "marginalia");
  for (const i of below) if (["body", "sharh", "other", "heading", "caption"].includes(roles[i]) &&
    boxes[i][3] - boxes[i][1] <= 0.92 * bodyHeight) out[i] = "footnote";
  if (below.length && below.filter((i) => out[i] === "footnote").length >= 0.5 * below.length)
    for (const i of below) if (["body", "sharh", "other", "caption"].includes(out[i])) out[i] = "footnote";
  return out;
}

export function orderPage(boxes, texts, width, height, roles, pairs, entries, assetBoxes = {}) {
  const ids = boxes.map((_, i) => i);
  const assetRoles = new Set(["table", "figure_text"]);
  const special = new Set([...pairs.flat(), ...entries.flat()]);
  for (const role of assetRoles) for (const assetBox of assetBoxes[role] ?? [])
    for (const i of ids) if (containsCenter(assetBox, boxes[i]) && !special.has(i)) roles[i] = role;
  const hm = lineHeight(boxes);
  return order(ids, boxes, texts, roles, pairs, entries, hm);
}

