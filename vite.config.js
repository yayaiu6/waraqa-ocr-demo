import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  appType: "mpa",
  optimizeDeps: { exclude: ["onnxruntime-web", "onnxruntime-web/wasm"] },
  publicDir: "public",
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("pdfjs-dist")) return "pdfjs";
          if (id.includes("docx")) return "docx";
        },
      },
    },
  },
  worker: { format: "es" },
  server: { host: "127.0.0.1" },
  preview: { host: "127.0.0.1" },
});
