import { chromium } from "playwright";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { readFile } from "node:fs/promises";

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
page.on("pageerror", (error) => events.push({ type: "pageerror", message: error.message }));
page.on("console", (message) => events.push({ type: "console", level: message.type(), text: message.text() }));
page.on("crash", () => events.push({ type: "page-crash", at: new Date().toISOString() }));
page.on("close", () => events.push({ type: "page-close", at: new Date().toISOString() }));
browser.on("disconnected", () => events.push({ type: "browser-disconnected", at: new Date().toISOString() }));

try {
  await page.route("**/__probe/**", (route) => route.fulfill({
    status: 200,
    contentType: "image/png",
    body: imageBytes,
  }));
  await page.goto(appOrigin);
  const appUrl = new URL(appOrigin);
  await page.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.origin !== appUrl.origin || !requestUrl.pathname.includes("/models/")) return route.continue();
    const modelName = decodeURIComponent(requestUrl.pathname.split("/").at(-1));
    const modelPath = join(process.env.WARAQA_MODEL_DIR ?? "", modelName);
    try {
      await route.fulfill({
        status: 200,
        contentType: "application/octet-stream",
        headers: { "Access-Control-Allow-Origin": "*" },
        body: await readFile(modelPath),
      });
    } catch (error) {
      events.push({ type: "model-route-error", modelName, message: error.message });
      await route.fulfill({ status: 404, body: "Missing local model" });
    }
  });
  await page.evaluate(async ({ probe, imageUrl }) => {
    const imageBitmap = await createImageBitmap(await fetch(imageUrl).then((response) => response.blob()));
    const worker = new Worker(new URL("/src/engine/worker.js", location.href), { type: "module" });
    window.__probeWorker = worker;
    window.__probeEvents = [];
    worker.onmessage = ({ data }) => {
      window.__probeEvents.push({ type: "message", data });
      if (data.type === "status" && data.stage?.startsWith("benchmark:")) {
        window.dispatchEvent(new CustomEvent("waraqa:benchmark-stage", { detail: data }));
      }
    };
    worker.onerror = (event) => window.__probeEvents.push({
      type: "error", message: event.message, filename: event.filename,
    });
    worker.postMessage({ type: "ping", threads: 1 });
    if (probe === "ping") return;
    worker.postMessage({
      type: "recognizePage", page: imageBitmap, version: "v1-int8", pageNumber: 1,
      probe,
    }, [imageBitmap]);
  }, { probe, imageUrl: `/__probe/${encodeURIComponent(basename(image))}` });
  await page.waitForTimeout(Number(process.env.WARAQA_PROBE_MS ?? 120_000));
  events.push(...await page.evaluate(() => window.__probeEvents ?? []));
} catch (error) {
  events.push({ type: "probe-error", message: error.message, stack: error.stack });
} finally {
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
