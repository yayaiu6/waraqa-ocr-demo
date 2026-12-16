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
