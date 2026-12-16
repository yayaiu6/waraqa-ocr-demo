import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { decodeCtc } from "../src/engine/decode.js";
import { toMarkdown, toPlainText } from "../src/engine/document.js";
import { renderPreview } from "../src/ui/preview.js";
import { logicalFromVisual } from "../src/engine/bidi.js";
import manifest from "../src/engine/models.json" with { type: "json" };
import { decodeTableCells, populateTable } from "../src/engine/tables.js";
import { layoutRegions } from "../src/engine/layout.js";

test("CTC decoder collapses repeats, keeps repeats separated by blank, and ignores blank", () => {
  const result = decodeCtc(
    new Float32Array([
      Math.log(0.05), Math.log(0.9), Math.log(0.05),
      Math.log(0.005), Math.log(0.99), Math.log(0.005),
      Math.log(0.8), Math.log(0.1), Math.log(0.1),
      Math.log(0.01), Math.log(0.98), Math.log(0.01),
    ]),
    4,
    3,
    ["ا", "ب"],
  );
  assert.equal(result.text, "اا");
  assert.ok(Math.abs(result.confidence - 0.985) < 1e-6);
});

test("mixed-script visual output reconstructs Latin and digit runs in logical reading order", () => {
  assert.equal(logicalFromVisual("ABC 123 ابحرم"), "مرحبا 123 ABC");
  assert.equal(logicalFromVisual("١٢٥"), "١٢٥");
  assert.equal(logicalFromVisual("١٢٥ مقر"), "رقم ١٢٥");
});

test("document export preserves page boundaries, reading order and Arabic text", () => {
  const document = {
    pages: [
      { pageNumber: 1, lines: [{ text: "بِسْمِ اللَّهِ", box: [0, 0, 10, 10], confidence: 0.98 }] },
      { pageNumber: 2, lines: [{ text: "English ١٢٣", box: [0, 0, 10, 10], confidence: 0.7 }] },
    ],
  };
  assert.equal(toPlainText(document), "بِسْمِ اللَّهِ\n\n--- Page 2 ---\nEnglish ١٢٣");
  assert.equal(toMarkdown(document), "بِسْمِ اللَّهِ\n\n---\n\nEnglish ١٢٣");
});

test("benchmark opens the inspector before waiting for captured images", async () => {
  const benchmark = await readFile(new URL("../scripts/browser_benchmark.mjs", import.meta.url), "utf8");
  assert.ok(benchmark.indexOf('locator("#pipeline-inspector summary").click()') <
    benchmark.indexOf('locator("#inspect-images img").first().waitFor'));
});

