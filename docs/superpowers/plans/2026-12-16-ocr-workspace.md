# OCR Workspace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Improve Waraqa's browser OCR workflow with accurate stage visibility, useful inspection, measured latency/memory improvements, polished responsive UX, and qualified upstream parity.

**Architecture:** Keep Vite/JavaScript, the existing UI, worker, ONNX Runtime Web, and official local models. Add typed-by-convention worker events with monotonic timing and session lifecycle metadata, render stage state from those real events, and present them in the persistent pipeline panel. Profile the normal browser workflow before changing inference behavior; expose intermediate results in the existing inspector with opt-in tensor capture.

**Tech Stack:** Vite, vanilla JavaScript/CSS, Web Workers, ONNX Runtime Web WASM, Playwright/browser tooling, Node test runner, Python-backed upstream fixtures.

**Spec:** `docs/superpowers/specs/2026-12-16-ocr-workspace-design.md`

## Global Constraints

- Keep the existing Vite UI, worker, ONNX Runtime Web, local models, and lazy-loaded browser sessions.
- Preserve DBNet → recognition preprocessing → couplets → reading order → reconstruction/export → inspection/comparison → real-corpus qualification.
- Do not simulate progress, omit official stages, change model inputs, or trade accuracy/functionality for speed without parity and accuracy evidence.
- Do not add backend inference, uploads, analytics, alternate recognizers, persistent document storage, or broad diagnostic collection.
- Treat automated benchmark failures as supporting evidence only, not application correctness evidence.
- Capture tensors only when explicitly requested; keep lightweight image/crop inspection available without tensor capture.

## Review Focus

- Large multi-page PDF rendering followed by recognition must not report completion before actual page/model work completes. Test the UI with multi-page input and validate counts/stage events.
- A page with no lines or no detected table must still progress through actual downstream stages and leave no misleading active status. Test empty/degenerate fixtures.
- Repeated pages and repeated runs must reuse eligible sessions and report actual load/release counts. Test worker lifecycle metrics across warm UI runs.
- Inspection captures can materially increase memory; test capture-off and capture-on workflows and verify tensors remain opt-in.
- Mobile, narrow, zoomed, and RTL layouts must keep processing controls, stage status, and results operable. Verify real-browser viewport/keyboard/zoom behavior.

---

### Task 1: Establish user-facing normal-browser baseline and profile

**Files:**
- Create: `benchmarks/ui-qualification/README.md`
- Create: `benchmarks/ui-qualification/normal-ui-profile.jsonl`
- Inspect only: `src/main.js`, `src/engine/worker.js`, `src/engine/ocr.js`, current tests and qualification checklist

**Interfaces:**
- Consumes: existing normal UI and local models.
- Produces: reproducible normal-browser steps and cold/warm timing observations, without treating the benchmark harness as the product.

- [ ] **Step 1: Document a normal UI run protocol**

Record the exact local serving command, browser/version, input asset identity/dimensions, model variant, inspection setting, and cold/warm/multi-page workflow. No private document contents should be added to tracked artifacts.

- [ ] **Step 2: Capture real baseline states**

Use existing browser tooling to capture empty workspace, loaded document, active processing, completed results, and inspector states at agreed desktop/mobile sizes. Record theme and viewport in a neutral manifest. Use only synthetic/public qualification inputs.

- [ ] **Step 3: Profile the actual run**

Run the same document cold and warm through the UI. Record observed total time, existing worker stage timings, model initialization timings, `lifecycle` metrics, CPU and browser memory where available. Mark unavailable metrics rather than inventing them.

- [ ] **Step 4: Verify protocol completeness**

Check baseline assets and JSONL against the README; preserve captures/evidence outside version control where possible.

---

### Task 2: Make worker stages explicit and lifecycle reuse measurable

**Files:**
- Modify: `src/engine/worker.js`
- Modify: `src/engine/ocr.js`
- Test: `tests/worker-events.test.js` or a focused worker harness test

**Interfaces:**
- Consumes: existing `post(type, data)`, `stage(name)`, `loadSession`, `runModel`, and worker `lifecycle`.
- Produces: consistent `status` events carrying `stage`, `phase`, `at` (`performance.now()`), page number, model/session identifier, and counts/shapes where known; completed timing summaries in recognition result metrics.

- [ ] **Step 1: Add tests for ordered stage event payloads**

Assert that a representative page emits initialization, preprocess, inference, postprocess, reconstruction, and completion events with monotonic timestamps and page/model context. Assert that event payloads contain no pixel or document contents.

- [ ] **Step 2: Run the focused tests and verify they fail**

Run: `node --test tests/worker-events.test.js`
Expected: failures for missing explicit phase/context/timing fields.

- [ ] **Step 3: Emit actual stage boundaries**

