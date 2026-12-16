# Full Waraqa Browser Pipeline Design

## Intent
Deliver Waraqa’s complete Arabic document OCR and analysis workflow entirely in the browser, retaining its official recognizer, DBNet line detector, RT-DETRv2 layout detector, and SLANet+ table structure model. The full analysis path is enabled by default; model bytes are fetched directly from the official source, verified, and cached locally. Documents are not uploaded or persisted.

## Goals
- Run text detection, recognition, layout analysis, reading-order reconstruction, table structure recognition, and structured Markdown generation locally using WebAssembly.
- Keep the interface responsive through worker execution, incremental page processing, cancellation, and progress reporting.
- Preserve all five official model variants/assets and use quantized weights where available without changing the user’s selected recognition accuracy.
- Tune thread count and page concurrency empirically; do not maximize CPU usage by default.
- Report measured latency, CPU utilization, memory, and accuracy only with reproducible evidence.

## Non-goals and anti-goals
- No server inference, document upload, analytics, or persistent document storage.
- No unverified substitute/fallback recognizer, fabricated accuracy claims, or silent replacement of Waraqa.
- No disabling full layout/table features to improve headline performance. Optional fallback to line segmentation must be explicit in result metadata.

## Constraints
- Existing static Vite app, ONNX Runtime Web 1.31, browser WASM/SIMD, worker-based inference.
- Official recognizers: `v1` and `v1-int8`; official document models: `lines`, `layout`, `tables`, with SHA-256 hashes in `src/engine/models.json`.
- Full pipeline is the default, including the large layout model.
- Model downloads and verified model caches remain browser-local; document pixels remain in memory only.

## Approaches
1. Sequential stages per page with reusable sessions and bounded page-level concurrency: low peak memory and predictable battery load; chosen because it preserves all capabilities while allowing measured tuning.
2. Fully parallel model/page sessions: potentially lower wall time but substantially higher peak memory, CPU contention, and battery use; not chosen as the default.
3. Keep layout/table models unused unless explicitly requested: smaller startup/download cost but conflicts with the requested complete default pipeline.

## Design
- Make preprocessing/output decoding match the official ONNX artifacts and their exported model metadata. In particular, table inference must decode the actual SLANet+ heatmap/sequence outputs, not assume named bounding boxes.
- Run layout at the official 640×640 input with official labels; map normalized boxes back to source coordinates and assign regions to lines.
- Run SLANet+ on table regions according to its actual dynamic input contract; decode token and cell/structure outputs and pair detected cells with Waraqa-recognized text where supported.
- Build structured Markdown from ordered semantic blocks and tables; retain raw line/box/table data in JSON.
- Process pages incrementally and sequentially initially. Reuse ORT sessions and scratch buffers only where safe. Configure SIMD and test a bounded number of workers/threads against latency, CPU and memory measurements.
- Keep progress and cancellation responsive, including during download/inference. Provide precise model-stage status and usable errors.
- Make model caching persistent and hash-verified; show the complete model set and estimated download size before first-use download.

## Verification
- Compare preprocessing, outputs, and decoded results against the official Python/reference workflow on labeled, shaped Arabic documents and pages with layout/table examples.
- Add automated unit tests for line geometry, reading order, table rows/Markdown, model manifest hashes, cancellation, and cache integrity.
- Browser integration tests must verify every model request, no document-network requests, complete pipeline stages, and exported output.
- Benchmark realistic low-end desktop/mobile configurations with fixed corpus/browser/device conditions. Record per-stage/page wall time, CPU utilization, peak JS/WASM memory where observable, and OCR/table accuracy. Document unavailable instrumentation rather than infer measurements.

## Builder decisions
- Keep existing Vite/JavaScript/ORT worker architecture; avoid adopting new inference libraries until model contracts demonstrate necessity.
- Use conservative default concurrency, then revise based on collected measurements.
- Do not claim the full pipeline is working until each official model has run successfully in the browser against an appropriate fixture.
