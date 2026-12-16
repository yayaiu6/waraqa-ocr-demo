import manifest from "./models.json";

export class OcrEngine {
  #worker;
  #pending = new Map();

  constructor({ threads = 1 } = {}) {
    this.#worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module", name: "waraqa-ocr" });
    this.#worker.postMessage({ type: "ping", threads });
    this.#worker.onmessageerror = (event) => {
      for (const pending of this.#pending.values()) pending.reject(new Error(`OCR worker message could not be decoded: ${event.message || "unknown error"}`));
      this.#pending.clear();
    };
    this.#worker.onerror = (event) => {
      const error = new Error(`OCR worker failed to start: ${event.message}`);
      for (const pending of this.#pending.values()) pending.reject(error);
      this.#pending.clear();
      this.onEvent?.({ type: "warning", message: error.message });
    };
    this.#worker.onmessage = ({ data }) => {
      if (data.type === "result") {
        const key = data.requestType ?? "recognize";
        this.#pending.get(key)?.resolve(data);
        this.#pending.delete(key);
      } else if (data.type === "error") {
        const key = data.requestType ?? "recognize";
        const pending = this.#pending.get(key);
        pending?.reject(Object.assign(new Error(data.message), { name: data.name }));
        this.#pending.delete(key);
      } else if (data.type === "status" || data.type === "progress" || data.type === "warning" || data.type === "ready") {
        this.onEvent?.(data);
      } else if (data.type === "diagnostic") {
        this.onEvent?.({ type: "diagnostic", ...data });
      }
      if (import.meta.env.MODE === "benchmark" && data.type === "status"
        && data.stage?.startsWith("benchmark:")) {
        this.onEvent?.({ ...data, type: "benchmark-stage" });
      }
    };
  }

  onEvent;

  get models() {
    return manifest.recognizers;
  }

  recognize(lines, version = "v1-int8") {
    return this.#request("recognize", { lines, version });
  }

  recognizePage(page, version = "v1-int8", inspect = false, pageNumber = 1) {
    return this.#request("recognizePage", { page, version, inspect, pageNumber });
  }

  renderBook(pages) {
    const transfer = pages.flatMap(({ pixels }) =>
      pixels?.buffer instanceof ArrayBuffer ? [pixels.buffer] : []);
    return this.#request("renderBook", { pages }, transfer);
  }

  #request(requestType, data, transfer = data.page ? [data.page] : []) {
    if (this.#pending.size) throw new Error("A recognition request is already running.");
    return new Promise((resolve, reject) => {
      this.#pending.set(requestType, { resolve, reject });
      try {
        this.#worker.postMessage({ type: requestType, ...data }, transfer);
      } catch (error) {
        this.#pending.delete(requestType);
        reject(error);
      }
    });
  }

  cancel() {
    this.#worker.postMessage({ type: "cancel" });
  }

  terminate() {
    this.#worker.terminate();
    for (const pending of this.#pending.values()) pending.reject(new Error("OCR worker terminated."));
    this.#pending.clear();
  }
}
