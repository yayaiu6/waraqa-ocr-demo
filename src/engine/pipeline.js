const stages = ["initialization", "preprocess", "detection", "recognition", "layout", "reconstruction", "render"];

export function resolvePipelineStage(stage, phase) {
  if (!stage) return null;
  if (stage.startsWith("initializing") || stage.startsWith("model:") || stage === "loading-model" || stage === "model-ready") return "initialization";
  if (stage.startsWith("dbnet") || stage.startsWith("lines:detected")) return "detection";
  if (stage.startsWith("reader") || stage.startsWith("lines:recognized")) return "recognition";
  if (stage.startsWith("layout")) return "layout";
  if (stage.startsWith("reconstruction") || stage.startsWith("upstream:couplets") || stage.startsWith("upstream:tables")) return "reconstruction";
  if (stage.startsWith("render") || stage.startsWith("document:render")) return "render";
  if (stage.startsWith("page:") || stage.startsWith("raster:") || stage.startsWith("bitmap:")) return "preprocess";
  if (phase === "preprocess") return "preprocess";
  return null;
}

export function completedPipelineStages(events, done = false) {
  if (done) return [...stages];
  const completed = new Set();
  for (const event of events) {
    const { stage } = event;
    if (stage === "model-ready" || stage?.startsWith("model:loaded:") || stage?.startsWith("model:reused:")) completed.add("initialization");
    if (stage === "dbnet:postprocess:complete" || stage?.startsWith("lines:detected:")) {
      completed.add("preprocess");
      completed.add("detection");
    }
    if (stage === "reader:postprocess:complete" || stage?.startsWith("lines:recognized:")) completed.add("recognition");
    if (stage === "layout:complete" || stage?.startsWith("layout:regions:")) completed.add("layout");
    if (stage === "reconstruction:complete") completed.add("reconstruction");
    if (stage === "document:render:complete") completed.add("render");
  }
  return stages.filter((stage) => completed.has(stage));
}
