# Waraqa OCR Workbench

Waraqa OCR Workbench is a browser-based tool for recognizing and reviewing scanned Arabic documents, including books with footnotes, poetry, illustrations, and tables. It adapts the models and book-processing pipeline from [Waraqa by iEasyBooks](https://pypi.org/project/waraqa/), with model weights from the [official Waraqa model repository](https://huggingface.co/ieasybooks-org/waraqa).

**[Open the live demo](https://yayaiu6.github.io/waraqa-ocr-demo/)**

## Getting started

1. Open the demo in a modern browser. Choose the compact INT8 or high-precision recognizer and select **Prepare workspace**. Setup verifies the model files and initializes the runtime and sessions before opening the workbench.
2. Drop a PDF or image, choose a local file, or select **Try a sample document** to open the included Arabic scan. The sample downloads only when requested.
3. Inspect the pages and click **Recognize**. Review the source overlays and recognized output side by side. Inspect Markdown or structured JSON, copy the result, or export Markdown, plain text, JSON, HTML, DOCX, or table CSV.

The workbench accepts files up to 100 MB. It renders PDF pages with PDF.js, including scanned and text-layer PDFs. OCR runs on the rendered pages; a detected text layer is informational. Supported image inputs include PNG, JPEG, and WebP, plus BMP, GIF, AVIF, and TIFF when the browser can decode them.

## How OCR works

```mermaid
flowchart LR
    A[PDF or image] --> B[Page raster]
    B --> C[DBNet line detection]
    C --> D[Line crops and Waraqa recognition]
    B --> E[RT-DETRv2 layout detection]
    E --> F[SLANet+ table structure]
    D --> G[Roles and poetry pairing]
    E --> G
    F --> H[Reading order and page reconstruction]
    G --> H
    H --> I[Preview and exports]
```

The diagram shows data flow. The workbench sends page bitmaps to a module worker and collects structured page records for document rendering.

| Model | Purpose | Download |
| --- | --- | ---: |
| Waraqa `v1-int8` | Compact line recognizer with dynamic INT8 weights | 13.8 MiB |
| Waraqa `v1` | High-precision line recognizer with FP16 weights | 23.1 MiB |
| DBNet | Finds text-line polygons for cropping | 4.6 MiB |
| RT-DETRv2 | Detects document regions such as tables and figures | 163.8 MiB |
| SLANet+ | Predicts table structure and cell locations | 7.4 MiB |
| Couplets | Pairs related Arabic verse lines | 7.3 MiB |

Setup requires one recognizer and all four auxiliary models: about 197 MiB with INT8 or 206 MiB with FP16, before runtime assets. The exact byte counts, URLs, and SHA-256 hashes are in [`models.json`](src/engine/models.json).

### Browser execution, storage, and privacy

The app uses JavaScript and Vite, ONNX Runtime Web's WebAssembly backend for inference, OpenCV.js for image processing, and PDF.js for document rendering. Markdown-it and DOMPurify handle preview rendering and sanitization; `docx` is used for Word export.

Use HTTPS or localhost. Setup checks for Worker, OffscreenCanvas, WebAssembly, bitmap decoding, Web Crypto, Cache Storage, and IndexedDB support. The worker verifies model bytes against their pinned SHA-256 hashes and stores verified models in Cache Storage with IndexedDB as a fallback. Returning visits can reuse verified model files; the current worker reuses initialized sessions across documents. Model management is available in **Models & settings**.

The browser requests app assets and official model files, but document rendering, OCR, and exports run locally. Uploaded documents and recognition results are not sent to a server.

## Local development

Use Node.js 24 and npm, matching GitHub Actions:

```sh
git clone https://github.com/yayaiu6/waraqa-ocr-demo.git
cd waraqa-ocr-demo
npm ci
npm run serve
```

Open the localhost URL printed by Vite and complete the same model setup as on the demo. To run the test suite and check the production bundle:

```sh
npm test
npm run build
npm run preview
```

### Where to make changes

| Path | Role |
| --- | --- |
| [`src/main.js`](src/main.js), [`src/ui/`](src/ui/) | Workbench, environment setup, source viewer, and output preview |
| [`src/engine/ingest.js`](src/engine/ingest.js) | File detection, PDF rasterization, image decoding, and optional PDF page ranges |
| [`src/engine/ocr.js`](src/engine/ocr.js), [`worker.js`](src/engine/worker.js) | Main-thread API, worker protocol, session lifecycle, and inference |
| [`src/engine/cache.js`](src/engine/cache.js), [`models.json`](src/engine/models.json) | Model distribution, cache, and integrity checks |
| [`src/engine/reconstruction.js`](src/engine/reconstruction.js), [`book.js`](src/engine/book.js), [`export.js`](src/engine/export.js) | Page reconstruction, book rendering, and output formats |
| [`public/`](public/), [`tests/`](tests/), [`scripts/`](scripts/) | Static assets, tests and fixtures, and developer tooling |

### Integrate the engine

This repository provides source modules rather than a published SDK. In a Vite app, use the engine modules and preserve their module-worker and runtime asset URLs. The following example takes a user-selected `File` and recognizes its first page:

```js
import { loadDocument } from "./src/engine/ingest.js";
import { OcrEngine } from "./src/engine/ocr.js";

const engine = new OcrEngine();
const version = "v1-int8";
engine.onEvent = (event) => console.debug(event.type, event.stage ?? event.phase);

async function recognizeFirstPage(file) {
  await engine.prepareEnvironment(version, false); // Allow missing models to download.
  const { pages: [page] } = await loadDocument(file, { pageRange: "1" });
  const bitmap = await createImageBitmap(page.canvas);
  return engine.recognizePage(bitmap, version, false, page.pageNumber);
}
```

In a UI, get consent for model downloads and show progress before enabling recognition. Keep one engine per workbench, await requests sequentially, and call `engine.terminate()` when tearing it down. `recognizePage` transfers ownership of the bitmap to the worker; use the original canvas if you need another bitmap. Use `engine.renderBook()` with the structured render-page records to build multi-page Markdown and HTML, following the aggregation in `src/main.js`.

For UI or export customization, start in `src/ui/` or `src/engine/export.js`. To add a compatible recognizer, update the manifest with its exact size, hash, and tensor metadata. A model with a different input or output contract also needs preprocessing, decoding, and fixture coverage.

## Deployment

Deploy `dist/` to a static HTTPS host after `npm ci`, `npm test`, and `npm run build`. Serve it via HTTP(S), rather than opening `index.html` from disk. Vite uses a relative base for hosting under a repository subpath. For GitHub Pages, set **Settings → Pages → Source** to **GitHub Actions**. The [Pages workflow](.github/workflows/pages.yml) builds and deploys on pushes to `main` and supports manual runs.

## Benchmarking and limitations

- Measure cold setup in a fresh browser profile, cached setup after a reload, and recognition with prepared sessions separately. Record the browser, device, recognizer, thread count, and identical input pages. Repeat runs and report the median; identify any runs with diagnostic image capture enabled.
- Use the workbench's wall time and stage timings. Wall time includes recognition orchestration and output construction; model inference timings describe specific worker work. PDF opening and setup happen before the recognition timer.
- See [`scripts/browser_benchmark.mjs`](scripts/browser_benchmark.mjs) for Playwright instrumentation and [`scripts/reference_inference.py`](scripts/reference_inference.py) for native Waraqa comparisons. The browser harness currently assumes the workbench is already available; on a fresh profile, use the interactive setup and timings for measurements. Run `npm run bench:reference -- --help` in a Python environment with Waraqa 0.1.2, Pillow, and psutil to see the native runner's model and image arguments.
- The worker uses WASM with one thread by default. More threads require cross-origin isolation and an explicit thread setting. Large scans can consume substantial memory because pages are rasterized in the browser. Reading order, unusual layouts, and difficult scans may require review; browser and native Waraqa output are not guaranteed to match.

## Contributing

Open an issue with reproduction steps, browser and OS versions, the recognizer, and a shareable fixture when possible. Keep changes focused, document any output or performance differences, and run `npm test` and `npm run build` before submitting a pull request. For workbench changes, also check keyboard use and a narrow viewport.