In `src/engine/worker.js`, make stage emission accept exact metadata (`stage(name, detail = {})`) and call it at existing real boundaries. Add elapsed durations around preprocess/postprocess blocks where currently only aggregate page metrics exist. Do not add synthetic percentages.

- [ ] **Step 4: Forward raw stage events once**

In `src/engine/ocr.js`, keep a single raw-event forwarding path for `status`; remove duplicate benchmark-only aliases. Ensure the app consumes the same event stream in development, preview, and production modes.

- [ ] **Step 5: Fix verified session churn narrowly**

Retain layout/table sessions in worker scope, lazily instantiate each official model once per worker, and release them only when worker closes or explicitly changes model policy. Preserve table preprocessing and graph options exactly. Add lifecycle counts for created/reused/released sessions and distinguish loaded vs reused events.

- [ ] **Step 6: Run focused and full tests**

Run `node --test tests/worker-events.test.js` and `npm test`; expect all tests to pass and lifecycle tests to prove warm reuse.

---

### Task 3: Add persistent real-time pipeline panel

**Files:**
- Modify: `src/main.js`
- Modify: `src/styles.css`
- Test: `tests/pipeline-view.test.js` (DOM/event reducer tests)

**Interfaces:**
- Consumes: worker `status` events from Task 2 and selected recognizer metadata from `src/engine/models.json`.
- Produces: UI stage state with pending/active/completed/failed states, actual model, elapsed times, page progress, and model-init status.

- [ ] **Step 1: Test stage-state derivation**

Assert mapping of ordered worker events to pending/active/completed states, duration calculation from event timestamps, model-loaded/reused state, and failure/cancel handling. Ensure absent events remain pending rather than appearing complete.

- [ ] **Step 2: Verify focused tests fail**

Run: `node --test tests/pipeline-view.test.js`
Expected: missing event reducer/state implementation.

- [ ] **Step 3: Add semantic pipeline panel markup**

In `src/main.js`, add a persistent panel with model status, page progress, elapsed current/total time, ordered named phases, completed and pending labels, and disclosure for detailed events. Use `aria-live="polite"` for concise current-stage updates and avoid announcing every timer tick.

- [ ] **Step 4: Render actual event-driven state**

Build the panel from worker messages only. Use `performance.now()` timestamps and a one-second presentation clock solely to display elapsed time while a real stage is active; do not advance stage completion or progress absent engine events. Show “waiting” when no event has arrived.

- [ ] **Step 5: Run focused UI tests and build**

Run `node --test tests/pipeline-view.test.js` and `npm run build`; expect semantic stage states and successful build.

---

### Task 4: Make intermediate OCR artifacts easy to inspect

**Files:**
- Modify: `src/main.js`
- Modify: `src/engine/worker.js`
- Modify: `src/styles.css`
- Test: `tests/inspection-view.test.js`

**Interfaces:**
- Consumes: per-page `lines`, `layout`, `tables`, `rejected`, `metrics`, `reconstruction`, existing optional crop/model-input/tensor blobs.
- Produces: panel views for detection overlays, selected line crop/input, recognition output, reading-order metadata, layout/table structure, reconstruction payload, and export preview.

- [ ] **Step 1: Test inspector section selection and empty states**

Assert that each artifact section renders the selected page's data, that clicking an overlay line selects the corresponding recognition item, and that missing opt-in captures have a clear explanation without throwing.

- [ ] **Step 2: Verify focused tests fail**

Run: `node --test tests/inspection-view.test.js`
Expected: missing or incomplete artifact navigation/data.

- [ ] **Step 3: Organize inspector into task-oriented sections**

Replace the long flat details region with tabs/sections for Page overlays, Lines & crops, Layout & tables, Reconstruction, and Metrics. Preserve toggles for layout, line polygons, table cells, and reading order. Add score/role/order captions and original-vs-model-input image labels.

- [ ] **Step 4: Keep high-memory capture opt-in**

Retain the existing optional crop/model-input path and float32 tensor checkbox. Ensure image-based artifacts do not force tensor serialization. Surface when capture is disabled and how to enable it before processing.

- [ ] **Step 5: Verify export and inspection interactions**

Run focused tests and exercise overlay selection, keyboard selection, page switching, Markdown preview, and export controls in the browser.

---

### Task 5: Professional responsive workspace refinement

**Files:**
- Modify: `src/main.js`
- Modify: `src/styles.css`
- Create: `.hillclimb/<workspace>/brief.md`
- Create: `.hillclimb/<workspace>/compare-brief.md`
- Create outside source tree: baseline and round screenshot evidence with `manifest.json`

**Interfaces:**
- Consumes: approved design spec, Task 1 baseline, Tasks 3–4 event/inspection UI.
- Produces: polished desktop/tablet/mobile workspace for document, pipeline panel, model status, overlays/crops, results, and Markdown export.

