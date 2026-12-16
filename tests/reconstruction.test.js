import assert from "node:assert/strict";
import test from "node:test";
import { reconstructPage } from "../src/engine/reconstruction.js";
import { prepareCoupletInputs, decodeCoupletOutput, validateCoupletInputs } from "../src/engine/couplets.js";
import { renderBook } from "../src/engine/book.js";
import { gridTable } from "../src/engine/assets.js";

test("reconstructed tables use decoded column indices for right-to-left rows", () => {
  const boxes = [[0, 0, 20, 10], [20, 0, 40, 10]];
  const geometry = boxes.map((box, column) => ({ box, column, row: 0, rowspan: 1, colspan: 1 }));
  assert.deepEqual(gridTable(geometry, boxes, ["الشهر", "المدينة"]), {
    rows: [["المدينة", "الشهر"]],
    spans: [],
  });
});

test("reconstructPage emits the official page schema for empty detections", () => {
  assert.deepEqual(reconstructPage({ name: "sample", width: 100, height: 200 }), {
    schema_version: 1, name: "sample", width: 100, height: 200, lines: [], order: [], pairs: [],
    assets: [], entries: [], rotation: 0, source: null, source_name: null, image_path: null,
  });
});

test("reconstructPage preserves RTL reading order, roles, starts, and source metadata", () => {
  const page = reconstructPage({
    name: "folio 1", width: 300, height: 400,
    detections: [
      { box: [180, 100, 280, 125] },
      { box: [20, 100, 120, 125] },
      { box: [110, 20, 190, 40] },
    ],
    lines: [
      { text: "يمين", visual: "نيمي", confidence: 0.9 },
      { text: "يسار", visual: "راسي", confidence: 0.8 },
      { text: "عنوان", visual: "ناونع", confidence: 0.9 },
    ],
    regions: [{ label: "title", box: [80, 10, 220, 50], score: 0.9 }],
    source: { pdf: "book.pdf", index: 2, scale: 1.5, has_text: false, scan: true, sha256: "a".repeat(64) },
  });
  assert.equal(page.name, "folio 1");
  assert.equal(page.source.index, 2);
  assert.deepEqual(page.order, [2, 0, 1]);
  assert.equal(page.lines[2].role, "heading");
  assert.equal(page.lines[2].start, true);
});

test("reconstructPage retains only valid pair indices and restores asset-suppressed lines", () => {
  const page = reconstructPage({
    name: "p", width: 100, height: 100,
    detections: [{ box: [10, 10, 30, 20] }],
    lines: [{ text: "في النص", visual: "صنلا يف" }],
    regions: [{ label: "table", box: [5, 5, 35, 25], score: 0.9 }],
    tables: [],
    pairs: [[0, 9]],
  });
  assert.deepEqual(page.pairs, []);
  assert.equal(page.lines[0].role, "table");
  assert.equal(page.assets[0].label, "table");
});

test("couplet tensors have upstream shapes and decode only mutual candidate pairs", () => {
  const pageLines = [
    { box: [60, 10, 90, 20], text: "شطر اول", role: "body" },
    { box: [10, 10, 40, 20], text: "شطر ثان", role: "body" },
    { box: [60, 30, 90, 40], text: "بيت اول", role: "body" },
  ];
  const { feeds, lineMap } = prepareCoupletInputs(pageLines, { width: 100, height: 50 });
  assert.deepEqual(feeds.lines.dims, [1, 3, 59]);
  assert.deepEqual(feeds.pairwise.dims, [1, 3, 3, 10]);
  const scores = new Float32Array(3 * 4);
  scores.set([0, 0, 0.9, 0, 0, 0.9, 0, 0, 0.8, 0, 0, 0]);
  assert.deepEqual(decodeCoupletOutput({ scores: { data: scores, dims: [1, 3, 4] } }, lineMap), [[0, 2]]);
});

test("couplet feature tensor matches upstream base, region, role, and rule feature indices", () => {
  const lines = [
    { box: [60, 10, 90, 20], text: "شرح", role: "sharh", start: true },
  ];
  const result = prepareCoupletInputs(lines, { width: 100, height: 50 }, {
    regions: [{ label: "sharh", box: [50, 0, 100, 30], score: 0.8 }],
    layout: { order: [0], roles: { 0: "sharh" }, starts: new Set([0]), pairs: [] },
  });
  const f = result.feeds.lines.data;
  assert.equal(f.length, 59);
  assert.equal(f[33], 1); // REGION_ALIAS("sharh") -> "text"
  assert.ok(Math.abs(f[45] - 0.8) < 1e-6); // region score
  assert.equal(f[46], 1); // ROLE_ALIAS("sharh") -> body
  assert.equal(f[56], 1); // paragraph-start flag
  assert.equal(f[57], 0); // existing-couplet-partner flag
});

test("couplet model inputs reject feature buffers whose lengths do not match model dimensions", () => {
  const { feeds } = prepareCoupletInputs(
    [{ box: [10, 10, 90, 20], text: "شطر" }],
    { width: 100, height: 50 },
  );
  feeds.lines.data = new Float32Array(1239);
  assert.throws(() => validateCoupletInputs(feeds), {
    name: "RangeError",
    message: /Couplet lines tensor requires 59 values from dimensions \[1,1,59\], received 1239/,
  });
});

test("book renderer preserves coupled lines and renders table and image assets", () => {
  const rendered = renderBook([{
    order: [0, 1, 2, 3],
    pairs: [[0, 1]],
    lines: [
      { box: [70, 10, 90, 20], text: "شطر أول", role: "poetry" },
      { box: [10, 10, 30, 20], text: "شطر ثان", role: "poetry" },
      { box: [10, 45, 90, 55], text: "عنوان جدول", role: "caption" },
      { box: [10, 70, 90, 80], text: "جسم", role: "body" },
    ],
    assets: [
      { label: "table", box: [5, 60, 95, 90], file: "p_00_table.png", cells: [["١", "٢"], ["٣", "٤"]], spans: [], caption_lines: [] },
      { label: "picture", box: [5, 30, 95, 42], file: "p_01_picture.png", cells: [], spans: [], caption_lines: [2] },
    ],
  }]);
  assert.match(rendered.html, /class="beyt"/);
  assert.match(rendered.html, /assets\/p_01_picture\.png/);
  assert.match(rendered.markdown, /\| ١ \| ٢ \|/);
  assert.match(rendered.markdown, /assets\/p_01_picture\.png/);
});
