function pageText(page) {
  const ordered = [...(page.lines ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  return ordered.map((line) => line.text).filter(Boolean).join("\n");
}

export function toPlainText(document) {
  if (document.pages?.some((page) => page.reconstruction?.page)) {
    return (document.pages ?? []).map((page, index) => {
      const value = page.reconstruction?.page;
      if (!value) return "";
      const lines = [...value.lines].sort((a, b) => (value.order.indexOf(a) - value.order.indexOf(b)))
        .filter((line) => line.role !== "table" && line.role !== "figure_text")
        .map((line) => line.text).filter(Boolean).join("\n");
      return `${index ? `--- Page ${page.pageNumber ?? index + 1} ---\n` : ""}${lines}`;
    }).filter(Boolean).join("\n\n");
  }
  return (document.pages ?? [])
    .map((page, index) => {
      const lines = pageText(page);
      const tables = (page.tables ?? []).map((table) => tableText(table)).filter(Boolean).join("\n");
      return `${index ? `--- Page ${page.pageNumber ?? index + 1} ---\n` : ""}${[lines, tables].filter(Boolean).join("\n")}`;
    })
    .join("\n\n");
}

export function toMarkdown(document) {
  if (document.markdown !== undefined) return document.markdown;
  if (document.pages?.some((page) => page.reconstruction?.page)) {
    return document.markdown ?? document.pages.map((page) => page.reconstruction?.markdown ?? "")
      .filter(Boolean).join("\n\n---\n\n");
  }
  return (document.pages ?? []).map((page) => {
    const lines = [...(page.lines ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const tables = [...(page.tables ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const blocks = lines.filter((line) => !(line.role === "table" && tables.some((table) => {
      if (!table.rows?.length || !table.box || !line.box) return false;
      const [a, b, c, d] = line.box;
      const [x0, y0, x1, y1] = table.box;
      return (a + c) / 2 >= x0 && (a + c) / 2 <= x1 && (b + d) / 2 >= y0 && (b + d) / 2 <= y1;
    }))).map((line) => {
      const heading = line.role === "title" ? "# " : line.role === "section_header" ? "## " : "";
      return { order: line.order ?? 0, text: line.text ? `${heading}${line.text}` : "" };
    });
    blocks.push(...tables.map((table) => ({ order: table.order ?? Infinity, text: tableToMarkdown(table) })));
    return blocks.sort((a, b) => a.order - b.order).map((block) => block.text).filter(Boolean).join("\n\n");
  }).filter(Boolean).join("\n\n---\n\n");
}

function tableToMarkdown(table) {
  const rows = table.rows ?? rowsFromCells(table.cells);
  if (!Array.isArray(rows) || rows.length === 0) return "";
  const normalized = rows.map((row) => Array.isArray(row) ? row : []);
  const columns = Math.max(0, ...normalized.map((row) => row.length));
  if (!columns) return "";
  const encode = (cell) => String(cell ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
  const render = (row) => `| ${Array.from({ length: columns }, (_, i) => encode(row[i])).join(" | ")} |`;
  return [render(normalized[0]), render(Array(columns).fill("---")), ...normalized.slice(1).map(render)].join("\n");
}

function rowsFromCells(cells = []) {
  if (!cells.length) return [];
  const entries = cells.filter((cell) => Array.isArray(cell.box)).map((cell) => ({
    ...cell,
    row: Math.round((cell.box[1] + cell.box[3]) / 2),
    column: (cell.box[0] + cell.box[2]) / 2,
  }));
  const rows = [];
  for (const cell of entries.sort((a, b) => a.row - b.row || a.column - b.column)) {
    let row = rows.at(-1);
    const threshold = Math.max(8, (cell.box[3] - cell.box[1]) * .5);
    if (!row || Math.abs(row.center - cell.row) > threshold) rows.push(row = { center: cell.row, cells: [] });
    row.center = (row.center * row.cells.length + cell.row) / (row.cells.length + 1);
    row.cells.push(cell);
  }
  return rows.map((row) => row.cells.map((cell) => cell.text ?? ""));
}

function tableText(table) {
  const rows = table.rows ?? rowsFromCells(table.cells);
  return rows.map((row) => row.join("\t")).join("\n");
}

export function toStructuredJson(document) {
  return JSON.stringify(document, (_key, value) => typeof Blob !== "undefined" && value instanceof Blob ? {
    type: value.type, size: value.size, inspection: "binary omitted",
  } : value, 2);
}
