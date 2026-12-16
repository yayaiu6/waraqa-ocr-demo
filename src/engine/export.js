import { toMarkdown, toPlainText, toStructuredJson } from "./document.js";

export async function exportResult(resultDocument, format, filename) {
  const safeName = filename.replace(/\.[^.]+$/, "");
  let blob;
  let extension;
  if (format === "md") {
    blob = new Blob([toMarkdown(resultDocument)], { type: "text/markdown;charset=utf-8" });
    extension = "md";
  } else if (format === "txt") {
    blob = new Blob([toPlainText(resultDocument)], { type: "text/plain;charset=utf-8" });
    extension = "txt";
  } else if (format === "json") {
    blob = new Blob([toStructuredJson(resultDocument)], { type: "application/json;charset=utf-8" });
    extension = "json";
  } else if (format === "html") {
    const body = toPlainText(resultDocument).split("\n").map((line) => `<p>${escapeHtml(line)}</p>`).join("\n");
    blob = new Blob([`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><body>${body}</body></html>`], { type: "text/html;charset=utf-8" });
    extension = "html";
  } else if (format === "csv") {
    const rows = resultDocument.pages.flatMap((page) => (page.tables ?? []).flatMap((table) => table.rows ?? [table.cells?.map((cell) => cell.text ?? "") ?? []]));
    blob = new Blob([rows.map((row) => row.map(csvCell).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" });
    extension = "csv";
  } else if (format === "docx") {
    const { Document, Packer, Paragraph, TextRun } = await import("docx");
    const doc = new Document({
      sections: [{
        properties: {},
        children: resultDocument.pages.flatMap((page) => (page.lines ?? []).map((line) => new Paragraph({
          bidirectional: true,
          children: [new TextRun({ text: line.text, rightToLeft: true })],
        }))),
      }],
    });
    blob = await Packer.toBlob(doc);
    extension = "docx";
  } else {
    throw new Error(`Unsupported export format: ${format}`);
  }
  const url = URL.createObjectURL(blob);
  const anchor = Object.assign(globalThis.document.createElement("a"), { href: url, download: `${safeName}.${extension}` });
  anchor.click();
  URL.revokeObjectURL(url);
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function csvCell(value) {
  return `"${String(value ?? "").replace(/"/g, '""')}"`;
}
