import { chromium } from "playwright";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { readFile } from "node:fs/promises";
import manifest from "../src/engine/models.json" with { type: "json" };

const [image, probe = "full", evidenceDir] = process.argv.slice(2);
if (!image) throw new Error("Usage: node scripts/worker_probe.mjs <image> [probe] [evidence-dir]");
const appOrigin = process.env.WARAQA_PROBE_ORIGIN ?? "http://127.0.0.1:4173";
if (evidenceDir) await mkdir(evidenceDir, { recursive: true });
const imageBytes = await readFile(image);

const browser = await chromium.launch({
  channel: "chrome",
  args: ["--disable-dev-shm-usage", "--js-flags=--max-old-space-size=8192"],
});
const page = await browser.newPage();
const events = [];
const requestEvents = [];
page.on("request", (request) => requestEvents.push({
  type: "request", url: request.url(), method: request.method(),
}));
page.on("response", (response) => requestEvents.push({
  type: "response", url: response.url(), status: response.status(),
  contentLength: response.headers()["content-length"],
}));
page.on("requestfailed", (request) => requestEvents.push({
  type: "requestfailed", url: request.url(), failure: request.failure()?.errorText,
}));
page.on("pageerror", (error) => events.push({ type: "pageerror", message: error.message }));
page.on("console", (message) => events.push({ type: "console", level: message.type(), text: message.text() }));
page.on("crash", () => events.push({ type: "page-crash", at: new Date().toISOString() }));
page.on("close", () => events.push({ type: "page-close", at: new Date().toISOString() }));
browser.on("disconnected", () => events.push({ type: "browser-disconnected", at: new Date().toISOString() }));

try {
  const imagePath = `/__probe/${encodeURIComponent(probe)}`;
  const localModels = new Map();
  for (const model of Object.values(manifest.recognizers)) {
    localModels.set(model.url, `models_${basename(model.url)}`);
  }
  for (const model of Object.values(manifest.documentModels)) {
    localModels.set(model.url, `book_${basename(model.url)}`);
  }
  await page.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    const localFilename = localModels.get(requestUrl.href);
    if (localFilename) {
      const modelPath = join(process.env.WARAQA_MODEL_DIR ?? "", localFilename);
      try {
        const body = await readFile(modelPath);
        requestEvents.push({ type: "model-served", model: requestUrl.href, localFilename, bytes: body.byteLength });
        return await route.fulfill({
          status: 200,
          contentType: "application/octet-stream",
          headers: { "Access-Control-Allow-Origin": "*" },
          body,
        });
      } catch (error) {
        events.push({ type: "model-route-error", model: requestUrl.href, localFilename, message: error.message });
        return route.fulfill({ status: 404, body: "Missing local model" });
      }
    }
    if (requestUrl.origin !== new URL(appOrigin).origin) return route.continue();
    if (requestUrl.pathname === imagePath) {
      return route.fulfill({ status: 200, contentType: "image/png", body: imageBytes });
    }
    return route.continue();
  });
  await page.goto(appOrigin);
  const decodedInput = await page.evaluate(async (probe) => {
    const response = await fetch(`/__probe/${encodeURIComponent(probe)}`);
    if (!response.ok) return { ok: false, status: response.status };
    const bitmap = await createImageBitmap(await response.blob());
    const result = { ok: true, width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return result;
  }, probe);
  if (!decodedInput.ok) throw new Error(`Probe image decode failed: ${JSON.stringify(decodedInput)}`);
  events.push({ type: "input-decoded", ...decodedInput });
  await page.evaluate(async ({ probe }) => {
    const worker = new Worker(new URL("/src/engine/worker.js", location.href), { type: "module" });
    window.__probeWorker = worker;
    window.__probeEvents = [];
    let resolveReady;
    const ready = new Promise((resolve) => { resolveReady = resolve; });
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    window.__probeDone = done;
    worker.onmessage = ({ data }) => {
      window.__probeEvents.push({ type: "message", data });
      if (data.type === "ready") resolveReady();
      if (data.type === "result" || data.type === "error") resolveDone();
      if (data.type === "status" && data.stage?.startsWith("benchmark:")) {
        window.dispatchEvent(new CustomEvent("waraqa:benchmark-stage", { detail: data }));
      }
    };
    worker.onerror = (event) => window.__probeEvents.push({
      type: "error", message: event.message, filename: event.filename,
    });
    worker.onmessageerror = (event) => window.__probeEvents.push({
      type: "messageerror", message: event.message,
    });
    worker.postMessage({ type: "ping", threads: 1 });
    if (probe === "ping") return;
    await ready;
    const imageResponse = await fetch(`/__probe/${encodeURIComponent(probe)}`);
    if (!imageResponse.ok) throw new Error(`Probe image request failed: ${imageResponse.status}`);
    const imageBitmap = await createImageBitmap(await imageResponse.blob());
    worker.postMessage({
      type: "recognizePage", page: imageBitmap, version: "v1-int8", pageNumber: 1,
      probe,
    }, [imageBitmap]);
  }, { probe });
  let workerOutcome;
  try {
    workerOutcome = await page.evaluate(async (timeoutMs) => Promise.race([
      window.__probeDone.then(() => "worker-complete"),
      new Promise((resolve) => setTimeout(() => resolve("probe-timeout"), timeoutMs)),
    ]), Number(process.env.WARAQA_PROBE_MS ?? 120_000));
  } catch (error) {
    events.push({ type: "probe-page-evaluate-error", message: error.message });
    workerOutcome = "page-unavailable";
  }
  if (!page.isClosed()) events.push(...await page.evaluate(() => window.__probeEvents ?? []));
  events.push({ type: "worker-outcome", outcome: workerOutcome });
  events.push(...requestEvents);
} catch (error) {
  events.push({ type: "probe-error", message: error.message, stack: error.stack });
} finally {
  events.push(...requestEvents.filter((event) => !events.includes(event)));
  if (evidenceDir) {
    const snapshot = spawnSync("powershell.exe", [
      "-NoProfile", "-Command",
      "Get-CimInstance Win32_Process -Filter \"name='chrome.exe'\" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Depth 3",
    ], { encoding: "utf8" });
    await writeFile(join(evidenceDir, `probe-${probe}.json`), JSON.stringify({
      probe, image, events, processes: snapshot.stdout,
    }, null, 2));
  }
  await browser.close().catch(() => {});
}
