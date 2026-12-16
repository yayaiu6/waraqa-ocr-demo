import test from "node:test";
import assert from "node:assert/strict";
import { completedPipelineStages, resolvePipelineStage } from "../src/engine/pipeline.js";

test("pipeline labels map real model and worker events to their actual phases", () => {
  assert.equal(resolvePipelineStage("model:loading", "initialization"), "initialization");
  assert.equal(resolvePipelineStage("raster:2500x3300", "preprocess"), "preprocess");
  assert.equal(resolvePipelineStage("dbnet:inference:start", "inference"), "detection");
  assert.equal(resolvePipelineStage("reader:preprocess:batch:8", "preprocess"), "recognition");
  assert.equal(resolvePipelineStage("layout:inference:start", "inference"), "layout");
  assert.equal(resolvePipelineStage("upstream:couplets:start", "inference"), "reconstruction");
  assert.equal(resolvePipelineStage("document:render:start", "render"), "render");
});

test("only explicit completion events mark pipeline stages complete", () => {
  const events = [
    { stage: "model-ready" },
    { stage: "dbnet:inference:start" },
    { stage: "lines:detected:14" },
    { stage: "reader:inference:start" },
  ];
  assert.deepEqual(completedPipelineStages(events), ["initialization", "preprocess", "detection"]);
});

test("completed workflow shows all stages complete only when the engine reports document completion", () => {
  assert.deepEqual(completedPipelineStages([], true), [
    "initialization", "preprocess", "detection", "recognition", "layout", "reconstruction", "render",
  ]);
  assert.deepEqual(completedPipelineStages([{ stage: "document:render:start" }]), []);
});
