const spans = (name) => Array.from({ length: 19 }, (_, i) => ` ${name}="${i + 2}"`);
const tokens = ["sos", "<thead>", "</thead>", "<tbody>", "</tbody>", "<tr>", "</tr>",
  "<td", ">", "</td>", ...spans("colspan"), ...spans("rowspan"), "<td></td>", "eos"];
export const tableCharacter = tokens.slice(1, -1).join("\n");

export function prepareTableModel(buffer) {
  // After SHA-256 verification, remove the erroneous scalar shape annotation
  // on Loop.0/If.0/Cast.64. An unknown protobuf field preserves message lengths.
  // This leaves the graph operators, weights and declared output tensors intact.
  const bytes = new Uint8Array(buffer);
  const offset = 7747889;
  const annotation = [
    10, 16, ...new TextEncoder().encode("_generated_var_1"), 18, 6, 10, 4, 8, 9, 18, 0,
  ];
  if (!annotation.every((byte, index) => bytes[offset + index] === byte)) {
    throw new Error("SLANet+ graph annotation differs from the verified model.");
  }
  bytes[offset + annotation.length - 2] = 0x72;
  return bytes;
}

export function decodeTableCells(probabilities, boxes, side, left, top) {
  const cells = [];
  const occupied = new Set();
  let row = 0;
  let column = 0;
  let pending;
  for (let step = 0; step < probabilities.length / tokens.length; step += 1) {
    const offset = step * tokens.length;
    let best = 0;
    for (let i = 1; i < tokens.length; i += 1) {
      if (probabilities[offset + i] > probabilities[offset + best]) best = i;
    }
    const token = tokens[best];
    if (token === "eos" && step > 0) break;
    if (token === "<tr>") column = 0;
    if (token === "</tr>") row += 1;
    if (token === "<td" || token === "<td></td>") {
      while (occupied.has(`${row}:${column}`)) column += 1;
      const quad = boxes.subarray(step * 8, step * 8 + 8);
      const x = [quad[0], quad[2], quad[4], quad[6]];
      const y = [quad[1], quad[3], quad[5], quad[7]];
      pending = {
        row, column, rowspan: 1, colspan: 1,
        box: [Math.min(...x) * side + left, Math.min(...y) * side + top,
          Math.max(...x) * side + left, Math.max(...y) * side + top],
      };
    }
    if (!pending) continue;
    const span = /^ (rowspan|colspan)="(\d+)"$/.exec(token);
    if (span) pending[span[1]] = Number(span[2]);
    if (token === ">" || token === "<td></td>") {
      const { box, rowspan, colspan } = pending;
      if (box[2] > box[0] && box[3] > box[1]) cells.push(pending);
      for (let r = row; r < row + rowspan; r += 1) {
        for (let c = column; c < column + colspan; c += 1) occupied.add(`${r}:${c}`);
      }
      column += colspan;
      pending = undefined;
    }
  }
  return cells;
}

export function populateTable(cells, lines) {
  const assigned = cells.map((cell) => ({ ...cell, lines: [] }));
  for (const line of lines) {
    const [x0, y0, x1, y1] = line.box;
    let best;
    let bestOverlap = -1;
    let bestDistance = Infinity;
    for (const cell of assigned) {
      const [a, b, c, d] = cell.box;
      const overlap = Math.max(0, Math.min(x1, c) - Math.max(x0, a)) *
        Math.max(0, Math.min(y1, d) - Math.max(y0, b));
      const distance = Math.abs(x0 + x1 - a - c) + Math.abs(y0 + y1 - b - d);
      if (overlap > bestOverlap || (overlap === bestOverlap && distance < bestDistance)) {
        best = cell;
        bestOverlap = overlap;
        bestDistance = distance;
      }
    }
    best?.lines.push(line);
  }
  const rows = [];
  const spans = [];
  let previousRow = -1;
  const filledCells = [];
  for (const cell of assigned.sort((a, b) => a.row - b.row || b.column - a.column)) {
    if (cell.row !== previousRow) {
      rows.push([]);
      spans.push([]);
      previousRow = cell.row;
    }
    const { lines: fragments, ...geometry } = cell;
    const text = fragments.sort((a, b) => a.box[1] - b.box[1] || b.box[2] - a.box[2])
      .map((line) => line.text).filter(Boolean).join(" ");
    rows.at(-1).push(text);
    spans.at(-1).push([cell.rowspan, cell.colspan]);
    filledCells.push({ ...geometry, text });
  }
  return { cells: filledCells, rows, spans };
}
