import test from "node:test";
import assert from "node:assert/strict";
import { parsePageRange } from "../src/engine/ingest.js";

test("page range parses and de-duplicates selected ranges in page order", () => {
  assert.deepEqual(parsePageRange("1-3, 2, 6", 8), [1, 2, 3, 6]);
});

test("page range rejects reversed and out-of-document selections", () => {
  assert.throws(() => parsePageRange("5-2", 8), /between 1 and 8/);
  assert.throws(() => parsePageRange("1-9", 8), /between 1 and 8/);
});
