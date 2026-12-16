# Full Waraqa Pipeline and Baseline Plan

> **For agentic workers:** execute inline with TDD. Each task is testable independently. This source directory is not a Git repository; do not create Git history as part of execution.

**Goal:** Run all official Waraqa OCR, layout, line-detection, and table models locally in browser WASM by default, and compare it reproducibly against the official Python pipeline.

**Architecture:** Keep the Vite app and a single inference worker, with lazy per-model session creation, persistent verified model caches, and page-at-a-time stages. Benchmark a fixed labeled corpus through official Python and browser paths, recording per-stage/end-to-end latency, CPU, memory, CER/WER, layout and table metrics.

**Tech Stack:** JavaScript, Vite, ONNX Runtime Web WASM/SIMD, Python reference tooling, browser Chromium.

**Spec:** `docs/superpowers/specs/2026-12-15-full-waraqa-pipeline-design.md`

**Workspace note:** The supplied app folder has no `.git` repository. Execute in place, preserve user files, and do not create a repository or commit history as an unrelated side effect.

## Global Constraints
- Full pipeline is enabled by default, including the large layout model.
- No server inference, document uploads, analytics, or persistent document storage.
- All official model downloads are SHA-256 verified and locally cached.
- No unverified recognizer fallback or fabricated performance/accuracy claims.
- Processing must remain incremental, cancellable, and responsive.

## Review Focus
- Model unavailable/corrupt/offline: surface stage-specific retry/error without losing document.
- Large pages or long PDFs: process incrementally without unbounded page/image/tensor retention; test multi-page cancellation.
- Layout misses or overlaps regions: preserve all recognized lines and deterministic reading order; test overlapping/RTL regions.
- Table output empty/invalid or recognized cells mismatch: retain structured geometry and report partial extraction, test empty and ragged rows.
- Worker or WASM path fails under subpath deployment: test built app at non-root base and verify both runtime assets load.

---

### Task 1: Official Python baseline and fixture

**Files:**
- Modify: `scripts/reference_inference.py`
- Create: `scripts/benchmark.py`
- Create: `tests/fixtures/benchmark/` (small documented pages, ground-truth text/layout/table annotations)
- Create: `benchmarks/README.md`

**Interfaces:**
- Produce JSONL records containing corpus id, per-model and total wall time, CPU time/utilization, peak RSS, output text, line/layout/table structures, and environment/model hashes.

- [ ] Add a test that scores CER/WER and layout/table geometry matching (IoU-based matching).
- [ ] Run the test and verify expected scores and empty-reference edge cases.
- [ ] Implement benchmark runner using the official preprocessing/inference pipeline and fixed fixture ordering/seeds.
- [ ] Run baseline on this machine; persist raw outputs and environment details. If the official Python pipeline or required packages are unavailable, record that blocker and do not synthesize a baseline.
- [ ] Run Python tests and baseline smoke command.

### Task 2: Model contracts and browser stage parity

**Files:**
- Modify: `src/engine/worker.js`
- Create: `src/engine/layout.js`
- Create: `src/engine/tables.js`
- Test: `tests/engine.test.js`

**Interfaces:**
- `detectLayout(image, session) -> regions`
- `recognizeTable(image, region, session) -> { rows, cells, html }`
- Worker page result: `{ lines, layout, tables, metrics }`

- [ ] Add failing tests for the inspected official graph contracts: layout labels/box mapping; SLANet output tensors `[dynamic,dynamic,8]` and `[dynamic,dynamic,50]`; HTML token and cell decoding.
- [ ] Verify RED.
- [ ] Implement preprocessors and output decoders to match the official Waraqa Python path, using model metadata and reference scripts rather than heuristic assumptions.
- [ ] Implement DBNet postprocessing and line-box coordinate transforms matching reference behavior.
- [ ] Verify GREEN and run the full JS suite.
- [ ] Run each official model in browser against the corresponding fixture; save stage timings, output tensors’ shapes, and decoded artifacts.

### Task 3: Full default workflow and structured export

**Files:**
- Modify: `src/main.js`, `src/engine/document.js`, `src/engine/export.js`, `src/engine/ocr.js`
- Test: `tests/engine.test.js`

**Interfaces:**
- Default page workflow loads/uses layout and tables where detected, then Waraqa line recognition.
- Markdown orders semantic blocks and emits tables; JSON preserves raw geometry and scores.

- [ ] Add failing tests for layout ordering, table-region routing, Markdown tables, JSON structure, cancellation, and per-page incremental updates.
- [ ] Verify RED.
- [ ] Implement deterministic complete pipeline, page progress, clear stage labeling, cancellation and error recovery without silent feature loss.
- [ ] Verify GREEN.
- [ ] Browser walkthrough: upload labeled document → all five official models → structured editor/Markdown/JSON → Markdown, JSON, and CSV exports.

### Task 4: Resource tuning and cross-runtime comparison

**Files:**
- Modify: `src/engine/worker.js`, `src/engine/cache.js`, `vite.config.js`
- Create: `benchmarks/browser-runner.js`
- Modify: `benchmarks/README.md`

**Interfaces:**
- Browser benchmark emits the same schema as Python, with browser/runtime/device metadata and per-stage timings.

- [ ] Add tests for session reuse, verified persistent model cache and bounded page scheduling.
- [ ] Benchmark WASM thread count 1 and 2, plus page concurrency 1 and 2, on the same pages/hardware; do not run models concurrently within a page unless measurements justify it.
- [ ] Record end-to-end/per-model latency, process CPU time/utilization, peak memory (or explicitly note browser instrumentation limits), CER/WER, layout IoU and table cell/structure accuracy.
- [ ] Select settings by best balanced observed result; record tradeoffs and any accuracy differences. Keep all model stages enabled by default.
- [ ] Run full test/build suite and fresh visual browser smoke plus full corpus integration run; report unsupported measurements and remaining defects.

