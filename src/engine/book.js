const role = (line) => line.role;
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;",
})[character]);
const escapeMarkdown = (value) => String(value ?? "").replace(/([\\`*_[\]<>|])/g, "\\$1")
  .replace(/^(\s*)([#>+=-])/gm, "$1\\$2")
  .replace(/^(\s*)(\d+)([.)])/gm, "$1$2\\$3");

export function renderPageHtml(page) {
  const lines = page.lines ?? [];
  const order = page.order?.length ? page.order : lines.map((_, index) => index);
  const assets = page.assets ?? [];
  const partner = new Map((page.pairs ?? []).flatMap(([a, b]) => [[a, b], [b, a]]));
  const captionOf = new Map(assets.flatMap((asset, assetIndex) =>
    (asset.caption_lines ?? []).map((lineIndex) => [lineIndex, assetIndex])));
  const assetAt = new Map();
  for (const [assetIndex, asset] of assets.entries()) {
    if (!["picture", "table"].includes(asset.label)) continue;
    const lineIndex = order.find((index) => containsCenter(asset.box, lines[index]?.box));
    if (lineIndex !== undefined) assetAt.set(lineIndex, [...(assetAt.get(lineIndex) ?? []), assetIndex]);
  }
  const inAsset = new Set(assets.flatMap((asset) =>
    ["picture", "table"].includes(asset.label) && !asset.text
      ? lines.map((line, index) => containsCenter(asset.box, line.box) ? index : -1).filter((index) => index >= 0)
      : []));
  const assetOrder = new Map(assets.map((asset, index) =>
    [index, order.find((lineIndex) => containsCenter(asset.box, lines[lineIndex]?.box))]));
  const emittedAssets = new Set(), emittedLines = new Set(), blocks = [];
  const emitAsset = (index) => {
    if (emittedAssets.has(index)) return;
    emittedAssets.add(index);
    const asset = assets[index], caption = (asset.caption_lines ?? []).map((lineIndex) => lines[lineIndex]?.text).filter(Boolean).join(" ");
    if (asset.label === "table") {
      blocks.push(renderTable(asset, caption));
    } else if (asset.label === "picture") {
      blocks.push(`<figure><img src="assets/${escapeHtml(asset.file)}" alt="${escapeHtml(caption)}">${caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : ""}</figure>`);
    } else if (asset.label === "ornament") {
      blocks.push(`<div class="orn">* * *</div>`);
    } else if (asset.file) {
      blocks.push(`<figure><img src="assets/${escapeHtml(asset.file)}" alt="${escapeHtml(caption)}">${caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : ""}</figure>`);
    }
  };
  for (const index of order) {
    const line = lines[index];
    if (!line || emittedLines.has(index) || captionOf.has(index)) continue;
    for (const assetIndex of assetAt.get(index) ?? []) emitAsset(assetIndex);
    if (inAsset.has(index)) { emittedLines.add(index); continue; }
    if (!line.text?.trim()) continue;
    const text = escapeHtml(line.text.trim()), lineRole = role(line);
    if (lineRole === "poetry") {
      const other = partner.get(index);
      if (other !== undefined && !emittedLines.has(other)) {
          emittedLines.add(other);
        const first = (lines[index]?.box?.[2] ?? 0) >= (lines[other]?.box?.[2] ?? 0) ? text : escapeHtml(lines[other]?.text ?? "");
        const second = (lines[index]?.box?.[2] ?? 0) >= (lines[other]?.box?.[2] ?? 0) ? escapeHtml(lines[other]?.text ?? "") : text;
        blocks.push(`<div class="beyt"><span>${first}</span><span>${second}</span></div>`);
      } else if (other === undefined) blocks.push(`<div class="beyt"><span>${text}</span></div>`);
      else if (!emittedLines.has(index)) blocks.push(`<div class="beyt"><span>${text}</span></div>`);
    } else if (lineRole === "heading") blocks.push(`<h3>${text}</h3>`);
    else if (lineRole === "matn") blocks.push(`<blockquote class="matn">${text}</blockquote>`);
    else if (lineRole === "marginalia") blocks.push(`<aside class="margin">${text}</aside>`);
    else if (lineRole === "footnote") blocks.push(`<aside class="fn">${text}</aside>`);
    else if (lineRole === "code") blocks.push(`<pre>${text}</pre>`);
    else if (["header", "pagenum", "table", "other"].includes(lineRole)) continue;
    else if (lineRole === "figure_text") blocks.push(`<p>${text}</p>`);
    else blocks.push(`<p${lineRole === "sharh" ? ' class="sharh"' : ""}>${text}</p>`);
    emittedLines.add(index);
  }
  const trailing = assets.map((_, index) => index).filter((index) => !emittedAssets.has(index))
    .sort((a, b) => (assetOrder.get(a) ?? Infinity) - (assetOrder.get(b) ?? Infinity));
  trailing.forEach(emitAsset);
  return blocks.filter(Boolean).join("\n");
}

function renderTable(asset, caption) {
  const rows = asset.cells ?? [];
  if (!rows.length) return caption ? `<p>${escapeHtml(caption)}</p>` : "";
  const spans = asset.spans ?? [], body = rows.map((row, r) =>
    `<tr>${row.map((cell, c) => {
      const [rowspan, colspan] = spans[r]?.[c] ?? [1, 1];
      return `<td${rowspan > 1 ? ` rowspan="${rowspan}"` : ""}${colspan > 1 ? ` colspan="${colspan}"` : ""}>${escapeHtml(cell)}</td>`;
    }).join("")}</tr>`).join("");
  return `${caption ? `<p>${escapeHtml(caption)}</p>` : ""}<table><tbody>${body}</tbody></table>`;
}

const containsCenter = (outer, inner = []) => {
  if (!outer || !inner.length) return false;
  const x = (inner[0] + inner[2]) / 2, y = (inner[1] + inner[3]) / 2;
  return outer[0] <= x && x <= outer[2] && outer[1] <= y && y <= outer[3];
};

export function renderBookHtml(pages) {
  return pages.map((page) => renderPageHtml(page)).filter((html) => html.trim()).join("\n<hr>\n");
}

export function renderMarkdown(pages) {
  return pages.map((page) => {
    const lines = page.lines ?? [], order = page.order?.length ? page.order : lines.map((_, i) => i);
    const assets = page.assets ?? [], captionOf = new Set(assets.flatMap((asset) => asset.caption_lines ?? []));
    const inside = new Set(assets.flatMap((asset) => ["picture", "table"].includes(asset.label) && !asset.text
      ? lines.map((line, i) => containsCenter(asset.box, line.box) ? i : -1).filter((i) => i >= 0) : []));
    const partner = new Map((page.pairs ?? []).flatMap(([a, b]) => [[a, b], [b, a]])), done = new Set(), out = [];
    const assetAt = new Map();
    for (const [assetIndex, asset] of assets.entries()) {
      const anchor = order.find((i) => containsCenter(asset.box, lines[i]?.box));
      if (anchor !== undefined) assetAt.set(anchor, [...(assetAt.get(anchor) ?? []), assetIndex]);
    }
    const emittedAssets = new Set();
    const emitAsset = (i) => {
      if (emittedAssets.has(i)) return;
      emittedAssets.add(i);
      const asset = assets[i], caption = (asset.caption_lines ?? []).map((line) => lines[line]?.text).filter(Boolean).join(" ");
      if (asset.label === "table" && asset.cells?.length) {
        const rows = asset.cells;
        const width = Math.max(...rows.map((row) => row.length));
        const renderRow = (row) => `| ${Array.from({ length: width }, (_, c) => escapeMarkdown(row[c] ?? "")).join(" | ")} |`;
        out.push([renderRow(rows[0]), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(renderRow)].join("\n"));
      } else if (asset.label === "picture") {
        out.push(`![${escapeMarkdown(caption)}](assets/${asset.file})`);
      } else if (asset.label === "ornament") out.push("* * *");
    };
    for (const i of order) {
      const line = lines[i];
      if (!line || done.has(i) || captionOf.has(i)) continue;
      for (const assetIndex of assetAt.get(i) ?? []) emitAsset(assetIndex);
      if (inside.has(i)) { done.add(i); continue; }
      if (!line.text?.trim()) continue;
      const text = escapeMarkdown(line.text.trim());
      if (line.role === "poetry") {
        const other = partner.get(i);
        if (other !== undefined && !done.has(other)) {
          const rightFirst = (lines[i]?.box?.[2] ?? 0) >= (lines[other]?.box?.[2] ?? 0);
          out.push(rightFirst
            ? `${text}  \n${escapeMarkdown(lines[other]?.text ?? "")}`
            : `${escapeMarkdown(lines[other]?.text ?? "")}  \n${text}`);
          done.add(other);
        } else if (other === undefined) out.push(text);
        else if (!done.has(i)) out.push(text);
      } else if (line.role === "heading") out.push(`### ${text}`);
      else if (line.role === "matn") out.push(`> **[متن]** ${text}`);
      else if (line.role === "marginalia") out.push(`> **[حاشية]** ${text}`);
      else if (line.role === "footnote") out.push(`> ${text}`);
      else if (line.role === "code") out.push(`\`\`\`\n${line.text.trim()}\n\`\`\``);
      else if (line.role === "figure_text") out.push(text);
      else if (!["header", "pagenum", "table", "other"].includes(line.role)) out.push(text);
      done.add(i);
    }
    const assetOrder = assets.map((asset, index) =>
      [index, order.find((i) => containsCenter(asset.box, lines[i]?.box))]);
    const placedAssets = assetOrder.filter(([, anchor]) => anchor !== undefined)
      .sort((a, b) => order.indexOf(a[1]) - order.indexOf(b[1]));
    for (const [index, anchor] of placedAssets) {
      if (!done.has(anchor) && !inside.has(anchor) && !captionOf.has(anchor)) continue;
      emitAsset(index);
    }
    assetOrder.filter(([, anchor]) => anchor === undefined).sort(([a], [b]) => assets[a].box[1] - assets[b].box[1])
      .forEach(([index]) => emitAsset(index));
    return out.filter(Boolean).join("\n\n");
  }).filter(Boolean).join("\n\n---\n\n");
}

export function renderBook(pages) {
  const html = renderBookHtml(pages);
  const markdown = renderMarkdown(pages);
  return { html, markdown, toc: [], warnings: [] };
}
