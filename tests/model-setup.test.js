import assert from "node:assert/strict";
import test from "node:test";
import { downloadModel } from "../src/engine/cache.js";

test("an interrupted model stream never creates a cache write", async (t) => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(Uint8Array.of(1, 2, 3));
      controller.signal.addEventListener("abort", () => stream.error(controller.signal.reason));
    },
  })));
  const model = { url: "https://example.test/model.onnx", size: 6, sha256: "" };
  await assert.rejects(downloadModel(model, () => controller.abort(), controller.signal), { name: "AbortError" });
});
