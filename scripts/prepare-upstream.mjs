import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";

const target = new URL("../public/upstream/", import.meta.url);
const packages = new URL("packages/", target);
const runtime = new URL("../node_modules/pyodide/", import.meta.url);
await mkdir(target, { recursive: true });
await mkdir(packages, { recursive: true });
const lock = JSON.parse(await readFile(new URL("pyodide-lock.json", runtime)));
const runtimeFiles = ["pyodide.mjs", "pyodide.asm.js", "pyodide.asm.wasm", "python_stdlib.zip"];
for (const file of runtimeFiles) await copyFile(new URL(file, runtime), new URL(file, target));

async function provision(file, url, hash, directory = target) {
  const path = new URL(file, directory);
  const sha256 = (data) => createHash("sha256").update(data).digest("hex");
  const existing = await readFile(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing && sha256(existing) === hash) return;
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (sha256(data) !== hash) throw new Error(`${file}: SHA-256 mismatch`);
  await writeFile(path, data);
}

await Promise.all(["numpy", "pillow", "opencv-python", "pyclipper"].map((name) => {
  const entry = lock.packages[name];
  return provision(entry.file_name, `https://cdn.jsdelivr.net/pyodide/v0.27.7/full/${entry.file_name}`, entry.sha256, packages);
}));

const wheelHash = "45cb03a2f4e02ad9d47ec803cf990d07f3a26861bd943957993d4c8408bae0f1";
const metadata = await fetch("https://pypi.org/pypi/waraqa/0.1.2/json", { signal: AbortSignal.timeout(30_000) });
if (!metadata.ok) throw new Error(`Waraqa metadata: HTTP ${metadata.status}`);
const wheel = (await metadata.json()).urls.find((entry) => entry.digests.sha256 === wheelHash);
if (!wheel) throw new Error("Pinned Waraqa distribution is unavailable");
await provision(wheel.filename, wheel.url, wheelHash);
const models = JSON.parse(await readFile(new URL("../src/engine/models.json", import.meta.url), "utf8"));
await provision("book_couplets.onnx", models.documentModels.couplets.url, models.documentModels.couplets.sha256);
const lockPath = new URL("pyodide-lock.json", target);
const provisionedLock = JSON.parse(await readFile(lockPath, "utf8"));
for (const name of ["numpy", "pillow", "opencv-python", "pyclipper"]) {
  provisionedLock.packages[name].file_name = `packages/${provisionedLock.packages[name].file_name}`;
}
await writeFile(lockPath, JSON.stringify(provisionedLock));
