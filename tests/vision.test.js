import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { dbnetPolygons, recognitionInput, vision } from "../src/engine/vision.js";

test("DBNet polygon matches upstream contour scoring, unclip and size mapping", async () => {
  const cv = await vision();
  const map = new Float32Array(32 * 48);
  for (let y = 8; y < 16; y += 1) map.fill(0.9, y * 48 + 10, y * 48 + 34);
  map.fill(0.4, 23 * 48 + 3, 23 * 48 + 11);
  const detections = dbnetPolygons(cv, map, 48, 32, {
    width: 96, height: 64, transformedWidth: 96, transformedHeight: 64, margin: 0, sx: 1, sy: 1,
  });
  assert.deepEqual(detections.map(({ polygon }) => polygon), [[[12, 8], [74, 8], [74, 38], [12, 38]]]);
});

test("recognition preprocessing stays within one 8-bit level of the Python tensor", async () => {
  const cv = await vision();
  // Waraqa 0.1.2 preprocess(a, crop=False), with the exact pixels below.
  const native = await readFile(new URL("./fixtures/native-line.f32", import.meta.url));
  const gray = Uint8Array.from({ length: 18 * 41 }, (_, i) =>
    (90 + (i % 41) * 4 + (Math.floor(i / 41) % 5) * 8) % 256);
  const { output, width, height } = recognitionInput(cv, gray, 41, 18);
  assert.deepEqual([height, width], [64, 146]);
  assert.equal(output.byteLength, native.length);
  let total = 0;
  for (let i = 0; i < output.length; i += 1) {
    const error = Math.abs(output[i] - native.readFloatLE(i * 4));
    assert.ok(error <= 1 / 255 + 1e-7, `pixel ${i} exceeds one gray level`);
    total += error;
  }
  assert.ok(total / output.length < 0.00021);
});