- [ ] **Step 1: Prepare scope and criteria**

Use screen scope “Waraqa OCR document workspace” including empty/loaded/processing/completed/inspection states. Freeze four criteria: `workflow_clarity`, `information_hierarchy`, `inspection_usability`, `responsive_accessibility`. Exclude OCR accuracy and model performance from screenshot-only grading.

- [ ] **Step 2: Run authorized judge discovery**

After `delegate-skills` is installed/configured, run `node "<skill-dir>/scripts/council.mjs" judges`, inspect available lanes and their model providers/capabilities, and present eligible independent image-capable judges from distinct makers with call estimates. Do not send screenshots to any judge until external sharing is authorized.

- [ ] **Step 3: Capture and inspect baseline**

Capture normal app states at agreed viewports/themes; inspect every image for clipping, contrast, missing/incorrect states. Use public/synthetic content and immutable evidence folders.

- [ ] **Step 4: Run double-baseline council**

Score identical evidence as rounds `0` and `0b`, compute noise, and report baseline findings. If authorization or eligible judges are still unavailable, keep this step pending and continue engineering without fabricating evaluations.

- [ ] **Step 5: Make independently reversible visual improvements**

Only after the no-Git concern is resolved by authorization or a user-approved equivalent, isolate visual changes as reversible commits; capture each candidate and run blind compare with the same judge roster and rubric. Keep only strict-majority candidates with score drops no greater than baseline noise; revert losing changes. Pause after two consecutive losses and report.

- [ ] **Step 6: Inspect every changed view**

Capture and compare desktop, narrow mobile, active progress, inspection, and Markdown preview/export states before scoring candidates.

---

### Task 6: Normal-browser qualification, performance optimization, and upstream parity

**Files:**
- Modify as measured: `src/engine/worker.js`, `src/engine/vision.js`, relevant UI.
- Modify: `tests/*`, `benchmarks/qualification-checklist.md`
- Create/update: `benchmarks/waraqa-native-real.jsonl` only with approved public qualification samples.

**Interfaces:**
- Consumes: Tasks 1–4 stage/profile/session metrics and existing native/upstream fixtures.
- Produces: evidence-backed latency/CPU/memory change and completed parity/qualification record.

- [ ] **Step 1: Profile cold, warm, and multi-page normal UI workflows**

Use the actual browser UI. Separate model acquisition, session creation, raster/grayscale, DBNet, recognition preprocess/inference/decode, layout, reconstruction, and book render where actual timestamps allow. Record CPU and memory observations and the selected model/session reuse state.

- [ ] **Step 2: Identify dominant measured costs**

Compare stage totals and inference time; identify repeated allocations, model churn, and CPU-heavy transformations only where measured. Do not use the broken benchmark harness as proof of app failure.

- [ ] **Step 3: Add a regression test for each selected optimization**

For each measured bottleneck, add an upstream-backed or deterministic test that pins output, model inputs/options, lifecycle reuse, and accuracy-sensitive behavior before implementation.

- [ ] **Step 4: Implement one narrow optimization at a time**

Preserve exact official models, input dimensions/preprocessing, graph settings, OCR pipeline, and output semantics. Avoid full-resolution reductions or inference concurrency without evidence and accuracy comparison.

- [ ] **Step 5: Rerun full parity and real-corpus qualification**

Run `npm test`, `npm run build`, native/upstream fixture comparisons, multi-page UI workflow, inspection/export checks, and matched cold/warm/inference measurements. Update checklist with actual evidence and remaining gaps.

---

### Task 7: Final behavior/accessibility verification

**Files:**
- Modify: `benchmarks/qualification-checklist.md`
- Evidence: browser behavior notes and final real screenshots

**Interfaces:**
- Consumes: last visually accepted version and completed OCR implementation.
- Produces: verified keyboard, focus, resize, zoom, RTL, asynchronous, failure/retry, inspector, and export behavior.

- [ ] **Step 1: Verify keyboard and pointer operation**

Exercise focus order, focus-visible outlines, hover/activation, dialog or disclosure dismissal, page selection, overlay selection, and focus return.

- [ ] **Step 2: Verify responsive/RTL behavior**

Resize and zoom while processing and inspecting; check clipping, wrapping, scrolling, and Arabic RTL result editing at desktop and mobile sizes.

- [ ] **Step 3: Verify asynchronous states**

Exercise cold model load, warm reuse, cancellation, model-load failure, retry, page switching, and completion. Check that displayed active/pending/completed states track actual worker events.

- [ ] **Step 4: Verify final tests and report**

Run `npm test` and `npm run build`; review final real screenshots and qualification checklist, then report measured performance and parity evidence with unresolved items.
