const stages = ["initialization", "preprocess", "detection", "recognition", "layout", "reconstruction", "render"];

export function resolvePipelineStage(stage, phase) {
  if (!stage) return null;
  if (stage.startsWith("initializing") || stage.startsWith("model:") || stage === "loading-model" || stage === "model-ready") return "initialization";
  if (stage.startsWith("dbnet") || stage.startsWith("lines:detected")) return "detection";
  if (stage.startsWith("reader") || stage.startsWith("recognition:preprocess") || stage.startsWith("lines:recognized")) return "recognition";
  if (stage.startsWith("layout")) return "layout";
  if (stage.startsWith("reconstruction") || stage.startsWith("upstream:couplets") || stage.startsWith("upstream:tables")) return "reconstruction";
  if (stage.startsWith("render") || stage.startsWith("document:render")) return "render";
  if (stage === "request:failed") return null;
  if (stage.startsWith("page:") || stage.startsWith("raster:") || stage.startsWith("bitmap:")) return "preprocess";
  if (phase === "preprocess") return "preprocess";
  if (stage.startsWith("message:recognizePage")) return null;
  return null;
}

export function completedPipelineStages(events, done = false) {
  if (done) return [...stages];
  const completed = new Set();
  for (const event of events) {
    const { stage } = event;
    if (stage === "model-ready" || stage?.startsWith("model:loaded:") || stage?.startsWith("model:reused:")) completed.add("initialization");
    if (stage === "dbnet:postprocess:complete" || stage?.startsWith("lines:detected:") || stage === "dbnet:fallback") {
      completed.add("preprocess");
      completed.add("detection");
    }
    if (stage === "reader:postprocess:complete" || stage?.startsWith("lines:recognized:")) completed.add("recognition");
    if (stage === "layout:complete" || stage === "layout:regions:complete" || (stage?.startsWith("layout:regions:") && !stage.endsWith(":start"))) completed.add("layout");
    if (stage === "reconstruction:complete") completed.add("reconstruction");
    if (stage === "document:render:complete") completed.add("render");
    if (stage === "document:render:fallback") completed.add("render");
    if (stage === "message:recognizePage:complete") {
      for (const completedStage of stages.filter((item) => item !== "render")) completed.add(completedStage);
    }
  }
  return stages.filter((stage) => completed.has(stage));
}

export function stageDurations(events, now = performance.now()) {
  const starts = new Map();
  const finished = new Map();
  const allGroups = events.map((event) => resolvePipelineStage(event.stage, event.phase));
  for (const [index, event] of events.entries()) {
    const group = resolvePipelineStage(event.stage, event.phase);
    if (!group || !Number.isFinite(event.at)) continue;
    if (!starts.has(group)) starts.set(group, event.at);
    const lastInGroup = !allGroups.slice(index + 1).includes(group);
    if (lastInGroup) {
      const nextIndex = allGroups.findIndex((next, nextIndex) => nextIndex > index && next !== null && next !== group);
      const nextEvent = nextIndex >= 0 ? events[nextIndex] : undefined;
      const isTerminal = /complete|recognized|detected|regions:|ready$|fallback$/.test(event.stage);
      const end = isTerminal ? event.at : nextEvent?.at ?? now;
      finished.set(group, Math.max(0, end - starts.get(group)));
    }
  }
  return Object.fromEntries([...starts].map(([group, start]) => [
    group, finished.get(group) ?? Math.max(0, now - start),
  ]));
}
