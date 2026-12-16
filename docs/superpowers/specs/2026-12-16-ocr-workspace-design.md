# OCR workspace and pipeline visibility design

## Intent

Make Waraqa's normal browser application understandable and inspectable during
its slowest workflows, while improving latency based on measured UI-run
profiles. The browser WASM implementation and official Waraqa/upstream behavior
remain the product and source of truth.

## Goals

- Reproduce and profile document processing through the normal application UI.
- Show the selected model, actual active stage, completed and pending stages,
  elapsed stage time, document progress, and model initialization distinctly.
- Separate preprocessing, inference, postprocessing, and reconstruction using
  actual engine events and measured elapsed times; never synthesize progress.
- Make page detections, layout regions, table cells, reading order, recognition
  crops/model inputs, intermediate results, and final output straightforward to
  inspect.
- Verify model-session persistence/reuse across pages and repeated UI runs.
- Optimize measured latency, CPU, and memory without changing official models or
  reducing accuracy.
- Complete remaining upstream parity requirements with regression evidence.

## Non-goals and anti-goals

- Do not infer application failure from the automated benchmark's page closure.
- Do not add a backend, uploads, analytics, alternate recognizers, persistent
  document storage, or broad diagnostic collection.
- Do not simulate progress, omit official stages, change model inputs, or trade
  accuracy/functionality for speed without parity and accuracy evidence.

## Constraints

- Keep the existing Vite UI, worker, ONNX Runtime Web, local models, and
  lazy-loaded browser sessions.
- Preserve the approved DBNet → recognition preprocessing → couplets →
  reading order → reconstruction/export → inspection/comparison → real-corpus
  qualification order.
- Instrument actual worker events and use ordinary browser profiling for the
  normal user workflow. Automated tests are supporting verification.

## Approaches

1. **Persistent pipeline side panel (recommended):** retain the document and
   output as the primary workspace, with a continuously visible pipeline panel
   listing real stage state and elapsed times, plus inspection controls. This
   best addresses the difficulty of understanding a long run without hiding
   the actual work.
2. **Compact progress strip with on-demand inspector:** less screen usage, but
   makes stages and intermediate artifacts harder to follow during long runs.
3. **Separate diagnostics screen:** isolates detail from the workflow but adds
   navigation and makes profiling less discoverable; not chosen for the
   user-facing primary deliverable.

The persistent panel is the proposed direction based on the user's request.

## Proposed design

- Model worker stages as named lifecycle groups: initialization; page raster and
  grayscale preprocessing; DBNet inference and detection postprocessing;
  recognition input preparation, reader inference, and decoding; layout
  preprocessing/inference/postprocessing; official couplet/layout reading-order
  reconstruction; and book rendering/export preparation.
- Each event records a monotonic timestamp, page number, model/session name,
  event phase, and relevant counts/shapes where available. The UI derives
  pending/completed/active state and elapsed durations from these real events.
- Display model initialization separately from per-page recognition. Surface
  whether a model was newly loaded or reused, with session lifecycle counts.
- Keep inspection capture opt-in where it is memory-intensive. When enabled,
  provide page overlay layers and per-line crops/model inputs/tensors alongside
  detections, reading order, postprocessed results, and reconstruction artifacts.
- Profile normal UI runs first, recording cold and warm runs, stage durations,
  model session load/release counts, CPU, and memory. Optimize only measured
  bottlenecks, then compare output parity and accuracy against upstream fixtures
  and the real corpus.
- Improve the workspace visual hierarchy and responsiveness around document
  navigation, processing controls, stage visibility, inspection, and export;
  retain keyboard and accessible controls.

## Validation

- Manually exercise a representative image/PDF in normal Chrome via the UI,
  including cold and warm runs and multiple pages.
- Confirm displayed stage transitions/timings correspond to worker events and
  session reuse is observable across pages/runs.
- Inspect each available layer and intermediate artifact and verify output
  exports.
- Run upstream-backed regression tests, full unit tests, build, real-input
  qualification, and matched performance measurements after implementation.

## Open implementation calls

- Keep tensor dumps opt-in; expose lightweight image/crop inspection without
  requiring tensor capture.
- Treat failed benchmark-harness runs as supporting evidence only, not an
  application correctness gate.
