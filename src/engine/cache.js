const DB_NAME = "waraqa-model-cache";
const STORE_NAME = "models";

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore(mode, operation) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode);
      const store = tx.objectStore(STORE_NAME);
      const request = operation(store);
      tx.oncomplete = () => resolve(request?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export const getModel = (key) => withStore("readonly", (store) => store.get(key));
export const putModel = (key, value) => withStore("readwrite", (store) => store.put(value, key));
export const deleteModel = (key) => withStore("readwrite", (store) => store.delete(key));
export const listModels = () => withStore("readonly", (store) => store.getAllKeys());

export async function downloadModel(model, onProgress, signal) {
  const response = await fetch(model.url, { signal });
  if (!response.ok || !response.body) throw new Error(`Model download failed (${response.status}).`);
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    onProgress?.({ received, total: Number(response.headers.get("content-length")) || model.size });
  }
  const blob = new Blob(chunks, { type: "application/octet-stream" });
  onProgress?.({ phase: "verifying", received, total: model.size });
  if (!(await verifyModel(blob, model.sha256))) throw new Error("Downloaded model failed SHA-256 integrity verification.");
  signal?.throwIfAborted();
  try {
    await writeCache(model, blob);
  } catch {
    await putModel(model.url, blob);
  }
  return blob;
}

export async function ensureModel(model, onProgress, signal, { cacheOnly = false } = {}) {
  const cache = await caches.open("waraqa-model-files-v1");
  const response = await cache.match(model.url);
  if (response) {
    onProgress?.({ phase: "verifying-cache" });
    const blob = await response.blob();
    if (await verifyModel(blob, model.sha256)) {
      onProgress?.({ phase: "cached" });
      return blob;
    }
    await cache.delete(model.url);
  }
  const cached = await getModel(model.url);
  if (cached instanceof Blob) {
    onProgress?.({ phase: "verifying-cache" });
    if (await verifyModel(cached, model.sha256)) {
      onProgress?.({ phase: "cached" });
      return cached;
    }
    await deleteModel(model.url);
  }
  if (cacheOnly) throw new Error("A required model is missing or did not pass integrity verification.");
  return downloadModel(model, onProgress, signal);
}

export async function cacheModel(model, blob) {
  if (!(blob instanceof Blob) || !(await verifyModel(blob, model.sha256))) {
    throw new Error("Model cache verification failed.");
  }
  await writeCache(model, blob);
}

async function writeCache(model, blob) {
  const cache = await caches.open("waraqa-model-files-v1");
  await cache.put(model.url, new Response(blob, {
    headers: { "Content-Type": "application/octet-stream", "Content-Length": String(blob.size) },
  }));
}

async function verifyModel(blob, expectedHash) {
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return hash === expectedHash;
}
