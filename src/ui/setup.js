import { listModels } from "../engine/cache.js";

const mib = (bytes) => `${(bytes / 1048576).toFixed(1)} MiB`;

export function createSetup(app, engine, manifest, onReady) {
  const shell = app.querySelector(".app-shell");
  const panel = document.createElement("section");
  panel.className = "environment-setup";
  panel.innerHTML = `
    <div class="environment-content">
      <div class="environment-brand"><span class="brand-mark">و</span> Waraqa</div>
      <h1>Prepare your OCR workspace</h1>
      <p>Waraqa verifies and initializes its models on this device before OCR starts. Your documents stay here.</p>
      <label for="environment-model">Recognition model</label>
      <select id="environment-model" class="select"></select>
      <p id="environment-model-info"></p>
      <progress aria-label="Model preparation progress" hidden></progress>
      <p id="environment-progress"></p>
      <ul aria-label="Required models"></ul>
      <p role="status" class="environment-status"></p>
      <div class="environment-actions">
        <button class="button primary" type="button">Prepare workspace</button>
        <button class="button environment-cancel" type="button" hidden>Cancel setup</button>
      </div>
    </div>`;
  shell.before(panel);
  const select = panel.querySelector("select");
  for (const [key, entry] of Object.entries(manifest.recognizers)) {
    select.add(new Option(`${entry.label} · ${mib(entry.size)}`, key));
  }
  const start = panel.querySelector(".primary");
  const cancel = panel.querySelector(".environment-cancel");
  const progress = panel.querySelector("progress");
  const summary = panel.querySelector("#environment-progress");
  const status = panel.querySelector("[role=status]");
  const rows = new Map();
  let running = false;
  let checking = false;
  let requested = 0;
  let currentRow;

  function capabilities() {
    return isSecureContext && typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined" &&
      typeof WebAssembly !== "undefined" && typeof createImageBitmap === "function" &&
      Boolean(globalThis.crypto?.subtle && globalThis.caches && globalThis.indexedDB);
  }

  function updateProgress() {
    const entries = [...rows.values()];
    const total = entries.reduce((sum, row) => sum + row.size, 0);
    const available = entries.reduce((sum, row) => sum + Math.max(row.available, row.downloaded), 0);
    const downloaded = entries.reduce((sum, row) => sum + row.downloaded, 0);
    progress.max = total;
    progress.value = Math.min(available, total);
    summary.textContent = `${mib(available)} of ${mib(total)} available · ${mib(downloaded)} downloaded in this setup`;
  }

  function event(event) {
    if (!running) return;
    const row = rows.get(event.model);
    if (!row) return;
    currentRow = row;
    if (event.type === "progress" && Number.isFinite(event.received)) {
      row.downloaded = event.received;
      row.transferStarted ??= performance.now();
      const seconds = (performance.now() - row.transferStarted) / 1000;
      row.status.textContent = `Downloading · ${mib(event.received)} of ${mib(row.size)}` +
        (seconds >= 1 ? ` · ${mib(event.received / seconds)}/s` : "");
    }
    const phases = {
      "verifying-cache": "Verifying cached file",
      verifying: "Verifying download",
      cached: "Cached · verified",
      "model:initializing": "Initializing session",
    };
    if (phases[event.phase] || phases[event.stage]) row.status.textContent = phases[event.phase] ?? phases[event.stage];
    if (event.phase === "cached") row.available = row.size;
    if (event.stage?.startsWith("model:loaded:") || event.stage?.startsWith("model:reused:")) {
      row.available = row.size;
      row.status.textContent = "Ready";
    }
    updateProgress();
  }

  async function prepare(cacheOnly) {
    running = true;
    currentRow = undefined;
    start.disabled = select.disabled = true;
    cancel.hidden = false;
    cancel.disabled = false;
    progress.hidden = false;
    status.textContent = "Preparing the local runtime and model sessions…";
    const started = performance.now();
    for (const row of rows.values()) {
      row.downloaded = 0;
      row.transferStarted = undefined;
    }
    updateProgress();
    try {
      const version = select.value;
      await engine.prepareEnvironment(version, cacheOnly);
      for (const row of rows.values()) {
        row.available = row.size;
        row.status.textContent = "Ready";
      }
      updateProgress();
      onReady(version, performance.now() - started);
      panel.hidden = true;
      shell.inert = shell.hidden = false;
    } catch (error) {
      if (currentRow && currentRow.status.textContent !== "Ready") {
        currentRow.status.textContent = error.name === "AbortError" ? "Interrupted" : "Needs attention";
      }
      status.textContent = error.name === "AbortError" ? "Setup cancelled. Verified files will be reused on retry."
        : `Setup did not complete: ${error.message}`;
      start.textContent = "Retry setup";
    } finally {
      running = false;
      cancel.hidden = true;
      start.disabled = select.disabled = false;
    }
  }

  async function open(version) {
    const revision = ++requested;
    checking = true;
    panel.hidden = false;
    shell.inert = shell.hidden = true;
    select.value = manifest.recognizers[version] ? version : Object.keys(manifest.recognizers)[0];
    start.textContent = "Prepare workspace";
    start.disabled = true;
    progress.hidden = true;
    status.textContent = "Checking this browser and its model cache…";
    const models = { [select.value]: manifest.recognizers[select.value], ...manifest.documentModels };
    const total = Object.values(models).reduce((sum, entry) => sum + entry.size, 0);
    panel.querySelector("#environment-model-info").textContent =
      `${models[select.value].precision} · ${mib(total)} including line detection, layout, tables and poetry pairing.`;
    rows.clear();
    const list = panel.querySelector("ul");
    list.replaceChildren();
    for (const [key, entry] of Object.entries(models)) {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = entry.label;
      const phase = document.createElement("span");
      phase.textContent = "Checking";
      li.append(name, phase);
      list.append(li);
      rows.set(key, { ...entry, status: phase, available: 0, downloaded: 0 });
    }
    if (!capabilities()) {
      status.textContent = "This browser does not provide the secure storage, WebAssembly and canvas APIs required for local OCR.";
      return;
    }
    try {
      const cache = await caches.open("waraqa-model-files-v1");
      const stored = new Set([...await listModels(), ...(await cache.keys()).map(({ url }) => url)]);
      if (revision !== requested) return;
      for (const row of rows.values()) row.status.textContent = stored.has(row.url) ? "Cached · verification pending" : "Download required";
      updateProgress();
      checking = false;
      if ([...rows.values()].every(({ url }) => stored.has(url))) {
        await prepare(true);
      } else {
        status.textContent = "Choose a recognition model, then download and verify the required files.";
        start.disabled = false;
      }
    } catch (error) {
      if (revision !== requested) return;
      status.textContent = `Could not check model storage: ${error.message}`;
      start.disabled = false;
      checking = false;
    }
  }
  select.onchange = () => open(select.value);
  start.onclick = () => { if (!running && !checking) void prepare(false); };
  cancel.onclick = () => {
    cancel.disabled = true;
    status.textContent = "Cancelling setup…";
    engine.cancel();
  };
  return { open, event, get active() { return !panel.hidden; } };
}
