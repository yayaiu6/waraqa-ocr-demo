import { readFile, realpath, mkdir, writeFile, appendFile, readdir } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { stat, readFile as readFileBuffer } from "node:fs/promises";
import { basename, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { preview } from "vite";

const images = process.argv.slice(2);
if (!images.length) throw new Error("Pass one or more page image paths.");
const manifest = JSON.parse(await readFile(new URL("../src/engine/models.json", import.meta.url)));
const evidenceDir = process.env.WARAQA_EVIDENCE_DIR;
const traceRunId = randomUUID();
if (evidenceDir) {
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(join(evidenceDir, "benchmark-launch.json"), JSON.stringify({
    startedAt: new Date().toISOString(), node: process.version, args: process.argv,
    traceRunId,
    chrome: process.env.CHROME_BIN ?? "Google Chrome stable",
    env: Object.fromEntries(["WARAQA_THREADS", "WARAQA_INSPECT", "WARAQA_VARIANT"]
      .map((key) => [key, process.env[key] ?? null])),
  }, null, 2));
}
const files = new Map();
const server = await preview({
  preview: {
    host: "127.0.0.1", port: 0,
    mode: "benchmark",
    headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" },
  },
  plugins: [{
    name: "local-benchmark-models",
    configurePreviewServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const path = files.get(req.url);
        if (!path) return next();
        try {
          res.setHeader("Content-Length", (await stat(path)).size);
          res.setHeader("Content-Type", "application/octet-stream");
          res.setHeader("Access-Control-Allow-Origin", "*");
          createReadStream(path).on("error", () => res.destroy()).pipe(res);
        } catch {
          res.writeHead(404).end();
        }
      });
    },
  }],
});
let browser;
let page;
let pageClosedUnexpectedly = false;
let browserClosedUnexpectedly = false;
let chromeRootPid;
const execFileAsync = promisify((await import("node:child_process")).execFile);
try {
  const browserArgs = ["--disable-dev-shm-usage", "--js-flags=--max-old-space-size=8192"];
  if (evidenceDir) {
    const chromeExecutable = process.env.CHROME_BIN ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
    const version = spawnSync(chromeExecutable, ["--version"], { encoding: "utf8" });
    await writeFile(join(evidenceDir, "chrome-version.txt"), `${version.stdout ?? ""}${version.stderr ?? ""}`);
    const profileDir = join(evidenceDir, `waraqa-profile-${process.pid}`);
    const context = await chromium.launchPersistentContext(profileDir, {
      executablePath: chromeExecutable,
      args: browserArgs,
      acceptDownloads: true,
    });
    browser = context.browser();
    await writeFile(join(evidenceDir, "profile-path.txt"), profileDir);
    const processSnapshot = spawnSync("powershell.exe", [
      "-NoProfile", "-Command",
      "Get-CimInstance Win32_Process -Filter \"name='chrome.exe'\" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Depth 3",
    ], { encoding: "utf8" });
    await writeFile(join(evidenceDir, "process-snapshot-before-ocr.json"),
      processSnapshot.stdout ?? processSnapshot.stderr ?? "");
    const processes = JSON.parse(processSnapshot.stdout || "[]");
    const profileLeaf = basename(profileDir);
    const root = processes.find((item) => item.CommandLine?.includes(profileLeaf) &&
      !item.CommandLine.includes("--type="));
    chromeRootPid = root?.ProcessId;
    if (!chromeRootPid) throw new Error("Could not identify Playwright's Chrome browser PID from its isolated profile.");
    await writeFile(join(evidenceDir, "profile-path.txt"), profileDir);
    await writeFile(join(evidenceDir, "browser-process.json"), JSON.stringify({
      pid: chromeRootPid, profileDir, version: version.stdout?.trim(), args: browserArgs,
    }, null, 2));
  } else {
    browser = await chromium.launch(process.env.CHROME_BIN
      ? { executablePath: process.env.CHROME_BIN, args: browserArgs }
      : { channel: "chrome", args: browserArgs });
  }
  page = evidenceDir
    ? browser.contexts()[0].pages()[0] ?? await browser.newPage({ acceptDownloads: true })
    : await browser.newPage({ acceptDownloads: true });
  const cdp = await browser.newBrowserCDPSession();
  const cpuTimes = async () => new Map((await cdp.send("SystemInfo.getProcessInfo")).processInfo
    .map(({ id, cpuTime }) => [id, cpuTime]));
  let lastOsSampleAt = 0;
  const sampleProcesses = async () => {
    if (!evidenceDir || !chromeRootPid || Date.now() - lastOsSampleAt < 1000) return;
    lastOsSampleAt = Date.now();
    const snapshot = spawnSync("powershell.exe", [
      "-NoProfile", "-Command",
      `Get-CimInstance Win32_Process -Filter "name='chrome.exe'" | Where-Object { $_.ProcessId -eq ${chromeRootPid} -or $_.ParentProcessId -eq ${chromeRootPid} } | ForEach-Object { $p=Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; [pscustomobject]@{ at=(Get-Date).ToString('o'); pid=$_.ProcessId; parentPid=$_.ParentProcessId; type=if($_.CommandLine -match '--type=([^ ]+)'){$Matches[1]}else{'browser'}; privateBytes=if($p){$p.PrivateMemorySize64}else{$null}; workingSetBytes=if($p){$p.WorkingSet64}else{$null} } } | ConvertTo-Json -Compress`,
    ], { encoding: "utf8" });
    if (snapshot.stdout?.trim()) {
      await appendFile(join(evidenceDir, "os-process-samples.jsonl"), snapshot.stdout.trim().split(/\r?\n/)
        .flatMap((line) => {
          try { return (Array.isArray(JSON.parse(line)) ? JSON.parse(line) : [JSON.parse(line)])
            .map((entry) => JSON.stringify(entry)).concat("\n"); } catch { return []; }
        }).join(""));
    }
  };
  const errors = [];
  const failedRequests = [];
  page.on("close", () => {
    pageClosedUnexpectedly = true;
    if (evidenceDir) appendFile(join(evidenceDir, "browser-events.jsonl"), JSON.stringify({
      at: new Date().toISOString(), event: "page-closed",
    }) + "\n").catch(() => {});
  });
  browser.on("disconnected", () => {
    browserClosedUnexpectedly = true;
    if (evidenceDir) appendFile(join(evidenceDir, "browser-events.jsonl"), JSON.stringify({
      at: new Date().toISOString(), event: "browser-disconnected",
    }) + "\n").catch(() => {});
  });
  if (evidenceDir) {
    await appendFile(join(evidenceDir, "browser-events.jsonl"), JSON.stringify({
      at: new Date().toISOString(), event: "browser-attached", traceRunId, connected: browser.isConnected(),
      browserVersion: browser.version(), targetUrl: page.url(),
    }) + "\n");
  }
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("crash", () => { errors.push("Page crashed (Chromium crash event)."); });
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().includes("404 (Not Found)")) errors.push(message.text());
  });
  page.on("requestfailed", (request) => failedRequests.push({
    url: request.url(), error: request.failure()?.errorText,
  }));
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  if (process.env.WARAQA_MODEL_DIR) {
    const modelRoute = (model, filename) => {
      return page.route(model.url, async (route) => {
        let body;
        try { body = await readFileBuffer(join(process.env.WARAQA_MODEL_DIR, filename)); }
        catch (error) { throw new Error(`Local benchmark model is missing: ${join(process.env.WARAQA_MODEL_DIR, filename)}`, { cause: error }); }
        await route.fulfill({
          status: 200,
          contentType: "application/octet-stream",
          headers: { "Access-Control-Allow-Origin": "*" },
          body,
        });
      });
    };
    for (const [group, models] of [["models", manifest.recognizers], ["book", manifest.documentModels]]) {
      for (const model of Object.values(models)) {
        const filename = `${group}_${basename(model.url)}`;
        const url = `/__benchmark_models/${filename}`;
        files.set(url, join(process.env.WARAQA_MODEL_DIR, filename));
        await modelRoute(model, filename);
      }
    }
  }
  await page.goto(`${origin}/?threads=${encodeURIComponent(process.env.WARAQA_THREADS ?? "1")}&traceRunId=${encodeURIComponent(traceRunId)}`);
    if (process.env.WARAQA_INSPECT) {
      await page.locator("#capture-inspection").check();
      if (!await page.locator("#capture-inspection").isChecked()) {
        throw new Error("Inspection capture checkbox did not remain enabled.");
      }
    }
    if (process.env.WARAQA_VARIANT) await page.locator("#model-select").selectOption(process.env.WARAQA_VARIANT);
    await page.exposeFunction("__waraqaBenchmarkStage", (event) => {
      if (evidenceDir) appendFile(join(evidenceDir, "worker-stages.jsonl"), JSON.stringify({
        at: new Date().toISOString(), traceRunId, ...event,
      }) + "\n").catch(() => {});
    });
    await page.evaluate(() => {
      document.addEventListener("waraqa:benchmark-stage", ({ detail }) => {
        window.__waraqaBenchmarkStage(detail);
      });
    });
    if (evidenceDir) await page.exposeFunction("__waraqaProcessSample", () => sampleProcesses());
    if (evidenceDir) await page.exposeFunction("__waraqaClientDiagnostic", (entry) => {
      appendFile(join(evidenceDir, "client-events.jsonl"), JSON.stringify({
        at: new Date().toISOString(), traceRunId, ...entry,
      }) + "\n").catch(() => {});
    });
    await page.evaluate(() => {
      window.addEventListener("error", (event) => {
        window.__waraqaClientDiagnostic({
          event: "window-error", message: event.message, filename: event.filename,
          line: event.lineno, column: event.colno,
        });
      });
      window.addEventListener("unhandledrejection", (event) => {
        window.__waraqaClientDiagnostic({
          event: "unhandled-rejection",
          message: event.reason?.stack ?? event.reason?.message ?? String(event.reason),
        });
      });
    });
  const runs = [];
  for (const path of images.slice(0, 1)) {
    const beforeCpu = await cpuTimes();
    const started = performance.now();
    await page.locator("#file-input").setInputFiles(await realpath(path));
    await page.waitForFunction(() => !document.querySelector("#process-btn").disabled);
    for (const extra of images.slice(1)) {
      await page.locator("#add-page").click();
      await page.locator("#file-input").setInputFiles(await realpath(extra));
      await page.waitForFunction(() => !document.querySelector("#process-btn").disabled);
    }
    await page.evaluate(() => {
      document.addEventListener("waraqa:benchmark-complete", () => { window.__waraqaBenchmarkDone = true; }, { once: true });
    });
    if (evidenceDir) await appendFile(join(evidenceDir, "browser-events.jsonl"), JSON.stringify({
      at: new Date().toISOString(), event: "ocr-start", traceRunId,
      source: basename(path), pageUrl: page.url(),
    }) + "\n");
    await page.locator("#process-btn").click();
    try {
      await page.waitForFunction(() => window.__waraqaBenchmarkDone === true, undefined, {
        timeout: Number(process.env.WARAQA_TIMEOUT_MS ?? 420_000),
      });
    } catch (error) {
      if (browserClosedUnexpectedly || pageClosedUnexpectedly) {
        const lastStage = await page.locator("#progress-label").textContent().catch(() => "(page closed)");
        const stageEvents = evidenceDir
          ? await readFile(join(evidenceDir, "worker-stages.jsonl"), "utf8").catch(() => "")
          : "";
        const lastWorkerStage = stageEvents.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? "(no worker stage recorded)";
        if (evidenceDir) await writeFile(join(evidenceDir, "last-worker-stage.json"), JSON.stringify({
          at: new Date().toISOString(), lastWorkerStage, lastUiStage: lastStage,
        }, null, 2));
        throw Object.assign(new Error(`Chromium closed during OCR at ${lastStage}; last worker stage: ${lastWorkerStage}. Browser connected: ${browser.isConnected()}; console/page errors: ${JSON.stringify(errors)}; failed requests: ${JSON.stringify(failedRequests)}`), { closeDuringOcr: true });
      }
      if (browser.isConnected() && !pageClosedUnexpectedly) {
        await page.screenshot({ path: join(evidenceDir, "ocr-timeout.png") }).catch(() => {});
        await writeFile(join(evidenceDir, "ocr-timeout-dom.html"),
          await page.content().catch((contentError) => `Unable to capture DOM: ${contentError.message}`));
        const snapshot = await page.evaluate(() => ({
          title: document.title,
          url: location.href,
          readyState: document.readyState,
          progress: document.querySelector("#progress-label")?.textContent,
          notice: document.querySelector("#notice")?.textContent,
          processDisabled: document.querySelector("#process-btn")?.disabled,
          workers: performance.getEntriesByType("resource")
            .filter((entry) => entry.name.includes("worker"))
            .map((entry) => ({ name: entry.name, duration: entry.duration, transferSize: entry.transferSize })),
        })).catch((snapshotError) => ({ captureError: snapshotError.message }));
        await writeFile(join(evidenceDir, "ocr-timeout-state.json"), JSON.stringify({
          at: new Date().toISOString(), ...snapshot, errors, failedRequests,
        }, null, 2));
      }
      throw error;
    }
    await page.waitForFunction(() => !document.querySelector("#process-btn").disabled);
    if (await page.locator("#progress-label").textContent() !== "Recognition complete") {
      throw new Error(await page.locator("#notice").textContent());
    }
    const latencyMs = performance.now() - started;
    const afterCpu = await cpuTimes();
    const memory = await page.evaluate(async () => {
      try { return performance.measureUserAgentSpecificMemory ? await performance.measureUserAgentSpecificMemory() : null; }
      catch { return null; }
    });
    const cpuMs = 1000 * [...afterCpu].reduce((total, [id, seconds]) =>
      total + Math.max(0, seconds - (beforeCpu.get(id) ?? 0)), 0);
    let inspectionImageCount = 0;
    if (process.env.WARAQA_INSPECT) {
      const details = page.locator("#pipeline-inspector");
      if (!await details.evaluate((element) => element.open)) {
        await page.locator("#pipeline-inspector summary").click();
      }
      await page.locator("#inspect-images img").first().waitFor({ state: "visible" });
      inspectionImageCount = await page.locator("#inspect-images img").count();
    }
    const result = await page.evaluate(() => ({
      pages: window.__waraqaState?.pages.map((page) => ({
        lines: page.lines, tables: page.tables, layout: page.layout, metrics: page.metrics,
        rejected: page.rejected, reconstruction: page.reconstruction,
      })),
    }));
    const exportStarted = performance.now();
    const markdown = await page.evaluate(() => window.__waraqaState.markdown ?? "");
    const exportMs = performance.now() - exportStarted;
    if (process.env.WARAQA_SCREENSHOT) {
      if (process.env.WARAQA_INSPECT && await page.locator("#pipeline-inspector").evaluate((element) => element.open)) {
        await page.locator("#pipeline-inspector summary").click();
      }
      await page.locator('[data-tab="markdown"]').dispatchEvent("click");
      await page.screenshot({ path: process.env.WARAQA_SCREENSHOT, fullPage: true });
    }
    runs.push({ runtime: "wasm", browser: browser.version(), images,
      latency_ms: latencyMs, export_ms: exportMs, sampled_browser_cpu_ms: cpuMs,
      sampled_browser_one_core_cpu_percent: 100 * cpuMs / latencyMs,
      browser_memory_bytes: memory?.bytes ?? null,
      pages: result.pages, markdown, inspectionImageCount, errors, failedRequests });
  }
  if (runs.length) console.log(JSON.stringify({ run: runs.at(-1) }));
} catch (error) {
  if (evidenceDir && !error.closeDuringOcr) await writeFile(join(evidenceDir, "benchmark-error.json"), JSON.stringify({
    at: new Date().toISOString(),
    message: error.message,
    stack: error.stack,
    browserConnected: browser?.isConnected() ?? null,
    browserUnexpectedlyDisconnected: browserClosedUnexpectedly,
    pageUnexpectedlyClosed: pageClosedUnexpectedly ?? false,
    currentUrl: page?.url() ?? null,
  }, null, 2));
  if (evidenceDir && error.closeDuringOcr) {
    const stageEvents = await readFile(join(evidenceDir, "worker-stages.jsonl"), "utf8").catch(() => "");
    const processTimeline = await readFile(join(evidenceDir, "os-process-samples.jsonl"), "utf8").catch(() => "");
    const clientEvents = await readFile(join(evidenceDir, "client-events.jsonl"), "utf8").catch(() => "");
    const profilePath = await readFile(join(evidenceDir, "profile-path.txt"), "utf8").catch(() => "");
    const crashReports = profilePath
      ? await readdir(join(profilePath, "Crashpad", "reports")).catch(() => [])
      : [];
    await writeFile(join(evidenceDir, "benchmark-error.json"), JSON.stringify({
      at: new Date().toISOString(),
      traceRunId,
      message: error.message,
      stack: error.stack,
      browserConnected: browser?.isConnected() ?? null,
      browserUnexpectedlyDisconnected: browserClosedUnexpectedly,
      pageUnexpectedlyClosed: pageClosedUnexpectedly,
      currentUrl: page?.url() ?? null,
      chromeRootPid,
      browserProfile: profilePath || null,
      crashReports,
      lastWorkerStage: stageEvents.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? null,
      clientEvents: clientEvents.trim().split(/\r?\n/).filter(Boolean),
      processSamples: processTimeline.trim().split(/\r?\n/).filter(Boolean).length,
      processTimeline: processTimeline.trim().split(/\r?\n/).filter(Boolean),
    }, null, 2));
  }
  throw error;
} finally {
  await browser?.close();
  await new Promise((resolve) => server.httpServer.close(resolve));
  if (evidenceDir) await writeFile(join(evidenceDir, "benchmark-finished.json"), JSON.stringify({
    finishedAt: new Date().toISOString(),
    browserConnectedAtFinally: browser?.isConnected() ?? false,
  }, null, 2));
}
