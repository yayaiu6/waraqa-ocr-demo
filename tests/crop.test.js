import test from "node:test";
import assert from "node:assert/strict";
import { lineCrop } from "../src/engine/crop.js";

test("line crop matches Waraqa 0.1.2 with an overlapping upper neighbor", () => {
  const gray = Uint8Array.from({ length: 120 }, (_, index) => index);
  const box = [2, 4, 8, 10];
  const crop = lineCrop(gray, 10, 12, box, [[2, 1, 8, 5], box]);
  assert.equal(crop.width, 10);
  assert.equal(crop.height, 8);
  assert.deepEqual(crop.data, Uint8Array.from([
    ...Array(10).fill(102),
    ...gray.slice(40, 110),
  ]));
});

test("line crop pads the complete training margin with the crop's 90th percentile", () => {
  const gray = new Uint8Array(20 * 30).fill(240);
  const box = [8, 8, 22, 12];
  for (let y = 7; y < 13; y += 1) {
    for (let x = 7; x < 23; x += 1) gray[y * 30 + x] = 20;
  }
  const crop = lineCrop(gray, 30, 20, box, [box]);
  assert.deepEqual([crop.width, crop.height], [16, 6]);
  assert.equal(crop.data[0], 20);
});

test("line crop separates neighbors by center-y rather than edge sums", () => {
  const gray = new Uint8Array(30 * 12).fill(255);
  const box = [2, 10, 10, 14];
  const upper = [2, 0, 10, 5];
  const lower = [2, 18, 10, 23];
  const crop = lineCrop(gray, 12, 30, box, [box, upper, lower]);
  // Waraqa's two center-selected limits leave the line's un-clipped 8% margins.
  assert.deepEqual([crop.width, crop.height], [10, 6]);
});

