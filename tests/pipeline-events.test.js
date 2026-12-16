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
