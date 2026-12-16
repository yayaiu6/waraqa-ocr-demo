import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("engine forwards actual worker lifecycle events once in every Vite mode", async () => {
  const source = await readFile(new URL("../src/engine/ocr.js", import.meta.url), "utf8");
  assert.match(source, /data\.type === "status"[\s\S]*?this\.onEvent\?\.\(data\)/);
  assert.doesNotMatch(source, /MODE === "benchmark"[\s\S]{0,100}benchmark-stage/);
  assert.doesNotMatch(source, /this\.onEvent\?\.\(\{ \.\.\.data, type: "benchmark-stage" \}\)/);
});

test("worker lifecycle metrics distinguish loaded, reused, and released sessions", async () => {
  const worker = await readFile(new URL("../src/engine/worker.js", import.meta.url), "utf8");
  assert.match(worker, /stage\(`model:loaded:\$\{name\}`/);
  assert.match(worker, /stage\(`model:released:\$\{name\}`/);
});

test("table and layout sessions are persistent worker resources, not per-page sessions", async () => {
  const worker = await readFile(new URL("../src/engine/worker.js", import.meta.url), "utf8");
  assert.match(worker, /if \(!tableSession\) \{\s*tableSession = await loadSession\("tables"/);
  assert.match(worker, /if \(!layoutSession\) layoutSession = await loadSession\("layout"/);
  assert.doesNotMatch(worker, /await releaseSession\("tables", tableSession\)/);
  assert.doesNotMatch(worker, /await releaseSession\("layout", activeLayoutSession\)/);
});

test("worker result metrics contain the same real events posted live during that request", async () => {
  const worker = await readFile(new URL("../src/engine/worker.js", import.meta.url), "utf8");
  assert.match(worker, /requestEvents\?\.push\(event\)/);
  assert.match(worker, /stageEvents: requestEvents/);
  assert.ok(worker.indexOf('stage(`message:${data.type}:complete`') < worker.indexOf("stageEvents: requestEvents"));
});

test("page recognition attaches lifecycle metrics to the returned page result and transfers image assets", async () => {
  const worker = await readFile(new URL("../src/engine/worker.js", import.meta.url), "utf8");
  const ocr = await readFile(new URL("../src/engine/ocr.js", import.meta.url), "utf8");
  const main = await readFile(new URL("../src/main.js", import.meta.url), "utf8");
  assert.match(worker, /const results = data\.type === "recognizePage"[\s\S]*?await recognizeDocumentPage/);
  assert.match(worker, /results\.metrics/);
  assert.match(worker, /post\("result", \{ results, version: modelVersion/);
  assert.match(ocr, /postMessage\(\{ type: requestType, \.\.\.data \}, transfer\)/);
  assert.match(main, /page\.layout = result\.results\.layout/);
  assert.match(main, /imageAssets: page\.reconstruction\.imageAssets/);
  assert.match(worker, /order: pageRecord\.order \?\? \[\], imageAssets/);
});