test("upstream book rendering receives pages together and restores cropped assets", async () => {
  const bridge = await readFile(new URL("../public/upstream/bridge.py", import.meta.url), "utf8");
  const runtime = await readFile(new URL("../src/engine/upstream.js", import.meta.url), "utf8");
  assert.match(bridge, /Page\.from_dict\(page\) for page in json\.loads\(payload\)/);
  assert.match(runtime, /render\(JSON\.stringify\(resolved\.map\(\(\{ page \}\) => page\)\)/);
  assert.match(runtime, /pageAssets/);
  assert.doesNotMatch(runtime, /Promise\.all\(pages\.map\(async/);
});

test("native source bridge preserves separate pages while rendering the official Markdown blocks", async () => {
  const bridge = await readFile(new URL("../public/upstream/bridge.py", import.meta.url), "utf8");
  assert.match(bridge, /fix_book\(pages\)/);
  assert.match(bridge, /renderer\.render\(pages\)/);
  assert.match(bridge, /for assets in assets_by_page/);
  assert.match(bridge, /Page\.from_dict/);
});

test("couplet and Waraqa source assets are provisioned as pinned local dependencies", async () => {
  const runtime = await readFile(new URL("../src/engine/upstream.js", import.meta.url), "utf8");
  const prepare = await readFile(new URL("../scripts/prepare-upstream.mjs", import.meta.url), "utf8");
  assert.match(runtime, /digest\(.*SHA-256|SHA-256/);
  assert.match(runtime, /coupletsModel = couplets\.href/);
  assert.match(prepare, /book_couplets\.onnx/);
  assert.match(prepare, /entry\.sha256/);
});

test("Markdown export renders detected table rows as a pipe table", () => {
  const document = {
    pages: [{
      pageNumber: 1,
      lines: [{ text: "النتائج", role: "title", order: 0 }],
      tables: [{ order: 0, rows: [["الاسم", "العدد"], ["علي", "٣"], ["هند", "٥"]] }],
    }],
  };
  assert.equal(toMarkdown(document), [
    "# النتائج",
    "",
    "| الاسم | العدد |",
    "| --- | --- |",
    "| علي | ٣ |",
    "| هند | ٥ |",
  ].join("\n"));
});

test("SLANet quadrilaterals and tokens populate right-to-left table columns", () => {
  const sequence = [0, 5, 48, 48, 6, 49];
  const logits = new Float32Array(sequence.length * 50);
  sequence.forEach((token, step) => { logits[step * 50 + token] = 1; });
  const boxes = new Float32Array(sequence.length * 8);
  boxes.set([0, 0, 0.5, 0, 0.5, 0.5, 0, 0.5], 16);
  boxes.set([0.5, 0, 1, 0, 1, 0.5, 0.5, 0.5], 24);
  const cells = decodeTableCells(logits, boxes, 100, 10, 20);
  assert.deepEqual(cells.map(({ box }) => box), [[10, 20, 60, 70], [60, 20, 110, 70]]);
  assert.deepEqual(populateTable(cells, [
    { box: [17, 30, 40, 45], text: "يسار" },
    { box: [67, 30, 90, 45], text: "يمين" },
  ]).rows, [["يمين", "يسار"]]);
});

test("RT-DETR ranks all query/class scores and preserves out-of-page geometry", () => {
  const regions = layoutRegions(
    Float32Array.of(4, 3, 2, 1), Float32Array.of(0, 0.5, 0.5, 0.5, 0.5, 0.5, 1, 1),
    ["text", "table"], 100, 200,
  );
  assert.deepEqual(regions.map(({ label, box }) => [label, box]), [
    ["text", [-25, 50, 25, 150]], ["table", [-25, 50, 25, 150]],
  ]);
});

test("Markdown export preserves recognized table cell content and valid columns", () => {
  const document = {
    pages: [{
      lines: [],
      tables: [{
        cells: [
          { box: [0, 0, 40, 10], text: "A" },
          { box: [40, 0, 80, 10], text: "B" },
          { box: [0, 12, 40, 22], text: "1" },
          { box: [40, 12, 80, 22], text: "2" },
        ],
      }],
    }],
  };
  assert.equal(toMarkdown(document), [
    "| A | B |",
    "| --- | --- |",
    "| 1 | 2 |",
  ].join("\n"));
});

test("full pipeline model manifest retains the recognizer, detector, layout and table models", () => {
  assert.deepEqual(Object.keys(manifest.recognizers).sort(), ["v1", "v1-int8"]);
  assert.deepEqual(Object.keys(manifest.documentModels).sort(), ["couplets", "layout", "lines", "tables"]);
  for (const model of [...Object.values(manifest.recognizers), ...Object.values(manifest.documentModels)]) {
    assert.match(model.sha256, /^[a-f0-9]{64}$/);
    assert.match(model.url, /^https:\/\/huggingface\.co\/ieasybooks-org\/waraqa\//);
  }
});

test("markdown preview strips executable markup and scripts", () => {
  const html = renderPreview("# عنوان\n\n<script>alert(1)</script>\n\n[bad](javascript:alert(1))");
  assert.equal(html.includes("<script"), false);
  assert.equal(html.includes("javascript:"), false);
  assert.match(html, /عنوان/);
});
